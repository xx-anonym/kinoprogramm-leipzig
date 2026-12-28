// Sammelt das Programm aller Kinos einer Stadt und schreibt es in die Webseite der Stadt.
//
//   node src/index.js                   # Leipzig: Daten holen und public/data/program.json schreiben
//   node src/index.js --city hamburg    # Hamburg: hamburg/public/data/program.json
//   node src/index.js --dry-run         # nur holen und Zusammenfassung ausgeben

import { readFile, writeFile, mkdir, appendFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CITIES } from './cities/index.js';
import { namesForProgram, ratingsForProgram, readCache } from './imdb.js';
import { addDays, berlinDate, berlinTime } from './lib/dates.js';
import { mapLimit } from './lib/pool.js';
import { buildCaseDictionary, chooseDisplayTitles, filmKey, parseTitle, pickVersion, smartCase, splitEvent } from './lib/normalize.js';
import { cinestar } from './sources/cinestar.js';
import { cinetixx } from './sources/cinetixx.js';
import { passage } from './sources/passage.js';
import { schauburg } from './sources/schauburg.js';
import { cineprog } from './sources/cineprog.js';
import { ical } from './sources/ical.js';
import { kinoheld } from './sources/kinoheld.js';
import { kinozeit } from './sources/kinozeit.js';

/** Heute + 7 Tage, damit die Seite auch am Folgetag noch eine volle Woche zeigt. */
export const DAYS = 8;
/**
 * So weit voraus bleiben Vorstellungen erhalten – für "Demnächst" (Vorpremieren, Vorverkauf). Die Kinos
 * kündigen Sonderveranstaltungen teils Monate vorher an (z. B. CineStar „Best of Cinema“, Opern-Übertragungen).
 */
export const AHEAD_DAYS = 365;

export const SOURCES = { cinestar, cinetixx, passage, schauburg, cineprog, ical, kinoheld, kinozeit };

const SOURCE_LABELS = {
  cinestar: 'cinestar.de',
  cinetixx: 'cinetixx.de',
  passage: 'passage-kinos.de',
  schauburg: 'schauburg-leipzig.de',
  cineprog: 'kinoleipzig.com',
  ical: 'cineding-leipzig.de',
  kinoheld: 'kinoheld.de',
  kinozeit: 'kino-zeit.de',
};

const errorMessage = (err) => {
  const cause = err?.cause?.code ?? err?.cause?.message; // "fetch failed" allein sagt wenig
  return String(err?.message ?? err).concat(cause ? ` (${cause})` : '').slice(0, 300);
};

/**
 * Erst wenn ein Problem so lange besteht (bei stündlichen Läufen: drei Läufe in Folge), gibt es eine Mail.
 * Kurze Aussetzer einer Kino-Webseite kommen öfter vor; die alten Daten bleiben ja so lange stehen.
 */
export const ALERT_AFTER_MS = 110 * 60 * 1000;
// Zu einem Kino höchstens eine Mail pro Tag – auch wenn seine Seite ständig ausfällt und wiederkommt
export const ALERT_REPEAT_MS = 20 * 60 * 60 * 1000;

/**
 * Bereinigt die Rohdaten einer Quelle: Titel/Fassung trennen, Zeitraum filtern.
 * Einträge mit `start: true` haben keine Uhrzeit: das Kino nennt nur den Filmstart (landen in `starts`).
 */
function normalizeShows(rawShows, cinemaId, { first, last }) {
  const result = [];
  for (const raw of rawShows) {
    const start = raw?.start === true;
    if (!raw?.date || (!raw?.time && !start) || raw.date < first || raw.date > last) continue;
    const parsed = parseTitle(raw.title);
    if (!parsed.title) continue;
    // "Premiere: ALTE LIEBE" → Film "ALTE LIEBE" mit Etikett "Premiere"
    const event = splitEvent(parsed.title);
    result.push({
      cinema: cinemaId,
      date: raw.date,
      time: start ? null : raw.time,
      ...(start ? { start } : {}),
      title: event.title,
      label: raw.label || event.label,
      version: pickVersion(raw.version, parsed.version),
      extras: [...new Set([...(raw.extras ?? []), ...parsed.extras])],
      screen: raw.screen || null,
      url: /^https?:\/\//i.test(raw.url ?? '') ? raw.url : null,
      duration: raw.duration >= 20 && raw.duration <= 720 ? Math.round(raw.duration) : null,
      description: typeof raw.description === 'string' ? raw.description : null, // nur für die Schreibweise
      // Hinweise für die Zuordnung zu IMDb (bisher nur von kinoheld)
      originalTitle: typeof raw.originalTitle === 'string' && raw.originalTitle.trim() ? raw.originalTitle.trim().slice(0, 200) : null,
      year: raw.year >= 1900 && raw.year <= 2100 ? raw.year : null,
      // Jahr im Titel ("Killer, The (1989)") – das Kino selbst weiß es meist besser als die Datenbank
      titleYear: parsed.year,
    });
  }
  return result;
}

