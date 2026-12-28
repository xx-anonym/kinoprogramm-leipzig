'use strict';

const TZ = 'Europe/Berlin';
const DAYS_SHOWN = 7;
const LATER = 'later'; // "Demnächst": alles nach den angezeigten Tagen (Vorpremieren, Vorverkauf)
const LATER_PER_ROW = 3; // dort je Kino und Film zunächst nur die ersten Termine
const STORAGE_KEY = 'kinoprogramm-leipzig:v1';
const BOOKMARK_KEY = 'kinoprogramm-leipzig:merkliste';
const EMAIL_KEY = 'kinoprogramm-leipzig:email';
const CITY = 'leipzig'; // für Hamburg ersetzt scraper/src/sites.js Stadtnamen
const CITY_NAME = 'Leipzig';
// Mail-Benachrichtigungen: eine Server-Adresse für alle Städte (api/ im Hauptverzeichnis des Repositorys)
const ALERT_API = 'https://kinoprogramm-leipzig.vercel.app/api/alerts';
const STAR_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.8 5.8 6.4.9-4.6 4.5 1.1 6.3L12 17.3l-5.7 3 1.1-6.3-4.6-4.5 6.4-.9z"/></svg>';
const CALENDAR_SVG =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>';
// Geschätzte Werbung/Trailer vor dem Film – für die Endzeit
const AD_MINUTES = 20;
const TIME_OPTIONS = Array.from({ length: 14 }, (_, i) => `${String(10 + i).padStart(2, '0')}:00`);
const VERSION_LABEL = { OmU: 'Original mit Untertiteln', OmeU: 'Original mit englischen Untertiteln', OV: 'Originalfassung' };
const STATUS_LABEL = {
  ok: 'aktuell',
  stale: 'Quelle nicht erreichbar – Daten vom letzten erfolgreichen Abruf',
  error: 'Quelle nicht erreichbar',
};

const $ = (sel) => document.querySelector(sel);

const state = {
  data: null,
  day: null,
  view: 'kino',
  query: '',
  hidden: new Set(),
  from: '', // '' | 'now' | 'HH:MM' – Beginn frühestens
  until: '', // '' | 'HH:MM' – Beginn spätestens
  plz: '', // Umkreis-Filter: Postleitzahl …
  radius: 0, // … und Radius in km (0 = beliebig)
  center: null, // [Breite, Länge] der Postleitzahl, sobald bekannt
  outside: new Set(), // Kinos außerhalb des Umkreises
  expanded: new Set(), // "Demnächst": aufgeklappte Zeilen (Film|Kino)
};
const RADIUS_OPTIONS = [5, 10, 15, 20, 25, 30, 50];

// ---------- Hilfsfunktionen ----------

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fold = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '');

function berlinNow() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date())
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function addDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const weekday = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('de-DE', { weekday: 'short', timeZone: 'UTC' });
const shortDate = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;

/** Letzter Tag in der Tagesleiste; danach beginnt "Demnächst". */
const lastShownDay = () => addDays(state.today, DAYS_SHOWN - 1);

/** Filme, die in den angezeigten Tagen laufen (egal in welchem Kino) – die sind nicht "demnächst". */
let currentFilmsCache = { key: null, films: new Set() };
function currentFilms() {
  const last = lastShownDay();
  if (currentFilmsCache.key !== state.data.generatedAt + last) {
    currentFilmsCache = {
      key: state.data.generatedAt + last,
      films: new Set(state.data.shows.filter((s) => s.date >= state.today && s.date <= last).map((s) => s.film)),
    };
  }
  return currentFilmsCache.films;
}

/**
 * Filme, von denen das Kino nur den Start nennt, noch ohne Uhrzeiten (program.json: starts) – als
 * Vorstellungen ohne Zeit (`start: true`), die nur unter „Demnächst“ erscheinen.
 */
let startsCache = { key: null, shows: [] };
function startShows() {
  if (startsCache.key !== state.data.generatedAt) {
    startsCache = {
      key: state.data.generatedAt,
      shows: (state.data.starts ?? []).map((s) => ({ ...s, time: '', start: true })),
    };
  }
  return startsCache.shows;
}

/**
 * "Demnächst": Filme und Sondervorstellungen, die erst nach den angezeigten Tagen laufen – und Filme mit
 * angekündigtem Start, für die es noch keine Uhrzeiten gibt (auch wenn der Start in diese Woche fällt).
 */
const isLater = (show) => (show.start || show.date > lastShownDay()) && !currentFilms().has(show.film);

/** Gehört die Vorstellung zum gewählten Tag (oder zu "Demnächst")? */
const inSelectedDay = (show) => (state.day === LATER ? isLater(show) : show.date === state.day);

function dayLabel(iso, today) {
  if (iso === today) return 'Heute';
  if (iso === addDays(today, 1)) return 'Morgen';
  return weekday(iso);
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    if (saved.view === 'kino' || saved.view === 'film') state.view = saved.view;
    if (Array.isArray(saved.hidden)) state.hidden = new Set(saved.hidden);
    if (saved.from === 'now' || TIME_OPTIONS.includes(saved.from)) state.from = saved.from;
    if (TIME_OPTIONS.includes(saved.until)) state.until = saved.until;
    if (/^\d{5}$/.test(saved.plz ?? '')) state.plz = saved.plz;
    if (RADIUS_OPTIONS.includes(saved.radius)) state.radius = saved.radius;
  } catch {
    /* Einstellungen sind optional */
  }
}

function saveSettings() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        view: state.view,
        hidden: [...state.hidden],
        from: state.from,
        until: state.until,
        plz: state.plz,
        radius: state.radius,
      }),
    );
  } catch {
    /* z. B. privater Modus */
  }
}

// ---------- Daten aufbereiten ----------

/** Uhrzeit-Filter: Beginn ab … bis … ("ab jetzt" blendet heute Vergangenes aus). */
function matchesTime(show, now = berlinNow()) {
  const { from, until } = state;
  if (from === 'now' && show.date === now.date && show.time < now.time) return false;
  if (from && from !== 'now' && show.time < from) return false;
  if (until && show.time > until) return false;
  return true;
}

function timeFilterLabel() {
  const parts = [];
  if (state.from) parts.push(state.from === 'now' ? 'ab jetzt' : `ab ${state.from}`);
  if (state.until) parts.push(`bis ${state.until}`);
  return parts.join(' ');
}

// ---------- Umkreis ----------

let plzTable = null; // plz.json wird erst geladen, wenn jemand eine Postleitzahl eingibt

/** Luftlinie in km zwischen zwei Punkten [Breite, Länge]. */
function distanceKm([lat1, lon1], [lat2, lon2]) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

function cinemaDistance(cinema) {
  return state.center && cinema?.location ? distanceKm(state.center, cinema.location) : null;
}

const formatKm = (km) => `${km < 10 ? km.toLocaleString('de-DE', { maximumFractionDigits: 1 }) : Math.round(km)} km`;

/** Postleitzahl → Mittelpunkt; danach die Kinos außerhalb des Radius bestimmen. */
async function updateRadius() {
  state.center = null;
  if (/^\d{5}$/.test(state.plz)) {
    try {
      plzTable ??= await (await fetch('plz.json')).json();
      state.center = plzTable[state.plz] ?? null;
    } catch {
      plzTable = null; // später erneut versuchen (z. B. offline)
    }
  }
  const outside = new Set();
  if (state.center && state.radius && state.data) {
    for (const c of state.data.cinemas) {
      const km = cinemaDistance(c);
      if (km != null && km > state.radius) outside.add(c.id);
    }
  }
  state.outside = outside;
  sortCinemas();
}

/** Kinos alphabetisch – oder nach Entfernung, sobald eine bekannte Postleitzahl eingegeben ist. */
function sortCinemas() {
  if (!state.data) return;
  const byName = (a, b) => a.name.localeCompare(b.name, 'de', { numeric: true });
  state.data.cinemas.sort((a, b) => {
    if (state.center) {
      const diff = (cinemaDistance(a) ?? Infinity) - (cinemaDistance(b) ?? Infinity);
      if (diff) return diff;
    }
    return byName(a, b);
  });
}

/** Kino ausgeblendet – von Hand oder weil es außerhalb des Umkreises liegt. */
const isExcluded = (cinemaId) => state.hidden.has(cinemaId) || state.outside.has(cinemaId);

function radiusNote() {
  if (!state.plz) return '';
  if (!/^\d{5}$/.test(state.plz)) return '';
  if (!state.center) return plzTable ? 'PLZ nicht gefunden' : '';
  return state.radius ? 'Luftlinie, nach Entfernung sortiert' : 'Kinos nach Entfernung sortiert (Luftlinie)';
}

const queryTokens = () => fold(state.query).split(/\s+/).filter(Boolean);

/** Passt die Vorstellung zur Suche? (Titel, Fassung, 3D, Veranstaltung) – gleiche Regel wie api/_lib/alerts.js */
function matchesQuery(show, tokens) {
  if (!tokens.length) return true;
  const haystack = fold(`${state.data.films[show.film]?.title ?? ''} ${show.version ?? ''} ${(show.extras || []).join(' ')} ${show.label ?? ''}`);
  return tokens.every((t) => haystack.includes(t));
}

function visibleShows() {
  const tokens = queryTokens();
  const now = berlinNow();
  const shows = state.data.shows.filter((s) => inSelectedDay(s) && !isExcluded(s.cinema) && matchesTime(s, now) && matchesQuery(s, tokens));
  if (state.day !== LATER) return shows;
  // Filmstarts ohne Uhrzeit: der Zeitfilter greift hier nicht
  return [...shows, ...startShows().filter((s) => isLater(s) && !isExcluded(s.cinema) && matchesQuery(s, tokens))];
}