/**
 * Führt Haupt- und Ergänzungsquelle tageweise zusammen: Je Tag zählt die Quelle mit mehr Vorstellungen,
 * bei Gleichstand die Hauptquelle (sie hat meist Ticket-Links). So kommt z. B. eine neue Kinowoche, die
 * die Hauptquelle noch nicht kennt, schon aus der Ergänzung – ohne doppelte Vorstellungen.
 */
export function mergeByDay(primary, supplement, { today, nowTime } = {}) {
  // Heute zählen nur Vorstellungen, die noch kommen: kinoheld lässt begonnene weg, kino-zeit.de nicht.
  const upcoming = (s) => !today || s?.date > today || (s?.date === today && s?.time >= nowTime);
  const perDay = (list) => list.filter(upcoming).reduce((m, s) => m.set(s.date, (m.get(s.date) ?? 0) + 1), new Map());
  const a = perDay(primary);
  const b = perDay(supplement);
  return [
    ...primary.filter((s) => (a.get(s?.date) ?? 0) >= (b.get(s?.date) ?? 0)),
    ...supplement.filter((s) => upcoming(s) && (b.get(s?.date) ?? 0) > (a.get(s?.date) ?? 0)),
  ];
}

/**
 * Holt die Rohdaten eines Kinos. `supplement` ergänzt tageweise (siehe mergeByDay), `fallback` springt
 * nur ein, wenn die Hauptquelle ausfällt oder nichts liefert (z. B. Wartungsarbeiten bei CineStar).
 * Ergebnis: { raw, fallbackReason } – fallbackReason ist der Fehler der Hauptquelle, falls ersetzt.
 */
async function fetchRaw(config, context, sources) {
  const fetchOne = (c) => {
    const fetcher = sources[c.type];
    if (!fetcher) throw new Error(`Unbekannte Quelle "${c.type}"`);
    return fetcher(c, context);
  };
  if (!config.fallback) return { raw: await fetchPrimary(config, context, fetchOne), fallbackReason: null };
  let reason;
  try {
    const raw = await fetchPrimary(config, context, fetchOne);
    if (raw.length) return { raw, fallbackReason: null };
    reason = new Error('keine Vorstellungen');
  } catch (err) {
    reason = err;
  }
  try {
    const raw = await fetchOne(config.fallback);
    console.warn(`${config.type} ausgefallen (${errorMessage(reason)}), nutze ${config.fallback.type}`);
    return { raw, fallbackReason: reason };
  } catch {
    throw reason; // beide ausgefallen: der Fehler der Hauptquelle ist der aussagekräftigere
  }
}

async function fetchPrimary(config, context, fetchOne) {
  if (!config.supplement) return fetchOne(config);
  const [main, extra] = await Promise.allSettled([fetchOne(config), fetchOne(config.supplement)]);
  if (main.status === 'rejected' && extra.status === 'rejected') throw main.reason;
  if (extra.status === 'rejected') {
    console.warn(`Ergänzungsquelle ${config.supplement.type} fehlgeschlagen: ${errorMessage(extra.reason)}`);
    return main.value;
  }
  if (main.status === 'rejected') {
    console.warn(`Hauptquelle ${config.type} fehlgeschlagen, nutze ${config.supplement.type}: ${errorMessage(main.reason)}`);
    return extra.value;
  }
  return mergeByDay(main.value, extra.value, context);
}

/** Vorstellungen eines Kinos aus dem letzten Lauf (falls heute alle Quellen ausfallen). */
function previousShows(previous, cinemaId, range) {
  if (!previous?.shows) return [];
  const films = previous.films ?? {};
  const starts = (previous.starts ?? []).map((s) => ({ ...s, start: true }));
  return normalizeShows(
    [...previous.shows, ...starts]
      .filter((s) => s.cinema === cinemaId)
      .map((s) => {
        const film = films[s.film] ?? {};
        return { ...s, title: film.title ?? s.film, duration: film.duration, originalTitle: film.original, year: film.year };
      }),
    cinemaId,
    range,
  );
}