function groupBy(items, keyFn) {
  const map = new Map();
  for (const item of items) {
    const key = keyFn(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
}

const byTitle = (a, b) => state.data.films[a].title.localeCompare(state.data.films[b].title, 'de', { sensitivity: 'base' });

/** Filme alphabetisch – in "Demnächst" nach dem ersten Termin (was kommt zuerst?). */
const laterFirst = (showsByFilm) =>
  state.day === LATER
    ? (a, b) => firstDate(showsByFilm.get(a)).localeCompare(firstDate(showsByFilm.get(b))) || byTitle(a, b)
    : byTitle;

// ---------- Darstellung ----------

// Vorsätze wie „Literatur trifft Film": oder Premiere: gehören nicht zum Filmtitel
const EVENT_PREFIX =
  /\b(premiere|special|spezial|screening|reihe|preview|sneak|kurzfilm|ladies night|trifft film|klassiker|cinespecial|halloween|filmgespräch)\b/i;
const QUOTE = /["„“”‚‘’«»]/;
const QUOTES = new RegExp(QUOTE.source, 'g');

/** Suchbegriff für den Trailer: nur der eigentliche Filmtitel, ohne Anführungszeichen. */
function trailerQuery(title) {
  let t = String(title);
  const m = /^(.+?):\s+(.+)$/.exec(t);
  if (m && (QUOTE.test(m[1]) || EVENT_PREFIX.test(m[1]))) t = m[2];
  t = t
    .replace(/\s+\+\s+.*$/, '') // "+ Filmgespräch mit …"
    .replace(/\s*\([^)]*\)/g, '') // Zusätze in Klammern
    .replace(QUOTES, '') // Anführungszeichen erzwingen bei YouTube exakte Treffer
    .replace(/\s{2,}/g, ' ')
    .trim();
  return `${t || title} trailer deutsch`;
}

/** IMDb-Bewertung als kleiner Link neben dem Titel (nur wenn der Scraper eine sichere Zuordnung hat). */
function ratingLink(film) {
  const imdb = film?.imdb;
  if (!imdb?.id || !imdb.rating) return '';
  const rating = imdb.rating.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const votes = (imdb.votes ?? 0).toLocaleString('de-DE');
  const url = `https://www.imdb.com/title/${encodeURIComponent(imdb.id)}/`;
  return `<a class="rating" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="IMDb-Bewertung ${rating} von 10 (${votes} Stimmen)">IMDb ${rating}</a>`;
}

function trailerLink(title) {
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(trailerQuery(title))}`;
  return `<a class="trailer" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="Trailer auf YouTube suchen">Trailer</a>`;
}

/** Geschätztes Ende: Beginn + Filmlänge + Werbung. */
function endTime(show, duration = state.data.films[show.film]?.duration) {
  if (!duration) return null;
  const [h, m] = show.time.split(':').map(Number);
  const total = (h * 60 + m + duration + AD_MINUTES) % (24 * 60);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** Filmstart ohne Uhrzeit: „ab Do 21.01.“ */
function startChip(show) {
  const label = show.label ? `<span class="badge badge-event" title="${escapeHtml(show.label)}">${escapeHtml(show.label.length > 24 ? `${show.label.slice(0, 23).trimEnd()}…` : show.label)}</span>` : '';
  const tip = [show.label, 'Start laut Kino – die Uhrzeiten stehen noch nicht fest'].filter(Boolean).join(' · ');
  const inner = `<span><span class="date">ab ${weekday(show.date)} ${shortDate(show.date)}</span> <span class="soon">Zeiten folgen</span></span>${label}`;
  return show.url
    ? `<a class="time time-start" href="${escapeHtml(show.url)}" target="_blank" rel="noopener" title="${escapeHtml(tip)}">${inner}</a>`
    : `<span class="time time-start" title="${escapeHtml(tip)}">${inner}</span>`;
}

function timeChip(show, now, duration = state.data.films[show.film]?.duration, { withDate = false } = {}) {
  if (show.start) return startChip(show);
  const past = show.date === now.date && show.time < now.time;
  // In "Demnächst" steht das Datum vorn – dafür ohne Endzeit, sonst werden die Knöpfe zu breit
  const end = withDate ? null : endTime(show, duration);
  const badges = [show.version, ...(show.extras || [])]
    .filter(Boolean)
    .map((b) => `<span class="badge" title="${escapeHtml(VERSION_LABEL[b] || b)}">${escapeHtml(b)}</span>`)
    .join('');
  // Sonderveranstaltung, z. B. "Premiere" oder "+ Filmgespräch mit …"
  const label = show.label
    ? `<span class="badge badge-event" title="${escapeHtml(show.label)}">${escapeHtml(show.label.length > 24 ? `${show.label.slice(0, 23).trimEnd()}…` : show.label)}</span>`
    : '';
  const tip = [
    show.label,
    end && `Ende ca. ${end} (${duration} Min. Film + ca. ${AD_MINUTES} Min. Werbung)`,
    show.screen,
    VERSION_LABEL[show.version],
  ]
    .filter(Boolean)
    .join(' · ');
  const cls = `time${past ? ' past' : ''}`;
  const date = withDate ? `<span class="date">${weekday(show.date)} ${shortDate(show.date)}</span> ` : '';
  const inner = `<span>${date}${show.time}${end ? `<span class="end">–${end}</span>` : ''}</span>${badges}${label}`;
  if (show.url) {
    return `<a class="${cls}" href="${escapeHtml(show.url)}" target="_blank" rel="noopener" title="${escapeHtml(tip || 'Tickets & Infos')}">${inner}</a>`;
  }
  return `<span class="${cls}"${tip ? ` title="${escapeHtml(tip)}"` : ''}>${inner}</span>`;
}

// ---------- Merkliste ----------

let bookmarks = new Map(); // id → Momentaufnahme der Vorstellung (bleibt lesbar, auch wenn sie aus dem Programm fällt)

const showId = (s) => `${s.cinema}|${s.date}|${s.time}|${s.film}`;

function loadBookmarks() {
  try {
    const list = JSON.parse(localStorage.getItem(BOOKMARK_KEY) || '[]');
    const today = berlinNow().date;
    // Vergangene Tage fliegen automatisch raus
    bookmarks = new Map(list.filter((b) => b?.id && b.date >= today).map((b) => [b.id, b]));
  } catch {
    bookmarks = new Map();
  }
}

function saveBookmarks() {
  try {
    localStorage.setItem(BOOKMARK_KEY, JSON.stringify([...bookmarks.values()]));
  } catch {
    /* z. B. privater Modus */
  }
}

function toggleBookmark(id) {
  if (bookmarks.has(id)) {
    bookmarks.delete(id);
  } else {
    const show = state.data.shows.find((s) => showId(s) === id);
    if (!show) return;
    const film = state.data.films[show.film];
    bookmarks.set(id, {
      id,
      cinema: show.cinema,
      cinemaName: state.data.cinemas.find((c) => c.id === show.cinema)?.name ?? show.cinema,
      film: show.film,
      title: film?.title ?? show.film,
      duration: film?.duration ?? null,
      date: show.date,
      time: show.time,
      version: show.version ?? null,
      extras: show.extras ?? [],
      label: show.label ?? null,
      url: show.url ?? null,
    });
  }
  saveBookmarks();
  // Alle Sterne dieser Vorstellung (Programm und Merkliste) aktualisieren
  document.querySelectorAll(`[data-star="${CSS.escape(id)}"]`).forEach((btn) => setStar(btn, bookmarks.has(id)));
  renderBookmarkToggle();
}

function setStar(btn, on) {
  btn.setAttribute('aria-pressed', String(on));
  btn.title = on ? 'Gemerkt – klicken zum Entfernen' : 'Merken';
}

function starButton(show, title) {
  const id = showId(show);
  const on = bookmarks.has(id);
  return `<button type="button" class="star" data-star="${escapeHtml(id)}" aria-pressed="${on}" aria-label="${escapeHtml(`${title}, ${show.time} merken`)}" title="${on ? 'Gemerkt – klicken zum Entfernen' : 'Merken'}">${STAR_SVG}</button>`;
}

/** Uhrzeit mit Merken-Stern dahinter. */
function showItem(show, now) {
  if (show.start) return `<span class="show">${startChip(show)}</span>`; // ohne Uhrzeit nichts zu merken
  const chip = timeChip(show, now, undefined, { withDate: state.day === LATER });
  return `<span class="show">${chip}${starButton(show, state.data.films[show.film]?.title ?? '')}</span>`;
}

/** Vorstellungen einer Zeile – in "Demnächst" erst nur die ersten, der Rest zum Aufklappen. */
function showList(shows, rowKey, now) {
  const all = state.day === LATER && !state.expanded.has(rowKey) ? shows.slice(0, LATER_PER_ROW) : shows;
  const more = shows.length - all.length;
  const toggle = more
    ? `<button type="button" class="more" data-expand="${escapeHtml(rowKey)}">+ ${more} weitere</button>`
    : '';
  return all.map((s) => showItem(s, now)).join('') + toggle;
}

/** Erster Termin eines Films in einer Liste von Vorstellungen (die sind nach Datum sortiert). */
const firstDate = (shows) => shows.reduce((min, s) => (s.date < min ? s.date : min), '9999');

function renderBookmarkToggle() {
  const count = bookmarks.size;
  const btn = $('#bm-toggle');
  btn.classList.toggle('has-items', count > 0);
  btn.setAttribute('aria-label', count ? `Merkliste (${count})` : 'Merkliste');
  const badge = $('#bm-count');
  badge.textContent = String(count);
  badge.hidden = count === 0;
}

const sortedBookmarks = () => [...bookmarks.values()].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));

const calendarButton = (b) =>
  `<button type="button" class="cal" data-cal="${escapeHtml(b.id)}" aria-label="${escapeHtml(`${b.title}, ${b.time} in den Kalender`)}" title="In den Kalender">${CALENDAR_SVG}</button>`;

function renderBookmarks() {
  const body = $('#merkliste-body');
  const list = sortedBookmarks();
  if (!list.length) {
    body.innerHTML = `<p class="empty">Noch nichts gemerkt. Tippe bei einer Vorstellung auf den Stern, um sie hier zu sammeln.</p>`;
    return;
  }
  const now = berlinNow();
  const known = new Set(state.data ? state.data.shows.map(showId) : []);
  const covered = new Set(state.data?.days ?? []);
  const sections = [...groupBy(list, (b) => b.date)].map(([date, items]) => {
    const label = dayLabel(date, now.date);
    const heading = label === 'Heute' || label === 'Morgen' ? `${label}, ${weekday(date)} ${shortDate(date)}` : `${label} ${shortDate(date)}`;
    const rows = items
      .map((b) => {
        // Liegt der Tag im geladenen Programm, die Vorstellung fehlt aber: vermutlich abgesagt/verschoben
        const missing = covered.has(b.date) && !known.has(b.id);
        return `<li class="row${missing ? ' missing' : ''}">
          <div>
            <p class="row-title">${escapeHtml(b.title)}</p>
            <span class="sub">${escapeHtml(b.cinemaName)}${missing ? ' · nicht mehr im Programm' : ''}</span>
          </div>
          <div class="times"><span class="show">${timeChip(b, now, b.duration)}${starButton(b, b.title)}${calendarButton(b)}</span></div>
        </li>`;
      })
      .join('');
    return `<section class="bm-day"><h3>${heading}</h3><ul class="rows">${rows}</ul></section>`;
  });
  const all = list.length > 1 ? '<button type="button" data-cal-all>Alle in den Kalender</button> ' : '';
  body.innerHTML = `${sections.join('')}<p class="bm-actions">${all}<button type="button" data-bm-clear>Alle entfernen</button></p>`;
}

// ---------- Kalender ----------

/** Datum + Uhrzeit plus Minuten, auch über Mitternacht hinweg. */
function addMinutes({ date, time }, minutes) {
  const t = new Date(`${date}T${time}:00Z`);
  t.setUTCMinutes(t.getUTCMinutes() + minutes);
  return { date: t.toISOString().slice(0, 10), time: t.toISOString().slice(11, 16) };
}

/** Termin aus einem Eintrag der Merkliste. Länge unbekannt → zwei Stunden. */
function calendarEvent(b) {
  const cinema = state.data?.cinemas.find((c) => c.id === b.cinema);
  const start = { date: b.date, time: b.time };
  const tags = [b.version, ...(b.extras || [])].filter(Boolean);
  return {
    uid: `${b.id.replace(/[^a-z0-9]+/gi, '-')}@${window.location.hostname || 'kinoprogramm'}`,
    title: `${b.title}${tags.length ? ` (${tags.join(', ')})` : ''}`,
    place: [b.cinemaName, cinema?.address].filter(Boolean).join(', '),
    details: [
      b.label,
      b.duration ? `Film ${b.duration} Min. + ca. ${AD_MINUTES} Min. Werbung` : null,
      b.url ? `Tickets: ${b.url}` : null,
      `Kinoprogramm: ${window.location.origin}`,
    ]
      .filter(Boolean)
      .join('\n'),
    start,
    end: addMinutes(start, (b.duration ?? 100) + AD_MINUTES),
    url: b.url,
  };
}

const icsDateTime = ({ date, time }) => `${date.replace(/-/g, '')}T${time.replace(':', '')}00`;
const icsText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');

/** Zeilen nach RFC 5545 nach 75 Bytes umbrechen (Folgezeilen beginnen mit einem Leerzeichen). */
function icsFold(line) {
  const encoder = new TextEncoder();
  const parts = [];
  let current = '';
  for (const ch of line) {
    if (encoder.encode(current + ch).length > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = ch;
    } else current += ch;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

// Mitteleuropäische Zeit mit Sommerzeit – damit jeder Kalender die Uhrzeit richtig einordnet
const ICS_TIMEZONE = [
  'BEGIN:VTIMEZONE',
  `TZID:${TZ}`,
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0200',
  'TZNAME:MESZ',
  'DTSTART:19700329T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'TZNAME:MEZ',
  'DTSTART:19701025T030000',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
];

/** iCalendar-Datei (.ics) mit einem Termin je Eintrag, Erinnerung eine Stunde vorher. */
function icsFile(items) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//kinoprogramm-leipzig//Merkliste//DE', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', ...ICS_TIMEZONE];
  for (const e of items.map(calendarEvent)) {
    lines.push(
      'BEGIN:VEVENT',
      `UID:${e.uid}`,
      `DTSTAMP:${stamp}`,
      `DTSTART;TZID=${TZ}:${icsDateTime(e.start)}`,
      `DTEND;TZID=${TZ}:${icsDateTime(e.end)}`,
      `SUMMARY:${icsText(e.title)}`,
      `LOCATION:${icsText(e.place)}`,
      `DESCRIPTION:${icsText(e.details)}`,
      ...(e.url ? [`URL:${e.url}`] : []),
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${icsText(e.title)}`,
      'TRIGGER:-PT1H',
      'END:VALARM',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(icsFold).join('\r\n')}\r\n`;
}

/** Ein Termin direkt in Google Kalender (Android: die Kalender-App öffnet keine .ics-Dateien). */
function googleCalendarUrl(b) {
  const e = calendarEvent(b);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: e.title,
    dates: `${icsDateTime(e.start)}/${icsDateTime(e.end)}`,
    ctz: TZ,
    location: e.place,
    details: e.details,
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

function addToCalendar(items) {
  if (!items.length) return;
  if (items.length === 1 && /Android/i.test(navigator.userAgent)) {
    window.open(googleCalendarUrl(items[0]), '_blank', 'noopener');
    return;
  }
  // iPhone, Mac, Windows: die .ics-Datei öffnet den Kalender zum Übernehmen der Termine
  const slug = (t) => fold(t).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'film';
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([icsFile(items)], { type: 'text/calendar;charset=utf-8' }));
  link.download = items.length === 1 ? `kino-${items[0].date}-${slug(items[0].title)}.ics` : 'kino-merkliste.ics';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

function openBookmarks() {
  renderBookmarks();
  $('#merkliste').showModal();
}

/** Adresse als Link: öffnet in Google Maps die Route zum Kino. */
function addressLink(cinema) {
  if (!cinema.address) return '';
  const url = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${cinema.name}, ${cinema.address}`)}`;
  const km = cinemaDistance(cinema);
  const distance = km == null ? '' : ` <span class="sub" title="Luftlinie ab ${escapeHtml(state.plz)}">${formatKm(km)}</span>`;
  return `<a class="sub address" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="Route in Google Maps">${escapeHtml(cinema.address)}</a>${distance}`;
}

function renderByCinema(shows, now) {
  const { data } = state;
  const byCinema = groupBy(shows, (s) => s.cinema);
  return data.cinemas
    .filter((c) => byCinema.has(c.id))
    .map((c) => {
      const byFilm = groupBy(byCinema.get(c.id), (s) => s.film);
      const rows = [...byFilm.keys()]
        .sort(laterFirst(byFilm))
        .map(
          (film) => `<li class="row">
            <p class="row-title"><button type="button" data-film="${escapeHtml(film)}" title="Wo läuft der Film noch?">${escapeHtml(data.films[film].title)}</button> ${ratingLink(data.films[film])}${trailerLink(data.films[film].title)}</p>
            <div class="times">${showList(byFilm.get(film), `${film}|${c.id}`, now)}</div>
          </li>`,
        )
        .join('');
      return `<section class="card">
        <div class="card-head">
          <h2><a href="${escapeHtml(c.website)}" target="_blank" rel="noopener">${escapeHtml(c.name)}</a></h2>
          ${addressLink(c)}
        </div>
        <ul class="rows">${rows}</ul>
      </section>`;
    })
    .join('');
}

function renderByFilm(shows, now) {
  const { data } = state;
  const cinemaIndex = new Map(data.cinemas.map((c, i) => [c.id, i]));
  const cinemaName = new Map(data.cinemas.map((c) => [c.id, c.name]));
  const byFilm = groupBy(shows, (s) => s.film);
  return [...byFilm.keys()]
    .sort(laterFirst(byFilm))
    .map((film) => {
      const byCinema = groupBy(byFilm.get(film), (s) => s.cinema);
      const rows = [...byCinema.keys()]
        .sort((a, b) => cinemaIndex.get(a) - cinemaIndex.get(b))
        .map(
          (cinema) => `<li class="row">
            <p class="row-title">${escapeHtml(cinemaName.get(cinema))}</p>
            <div class="times">${showList(byCinema.get(cinema), `${film}|${cinema}`, now)}</div>
          </li>`,
        )
        .join('');
      const count = byCinema.size;
      const from = state.day === LATER ? `ab ${weekday(firstDate(byFilm.get(film)))} ${shortDate(firstDate(byFilm.get(film)))} · ` : '';
      return `<section class="card">
        <div class="card-head">
          <h2>${escapeHtml(data.films[film].title)}</h2>
          <span class="sub">${from}${count === 1 ? '1 Kino' : `${count} Kinos`}</span>
          ${ratingLink(data.films[film])}${trailerLink(data.films[film].title)}
        </div>
        <ul class="rows">${rows}</ul>
      </section>`;
    })
    .join('');
}

function renderDays(today) {
  const days = Array.from({ length: DAYS_SHOWN }, (_, i) => addDays(today, i));
  const after = lastShownDay();
  const later = state.data.shows.some(isLater) || startShows().some(isLater)
    ? `<button type="button" class="day day-later" data-day="${LATER}" aria-pressed="${state.day === LATER}" title="Vorverkauf: Filme und Sondervorstellungen, die erst nach dem ${shortDate(after)} laufen">Demnächst<small>ab ${shortDate(addDays(after, 1))}</small></button>`
    : '';
  $('#days').innerHTML =
    days
      .map((d) => {
        const label = dayLabel(d, today);
        return `<button type="button" class="day" data-day="${d}" aria-pressed="${d === state.day}">${label}<small>${shortDate(d)}</small></button>`;
      })
      .join('') + later;
}

function renderFilterPanel() {
  const { data, hidden } = state;
  const counts = {};
  const now = berlinNow();
  for (const s of data.shows) if (inSelectedDay(s) && matchesTime(s, now)) counts[s.cinema] = (counts[s.cinema] || 0) + 1;
  if (state.day === LATER) for (const s of startShows()) if (isLater(s)) counts[s.cinema] = (counts[s.cinema] || 0) + 1;
  $('#filter-list').innerHTML = data.cinemas
    .map((c) => {
      const km = cinemaDistance(c);
      const outside = state.outside.has(c.id);
      return `<label${outside ? ` class="outside" title="Weiter als ${state.radius} km entfernt"` : ''}>
        <input type="checkbox" data-cinema="${escapeHtml(c.id)}" ${hidden.has(c.id) ? '' : 'checked'} />
        <span>${escapeHtml(c.name)}</span>
        ${km == null ? '' : `<span class="dist">${formatKm(km)}</span>`}
        <span class="count">${counts[c.id] || 0}</span>
      </label>`;
    })
    .join('');
  $('#radius-plz').value = state.plz;
  $('#radius-km').value = String(state.radius);
  $('#radius-note').textContent = radiusNote();
  const total = data.cinemas.length;
  const shown = data.cinemas.filter((c) => !isExcluded(c.id)).length;
  const toggle = $('#filter-toggle');
  toggle.textContent = shown === total ? 'Alle Kinos' : `${shown} von ${total} Kinos`;
  toggle.classList.toggle('active', shown !== total);
}

// ---------- Benachrichtigen, sobald ein Film läuft ----------

let alertStatus = null; // null: unbekannt · 'loading' · true/false: Formular anbieten?
const notifyMessages = new Map(); // Suchbegriff → Rückmeldung nach dem Absenden

function ensureAlertStatus() {
  if (alertStatus !== null) return;
  alertStatus = 'loading';
  fetch(`${ALERT_API}/status`)
    .then((res) => (res.ok ? res.json() : { enabled: false }))
    .then((j) => {
      alertStatus = Boolean(j.enabled);
    })
    .catch(() => {
      alertStatus = false;
    })
    .finally(renderProgram);
}

function notifyBox(query) {
  const done = notifyMessages.get(fold(query));
  if (done) return `<p class="notify-done" role="status">${escapeHtml(done)}</p>`;
  if (alertStatus !== true) {
    ensureAlertStatus();
    return '';
  }
  let email = '';
  try {
    email = localStorage.getItem(EMAIL_KEY) || '';
  } catch {
    /* privater Modus */
  }
  return `<form class="notify" data-notify>
    <p>Mail bekommen, sobald „${escapeHtml(query)}“ hier läuft?</p>
    <div class="notify-row">
      <input type="email" name="email" required maxlength="254" placeholder="deine@mail.de" autocomplete="email" value="${escapeHtml(email)}" aria-label="E-Mail-Adresse" />
      <button type="submit">Benachrichtigen</button>
    </div>
    <input type="text" name="website" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true" />
    <p class="notify-small">Zuerst kommt eine Mail zum Bestätigen. Danach eine Benachrichtigung, sobald der Film läuft – auf Wunsch auch bei weiteren Terminen.</p>
  </form>`;
}

const NOTIFY_TEXT = {
  pending: (email) => `Fast geschafft: Eine Mail an ${email} ist unterwegs. Bitte bestätige den Link darin – sonst passiert nichts.`,
  wait: () => 'Die Bestätigungsmail ist schon unterwegs – schau auch im Spam-Ordner nach.',
  active: () => 'Ist schon eingerichtet – du bekommst eine Mail, sobald der Film läuft.',
  limit: () => 'Gerade zu viele Anmeldungen – bitte später noch einmal versuchen.',
};

async function submitNotify(form) {
  const query = state.query.trim();
  const email = form.email.value.trim();
  const button = form.querySelector('button');
  button.disabled = true;
  button.textContent = 'Sende …';
  try {
    localStorage.setItem(EMAIL_KEY, email);
  } catch {
    /* privater Modus */
  }
  let message;
  try {
    const res = await fetch(`${ALERT_API}/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, query, city: CITY, website: form.website.value }),
    });
    const data = await res.json().catch(() => ({}));
    message = NOTIFY_TEXT[data.status]?.(email) ?? data.error;
  } catch {
    message = 'Keine Verbindung – bitte später noch einmal versuchen.';
  }
  notifyMessages.set(fold(query), message || 'Das hat leider nicht geklappt. Bitte später noch einmal versuchen.');
  renderProgram();
}

/** Keine Treffer: Läuft der gesuchte Film an anderen Tagen? Sonst Benachrichtigung anbieten. */
function renderEmpty() {
  const filtered = state.query || state.hidden.size || state.outside.size || state.from || state.until;
  const reset = filtered ? '<button type="button" data-reset>Filter zurücksetzen</button>' : '';
  const query = state.query.trim();
  const tokens = queryTokens();
  if (query.length >= 3 && tokens.length) {
    const now = berlinNow();
    const upcoming = state.data.shows.filter(
      (s) => (s.date > now.date || (s.date === now.date && s.time >= now.time)) && matchesQuery(s, tokens),
    );
    // Filmstarts ohne Uhrzeit zählen für den Sprung nach „Demnächst“ mit
    upcoming.push(...startShows().filter((s) => isLater(s) && matchesQuery(s, tokens)));
    const reachable = upcoming.filter((s) => !isExcluded(s.cinema));
    const last = lastShownDay();
    const days = [...new Set(reachable.filter((s) => !s.start && s.date <= last).map((s) => s.date))].sort();
    const jumps = [
      ...days.map((d) => `<button type="button" class="day" data-jump="${d}">${dayLabel(d, state.today)}<small>${shortDate(d)}</small></button>`),
      ...(reachable.some(isLater) ? [`<button type="button" class="day day-later" data-jump="${LATER}">Demnächst</button>`] : []),
    ];
    if (jumps.length) {
      return `<div class="empty"><p>„${escapeHtml(query)}“ läuft hier:</p><p class="jumps">${jumps.join('')}</p>${reset}</div>`;
    }
    if (upcoming.length) {
      return `<div class="empty"><p>„${escapeHtml(query)}“ läuft nur in Kinos, die gerade ausgeblendet sind.</p>${reset}</div>`;
    }
    return `<div class="empty"><p>„${escapeHtml(query)}“ läuft gerade nirgends in ${CITY_NAME}.</p>${notifyBox(query)}</div>`;
  }
  const none = state.day === LATER ? 'Noch keine späteren Termine bekannt.' : 'Für diesen Tag sind noch keine Vorstellungen bekannt.';
  return `<div class="empty">
    <p>${filtered ? `Keine passenden Vorstellungen ${state.day === LATER ? 'in den nächsten Wochen' : 'an diesem Tag'}.` : none}</p>
    ${reset}
  </div>`;
}