/** Häufigster Wert eines Feldes je Film über alle Kinos (bei Gleichstand der größere bzw. spätere). */
function mostCommon(shows, field) {
  const counts = new Map();
  for (const s of shows) {
    if (!s[field]) continue;
    const key = filmKey(s.title);
    if (!counts.has(key)) counts.set(key, new Map());
    const perFilm = counts.get(key);
    perFilm.set(s[field], (perFilm.get(s[field]) ?? 0) + 1);
  }
  const result = new Map();
  for (const [key, perFilm] of counts) {
    const [best] = [...perFilm.entries()].sort((a, b) => b[1] - a[1] || (b[0] > a[0] ? 1 : b[0] < a[0] ? -1 : 0));
    result.set(key, best[0]);
  }
  return result;
}

/**
 * Holt alle Kinos. Fällt die Quelle eines Kinos aus, bleiben dessen Vorstellungen vom letzten Lauf stehen.
 * Abhängigkeiten sind injizierbar, damit sich das in Tests ohne Netz prüfen lässt.
 */
export async function collect({
  today,
  cinemas = CITIES.leipzig.cinemas,
  sources = SOURCES,
  previous = null,
  now = new Date(),
  ratings = new Map(), // IMDb-Bewertungen je Film (aus scraper/data/imdb.json)
  imdbTitles = new Map(), // englischer/Originaltitel und Startjahr bei IMDb – für den Watchlist-Abgleich
}) {
  const days = Array.from({ length: DAYS }, (_, i) => addDays(today, i));
  // Gespeichert wird weiter voraus als die Woche der Seite – für "Demnächst"
  const range = { first: today, last: addDays(today, AHEAD_DAYS - 1) };
  const nowTime = berlinTime(now);
  const context = { today, days, nowTime };

  // Höchstens 6 Kinos gleichzeitig – schont die Server (Hamburg hat über 30 Kinos, die meisten bei kinoheld)
  const results = await mapLimit(cinemas, 6, async (cinema) => {
    // Quellen mit eigener Adresse (iCal, cineprog, kino-zeit.de) heißen nach ihrer Webseite
    const label = (c) => (c.url ? new URL(c.url).hostname.replace(/^www\./, '') : (SOURCE_LABELS[c.type] ?? c.type));
    const base = {
      id: cinema.id,
      name: cinema.name,
      address: cinema.address,
      ...(cinema.location ? { location: cinema.location } : {}), // [Breite, Länge] – für den Umkreis-Filter
      website: cinema.website,
      source: [cinema.source, cinema.source.supplement].filter(Boolean).map(label).join(' + '),
    };
    try {
      const { raw, fallbackReason } = await fetchRaw(cinema.source, context, sources);
      if (fallbackReason) base.source = `${label(cinema.source.fallback)} (Ersatz – ${label(cinema.source)} nicht erreichbar)`;
      const shows = normalizeShows(raw, cinema.id, range);
      // Gar nichts gefunden, obwohl beim letzten Abruf noch kommende Vorstellungen angekündigt waren?
      // Dann hat sich vermutlich die Webseite geändert – lieber die alten Daten behalten und Alarm
      // schlagen. (Waren nur noch heutige, schon begonnene übrig, ist "nichts" dagegen normal.)
      if (raw.length === 0) {
        const old = previousShows(previous, cinema.id, range);
        if (old.some((s) => !s.start && (s.date > today || (s.date === today && s.time > nowTime)))) {
          return {
            cinema: { ...base, status: 'stale', message: 'Keine Vorstellungen gefunden – hat sich die Webseite des Kinos geändert?' },
            shows: old,
          };
        }
      }
      return { cinema: { ...base, status: 'ok' }, shows };
    } catch (err) {
      const old = previousShows(previous, cinema.id, range);
      return { cinema: { ...base, status: old.length ? 'stale' : 'error', message: errorMessage(err) }, shows: old };
    }
  });

  // Filmtitel über alle Kinos vereinheitlichen
  const allShows = results.flatMap((r) => r.shows);
  const displayTitles = chooseDisplayTitles(allShows.map((s) => s.title));
  const durations = mostCommon(allShows, 'duration');
  const originals = mostCommon(allShows, 'originalTitle');
  const years = mostCommon(allShows, 'year');
  const titleYears = mostCommon(allShows, 'titleYear');
  // Wörterbuch aus Beschreibungen und Titeln, um Titel in VERSALIEN normal zu schreiben
  const caseDictionary = buildCaseDictionary(new Set([...allShows.map((s) => s.description), ...allShows.map((s) => s.title)]));
  const films = {};
  const seen = new Set();
  const shows = [];
  const starts = [];
  const cinemaOrder = new Map(results.map((r, i) => [r.cinema.id, i]));
  // Nur der Filmstart bekannt? Überflüssig, sobald das Kino Termine für den Film nennt.
  const timed = new Set(allShows.filter((s) => !s.start).map((s) => `${s.cinema}|${filmKey(s.title)}`));
  for (const s of allShows) {
    if (s.start && timed.has(`${s.cinema}|${filmKey(s.title)}`)) continue;
    const film = filmKey(s.title);
    const dedupeKey = [s.cinema, s.date, s.time, film, s.version ?? ''].join('|');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    if (!films[film]) {
      films[film] = { title: smartCase(displayTitles.get(film), caseDictionary) };
      if (durations.has(film)) films[film].duration = durations.get(film);
      // Originaltitel und Jahr helfen bei der Zuordnung zu IMDb (src/imdb.js)
      if (originals.has(film) && filmKey(originals.get(film)) !== film) films[film].original = originals.get(film);
      const year = titleYears.get(film) ?? years.get(film);
      if (year) films[film].year = year;
      if (ratings.has(film)) films[film].imdb = ratings.get(film);
      const imdb = imdbTitles.get(film);
      if (imdb) {
        // nur Titel, die anders lauten als der angezeigte ("Love Actually" zu "Tatsächlich… Liebe")
        const aka = [...new Set(imdb.names)].filter((n) => filmKey(n) !== film && filmKey(n) !== filmKey(films[film].title));
        if (aka.length) films[film].aka = aka;
        if (imdb.released) films[film].released = imdb.released;
      }
    }
    if (s.start) {
      starts.push({ cinema: s.cinema, film, date: s.date, ...(s.label ? { label: s.label } : {}), ...(s.url ? { url: s.url } : {}) });
      continue;
    }
    const show = { cinema: s.cinema, film, date: s.date, time: s.time };
    if (s.version) show.version = s.version;
    if (s.extras.length) show.extras = s.extras;
    if (s.label) show.label = s.label;
    if (s.screen) show.screen = s.screen;
    if (s.url) show.url = s.url;
    shows.push(show);
  }
  shows.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.time.localeCompare(b.time) ||
      cinemaOrder.get(a.cinema) - cinemaOrder.get(b.cinema) ||
      films[a.film].title.localeCompare(films[b.film].title, 'de'),
  );
  starts.sort((a, b) => a.date.localeCompare(b.date) || films[a.film].title.localeCompare(films[b.film].title, 'de'));

  const counts = {};
  for (const s of shows) counts[s.cinema] = (counts[s.cinema] ?? 0) + 1;
  // Seit wann besteht ein Problem? Wird von Lauf zu Lauf weitergereicht, bis das Kino wieder ok ist.
  const previousCinemas = new Map((previous?.cinemas ?? []).map((c) => [c.id, c]));
  const cinemaList = results.map((r) => {
    const cinema = { ...r.cinema, shows: counts[r.cinema.id] ?? 0 };
    const before = previousCinemas.get(cinema.id);
    if (cinema.status !== 'ok') {
      cinema.since =
        before && before.status !== 'ok' ? (before.since ?? previous.generatedAt ?? now.toISOString()) : now.toISOString();
    }
    // Wann zuletzt eine Mail zu diesem Kino ging – bleibt auch über kurze Erholungen hinweg erhalten
    if (before?.alerted && now - new Date(before.alerted) < ALERT_REPEAT_MS) cinema.alerted = before.alerted;
    return cinema;
  });

  return {
    generatedAt: now.toISOString(),
    days,
    cinemas: cinemaList,
    films: Object.fromEntries(Object.entries(films).sort(([, a], [, b]) => a.title.localeCompare(b.title, 'de'))),
    shows,
    starts, // Filme, von denen nur der Start bekannt ist (noch ohne Uhrzeiten) – für "Demnächst"
  };
}