function renderProgram() {
  if (!state.data) return;
  const now = berlinNow();
  const shows = visibleShows();
  const main = $('#program');
  if (!shows.length) {
    main.innerHTML = renderEmpty();
    return;
  }
  const note =
    state.day === LATER
      ? `<p class="later-note">Schon im Vorverkauf: Filme, Vorpremieren und Sondervorstellungen, die erst nach dem ${weekday(lastShownDay())} ${shortDate(lastShownDay())} laufen.${shows.some((s) => s.start) ? ' Bei „Zeiten folgen“ hat das Kino nur den Start angekündigt.' : ''}</p>`
      : '';
  main.innerHTML = note + (state.view === 'film' ? renderByFilm(shows, now) : renderByCinema(shows, now));
}

function renderTimeFilter() {
  const option = (value, label, selected) => `<option value="${value}"${value === selected ? ' selected' : ''}>${label}</option>`;
  $('#time-from').innerHTML = [
    option('', 'beliebig', state.from),
    option('now', 'jetzt', state.from),
    ...TIME_OPTIONS.map((t) => option(t, t, state.from)),
  ].join('');
  $('#time-until').innerHTML = [option('', 'beliebig', state.until), ...TIME_OPTIONS.map((t) => option(t, t, state.until))].join('');
  $('.timefilter').classList.toggle('active', Boolean(state.from || state.until));
}

function renderViewToggle() {
  document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === state.view)));
}

function renderMeta() {
  const { data } = state;
  const generated = new Date(data.generatedAt);
  const text = generated.toLocaleString('de-DE', {
    timeZone: TZ,
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const ageHours = (Date.now() - generated.getTime()) / 36e5;
  const meta = $('#meta');
  meta.textContent = `Stand: ${text} Uhr · ${data.cinemas.length} Kinos`;
  if (ageHours > 36) {
    meta.textContent += ' · Achtung: Die Daten sind älter als einen Tag.';
    meta.classList.add('stale');
  }

  $('#sources').innerHTML = data.cinemas
    .map((c) => {
      const label = STATUS_LABEL[c.status] || c.status;
      return `<li><span class="status ${escapeHtml(c.status)}" title="${escapeHtml(label)}"></span>${escapeHtml(c.name)} – ${escapeHtml(c.source)}${
        c.status === 'ok' ? '' : ` (${escapeHtml(label)})`
      }</li>`;
    })
    .join('');
}

function render() {
  if (!state.data) return;
  renderDays(state.today);
  renderViewToggle();
  renderTimeFilter();
  renderFilterPanel();
  renderProgram();
}

// ---------- Ereignisse ----------

function bindEvents() {
  // Merkliste
  $('#bm-toggle').addEventListener('click', openBookmarks);
  const dialog = $('#merkliste');
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog || e.target.closest('[data-close]')) {
      dialog.close();
      return;
    }
    const star = e.target.closest('[data-star]');
    if (star) {
      toggleBookmark(star.dataset.star);
      renderBookmarks();
      return;
    }
    const cal = e.target.closest('[data-cal]');
    if (cal) {
      const b = bookmarks.get(cal.dataset.cal);
      if (b) addToCalendar([b]);
      return;
    }
    if (e.target.closest('[data-cal-all]')) {
      addToCalendar(sortedBookmarks());
      return;
    }
    if (e.target.closest('[data-bm-clear]') && confirm('Alle gemerkten Vorstellungen entfernen?')) {
      const ids = [...bookmarks.keys()];
      bookmarks.clear();
      saveBookmarks();
      ids.forEach((id) => document.querySelectorAll(`[data-star="${CSS.escape(id)}"]`).forEach((btn) => setStar(btn, false)));
      renderBookmarkToggle();
      renderBookmarks();
    }
  });

  for (const [id, key] of [
    ['#time-from', 'from'],
    ['#time-until', 'until'],
  ]) {
    $(id).addEventListener('change', (e) => {
      state[key] = e.target.value;
      saveSettings();
      render();
    });
  }

  $('#days').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-day]');
    if (!btn) return;
    state.day = btn.dataset.day;
    render();
  });

  document.querySelectorAll('[data-view]').forEach((btn) =>
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      saveSettings();
      render();
    }),
  );

  let searchTimer;
  $('#search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.query = e.target.value;
      renderProgram();
    }, 120);
  });

  $('#program').addEventListener('submit', (e) => {
    const form = e.target.closest('form[data-notify]');
    if (!form) return;
    e.preventDefault();
    submitNotify(form);
  });

  $('#filter-toggle').addEventListener('click', () => {
    const panel = $('#filter-panel');
    panel.hidden = !panel.hidden;
    $('#filter-toggle').setAttribute('aria-expanded', String(!panel.hidden));
  });

  $('#filter-list').addEventListener('change', (e) => {
    const id = e.target.dataset.cinema;
    if (!id) return;
    if (e.target.checked) state.hidden.delete(id);
    else state.hidden.add(id);
    saveSettings();
    renderFilterPanel();
    renderProgram();
  });

  // Umkreis: neu berechnen, sobald die PLZ vollständig (oder leer) ist bzw. der Radius sich ändert
  const applyRadius = async () => {
    await updateRadius();
    saveSettings();
    renderFilterPanel();
    renderProgram();
  };
  $('#radius-plz').addEventListener('input', (e) => {
    const plz = e.target.value.replace(/\D/g, '').slice(0, 5);
    if (e.target.value !== plz) e.target.value = plz;
    if (plz.length !== 5 && plz.length !== 0) return;
    state.plz = plz;
    applyRadius();
  });
  $('#radius-km').addEventListener('change', (e) => {
    state.radius = Number(e.target.value) || 0;
    applyRadius();
  });

  document.querySelector('.filter-actions').addEventListener('click', (e) => {
    const mode = e.target.dataset.select;
    if (!mode) return;
    state.hidden = mode === 'all' ? new Set() : new Set(state.data.cinemas.map((c) => c.id));
    saveSettings();
    renderFilterPanel();
    renderProgram();
  });

  $('#program').addEventListener('click', (e) => {
    const star = e.target.closest('[data-star]');
    if (star) {
      toggleBookmark(star.dataset.star);
      return;
    }
    const jump = e.target.closest('[data-jump]');
    if (jump) {
      state.day = jump.dataset.jump;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const expand = e.target.closest('[data-expand]');
    if (expand) {
      state.expanded.add(expand.dataset.expand);
      renderProgram();
      return;
    }
    const filmBtn = e.target.closest('[data-film]');
    if (filmBtn) {
      // "Wo läuft der Film noch?" – zur Filmansicht mit diesem Titel wechseln
      state.view = 'film';
      state.query = state.data.films[filmBtn.dataset.film].title;
      $('#search').value = state.query;
      saveSettings();
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    if (e.target.closest('[data-reset]')) {
      state.query = '';
      state.hidden = new Set();
      state.from = '';
      state.until = '';
      state.radius = 0;
      state.outside = new Set();
      $('#search').value = '';
      saveSettings();
      render();
    }
  });
}

// ---------- Start ----------

async function init() {
  loadSettings();
  loadBookmarks();
  renderBookmarkToggle();
  state.today = berlinNow().date;
  state.day = state.today;
  // Link aus der Benachrichtigungs-Mail: ?q=Filmtitel
  const q = new URLSearchParams(window.location.search).get('q');
  if (q) {
    state.query = q.slice(0, 100);
    $('#search').value = state.query;
  }
  bindEvents();
  try {
    const res = await fetch('data/program.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    // Reihenfolge der Kinos für die Ansicht nach Kino, die Kinoauswahl und die Kinos je Film
    sortCinemas();
  } catch (err) {
    $('#meta').textContent = 'Das Programm konnte nicht geladen werden. Bitte später erneut versuchen.';
    console.error(err);
    return;
  }
  // Ausgeblendete Kinos, die es nicht mehr gibt, vergessen
  const ids = new Set(state.data.cinemas.map((c) => c.id));
  state.hidden = new Set([...state.hidden].filter((id) => ids.has(id)));
  if (state.plz) await updateRadius();
  renderMeta();
  render();
}

// ---------- Watchlist (geheim: Strg/⌘+Ö, siehe watchlist.js) ----------

/** Wie filmKey im Scraper (scraper/src/lib/normalize.js) und in api/_lib/watchlist.js. */
function filmKey(title) {
  return String(title)
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\(\s*(19|20)\d{2}\s*\)\s*$/, '')
    .replace(/^\s*(der|die|das|the)\s+/, '')
    .replace(/&|\s\+\s/g, 'und')
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * Filme mit kommenden Vorstellungen, die auf der Watchlist ([{ n: Name, y: Jahr }]) stehen – gleiche Regel
 * wie api/_lib/watchlist.js: deutscher Titel, IMDb-Titel (aka) oder Originaltitel, Jahr ±1; ohne Jahr nur
 * bei langen Titeln.
 */
function watchlistMatches(entries) {
  const wanted = new Map();
  for (const { n, y } of entries) {
    const k = filmKey(n);
    if (k.length >= 2) wanted.set(k, [...(wanted.get(k) ?? []), y ?? null]);
  }
  const now = berlinNow();
  const upcoming = groupBy(
    state.data.shows.filter((s) => s.date > now.date || (s.date === now.date && s.time > now.time)),
    (s) => s.film,
  );
  const fits = (wantedYear, year, key) => (wantedYear && year ? Math.abs(wantedYear - year) <= 1 : key.length >= 10);
  const result = [];
  for (const [film, shows] of upcoming) {
    const f = state.data.films[film] ?? {};
    const year = f.released ?? f.year ?? null;
    const keys = new Set([film, filmKey(f.title ?? ''), ...(f.aka ?? []).map(filmKey), ...(f.original ? [filmKey(f.original)] : [])]);
    if ([...keys].some((k) => (wanted.get(k) ?? []).some((y) => fits(y, year, k)))) {
      result.push({ film, title: f.title ?? film, aka: f.aka ?? [], shows });
    }
  }
  const first = (m) => `${m.shows[0].date} ${m.shows[0].time}`;
  return result.sort((a, b) => first(a).localeCompare(first(b)));
}

/** Zum Film springen: Filmansicht, Suche nach dem Titel, erster Tag mit Vorstellung (oder „Demnächst“). */
function showFilm(title, firstDate) {
  state.view = 'film';
  state.query = title;
  $('#search').value = title;
  state.day = firstDate && firstDate <= lastShownDay() ? (firstDate < state.today ? state.today : firstDate) : LATER;
  saveSettings();
  render();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Für das Glücksrad (wheel.js): alle Filme des ausgewählten Tages (Kino-Auswahl gilt, die Suche nicht)
window.kinoprogramm = {
  dayFilms() {
    if (!state.data) return null;
    const { data, day, today } = state;
    const now = berlinNow();
    const titles = new Set(
      data.shows.filter((s) => inSelectedDay(s) && !isExcluded(s.cinema) && matchesTime(s, now)).map((s) => data.films[s.film].title),
    );
    const label =
      day === LATER ? 'demnächst' : day === today ? 'heute' : day === addDays(today, 1) ? 'morgen' : `${weekday(day)}, ${shortDate(day)}`;
    const shownCinemas = data.cinemas.filter((c) => !isExcluded(c.id)).length;
    const notes = [timeFilterLabel(), shownCinemas < data.cinemas.length ? `${shownCinemas} von ${data.cinemas.length} Kinos` : ''];
    return {
      label,
      titles: [...titles].sort((a, b) => a.localeCompare(b, 'de', { sensitivity: 'base' })),
      note: notes.filter(Boolean).join(', '),
    };
  },
  // Für den Watchlist-Dialog (watchlist.js)
  watchlist: {
    ready: () => Boolean(state.data),
    matches: (entries) => (state.data ? watchlistMatches(entries) : []),
    cinemaName: (id) => state.data?.cinemas.find((c) => c.id === id)?.name ?? id,
    day: (iso) => `${weekday(iso)} ${shortDate(iso)}`,
    show: showFilm,
    city: CITY,
    cityName: CITY_NAME,
    api: ALERT_API,
    emailKey: EMAIL_KEY,
  },
};

init();

// Offline-Fähigkeit und "Zum Home-Bildschirm" (siehe sw.js)
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