/** JSON mit einer Zeile pro Vorstellung – kompakt und mit gut lesbaren Git-Diffs. */
export function formatProgram(data) {
  const list = (items) => items.map((item) => `    ${JSON.stringify(item)}`).join(',\n');
  const films = Object.entries(data.films)
    .map(([key, film]) => `    ${JSON.stringify(key)}: ${JSON.stringify(film)}`)
    .join(',\n');
  return [
    '{',
    `  "generatedAt": ${JSON.stringify(data.generatedAt)},`,
    `  "days": ${JSON.stringify(data.days)},`,
    `  "cinemas": [\n${list(data.cinemas)}\n  ],`,
    `  "films": {\n${films}\n  },`,
    `  "shows": [\n${list(data.shows)}\n  ],`,
    `  "starts": [${data.starts?.length ? `\n${list(data.starts)}\n  ` : ''}]`,
    '}',
    '',
  ].join('\n');
}

/**
 * Soll der Lauf rot werden (und GitHub eine Mail schicken)? Der Workflow läuft stündlich, deshalb nicht
 * bei jedem Problem: erst wenn eines seit ALERT_AFTER_MS besteht – und danach, solange es anhält,
 * einmal am Tag beim Lauf zwischen 18 und 19 Uhr. Zu jedem Kino höchstens eine Mail in ALERT_REPEAT_MS,
 * auch wenn es zwischendurch kurz wieder ging. Merkt sich die Mail an den Kinos (`alerted`).
 */
export function shouldAlert(problems, previousAt, now) {
  const lasting = (c, at) => at - new Date(c.since ?? now) >= ALERT_AFTER_MS;
  const due = (c) => !c.alerted || now - new Date(c.alerted) >= ALERT_REPEAT_MS;
  const before = previousAt ? new Date(previousAt) : null;
  const persistent = problems.filter((c) => lasting(c, now));
  const newlyPersistent = persistent.filter((c) => !(before && lasting(c, before)) && due(c));
  const reminder = berlinTime(now).startsWith('18:') && persistent.some(due);
  const alert = newlyPersistent.length > 0 || reminder;
  if (alert) for (const c of persistent) c.alerted = now.toISOString();
  return alert;
}

async function readPrevious(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const cityId = args.includes('--city') ? args[args.indexOf('--city') + 1] : 'leipzig';
  const city = CITIES[cityId];
  if (!city) throw new Error(`Unbekannte Stadt "${cityId}" – möglich: ${Object.keys(CITIES).join(', ')}`);
  const outFile = join(city.siteDir, 'data', 'program.json');

  const now = new Date();
  const previous = await readPrevious(outFile);
  const cache = await readCache();
  const ratings = ratingsForProgram(cache);
  const imdbTitles = namesForProgram(cache);
  const data = await collect({ today: berlinDate(now), cinemas: city.cinemas, previous, now, ratings, imdbTitles });

  const rows = data.cinemas.map((c) => ({
    Kino: c.name,
    Quelle: c.source,
    Status: c.status,
    Vorstellungen: c.shows,
    Hinweis: c.message ?? '',
  }));
  console.table(rows);
  console.log(`${data.shows.length} Vorstellungen, ${Object.keys(data.films).length} Filme (${data.days[0]} bis ${data.days.at(-1)})`);

  const problems = data.cinemas.filter((c) => c.status !== 'ok');
  const alert = shouldAlert(problems, previous?.generatedAt, now);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### Kinoprogramm ${city.name} ${data.days[0]} bis ${data.days.at(-1)}`,
      '',
      '| Kino | Quelle | Status | Vorstellungen | Hinweis |',
      '| --- | --- | --- | ---: | --- |',
      ...rows.map((r) => `| ${r.Kino} | ${r.Quelle} | ${r.Status} | ${r.Vorstellungen} | ${r.Hinweis.replace(/\|/g, '/')} |`),
      '',
    ].join('\n');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, md);
  }
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `problems=${problems.length}\nalert=${alert}\n`);
  }

  if (data.shows.length === 0) {
    throw new Error('Keine einzige Vorstellung gefunden – alte Daten bleiben unverändert.');
  }
  if (dryRun) return;

  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, formatProgram(data));
  console.log(`Geschrieben: ${outFile}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
