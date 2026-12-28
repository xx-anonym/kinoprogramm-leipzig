// Passage Kinos: Terminliste auf passage-kinos.de/termine (nur die laufende Kinowoche), dazu für
// „Demnächst“ die Filme der Vorschau (passage-kinos.de/vorschau) mit den Terminen von ihrer Filmseite.
// Stehen dort noch keine Termine, nur der Filmstart („Ab 21. Januar 2027“), kommt der als Eintrag
// ohne Uhrzeit mit (start: true) – die Seite zeigt ihn unter „Demnächst“ als „ab Do 21.01.“.
import * as cheerio from 'cheerio';
import { fetchText } from '../lib/http.js';
import { mapLimit } from '../lib/pool.js';

const BASE = 'https://www.passage-kinos.de/';

export function parsePassage(html) {
  const $ = cheerio.load(html);
  const shows = [];
  $('.timetable-border-bottom').each((_, row) => {
    const $row = $(row);
    // <time datetime="05.10.2026 13:30:00">
    const dt = $row.find('time.film-dates-day-time').attr('datetime') ?? '';
    const m = /(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})/.exec(dt);
    if (!m) return;
    const link = $row.find('a.block').first();
    const title = link.text().trim();
    if (!title) return;
    const href = link.attr('href');
    // Saalname steht als Text vor dem Ticket-Icon
    const screen = $row
      .find('.open-ticket')
      .parent()
      .contents()
      .filter((_, n) => n.type === 'text')
      .text()
      .trim();
    const omu = $row.find('[data-tooltip="Original mit Untertiteln"]').length > 0;
    const description = link.siblings('span').first().text().replace(/\s+/g, ' ').trim();
    shows.push({
      date: `${m[3]}-${m[2]}-${m[1]}`,
      time: `${m[4]}:${m[5]}`,
      title,
      version: omu ? 'OmU' : null,
      screen: screen || null,
      url: href ? new URL(href, BASE).href : null,
      description: description || null,
    });
  });
  return shows;
}

/** Filmseite: "… FSK ab 0 Länge 82 Min. …" → 82 */
export function parsePassageDuration(html) {
  const text = cheerio.load(html)('body').text().replace(/\s+/g, ' ');
  const m = /Länge\s*:?\s*(\d{2,3})\s*Min/i.exec(text);
  return m ? Number(m[1]) : null;
}

/** Vorschau: Links zu den Filmseiten der kommenden Filme. */
export function parsePassagePreview(html) {
  const $ = cheerio.load(html);
  const urls = $('a.overview-col-2')
    .map((_, a) => $(a).attr('href'))
    .get()
    .filter(Boolean)
    .map((href) => new URL(href, BASE).href);
  return [...new Set(urls)];
}

const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];

/** Filmseite ohne Termine: Filmstart aus „Ab 21. Januar 2027“ unter dem Titel → '2027-01-21' */
export function parsePassageStart(html) {
  const $ = cheerio.load(html);
  const text = $('.film-header-subline').first().text().replace(/\s+/g, ' ').trim();
  const m = /\bAb (\d{1,2})\.\s*([A-Za-zÄÖÜäöü]+) (\d{4})\b/.exec(text);
  const month = m ? MONTHS.indexOf(m[2].toLowerCase()) + 1 : 0;
  if (!month) return null;
  return `${m[3]}-${String(month).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

/** Titel der Filmseite: "<title>Musk — Passage Kinos Leipzig</title>" → "Musk" */
const pageTitle = ($) => $('title').text().split(' — ')[0].replace(/\s+/g, ' ').trim();

/**
 * Filmseite: alle Termine des Films – je Tag ein <dl class="film-dates-day"> mit
 * <time datetime="13.12.2026 16:00:00">. Sonderveranstaltungen stehen darüber, verknüpft über die Ticket-ID.
 */
export function parsePassageFilm(html, url) {
  const $ = cheerio.load(html);
  const title = pageTitle($);
  if (!title) return [];
  const specials = new Map();
  $('.special-dates-desc a[data-scrollto]').each((_, a) => {
    const id = /(\d+)$/.exec($(a).attr('data-scrollto') ?? '')?.[1];
    const text = $(a).text().replace(/\s+/g, ' ').trim();
    // "Weihnachten in der Passage - Strickkino: TATSÄCHLICH LIEBE (OmU)" → "Weihnachten in der Passage - Strickkino"
    if (id && text) specials.set(id, text.includes(': ') ? text.slice(0, text.indexOf(': ')) : text);
  });
  const shows = [];
  $('dl.film-dates-day time.film-dates-day-time').each((_, t) => {
    const m = /(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})/.exec($(t).attr('datetime') ?? '');
    if (!m) return;
    const screen = ($(t).find('.film-dates-venuehall').attr('title') ?? '').replace(/^Kinosaal:\s*/, '').trim();
    const special = specials.get($(t).find('.open-ticket').attr('data-movieid') ?? '');
    const label = special && special.toLowerCase() !== title.toLowerCase() ? special : null; // "Unsere Retro Sneak" = Titel
    shows.push({
      date: `${m[3]}-${m[2]}-${m[1]}`,
      time: `${m[4]}:${m[5]}`,
      title,
      version: $(t).find('[data-tooltip="Original mit Untertiteln"]').length > 0 ? 'OmU' : null,
      screen: screen || null,
      url,
      ...(label ? { label } : {}),
    });
  });
  return shows;
}

export async function passage(_config, { days = [] } = {}) {
  const [termine, vorschau] = await Promise.all([
    fetchText(`${BASE}termine`),
    fetchText(`${BASE}vorschau`).catch(() => ''), // ohne Vorschau fehlt nur „Demnächst“
  ]);
  const shows = parsePassage(termine);
  // Filmseiten: für die Filmlänge (Filme im angezeigten Zeitraum) und die späteren Termine (Vorschau)
  const current = shows.filter((s) => days.includes(s.date) && s.url).map((s) => s.url);
  const upcoming = parsePassagePreview(vorschau);
  const pages = new Map();
  await mapLimit([...new Set([...current, ...upcoming])], 3, async (url) => {
    try {
      pages.set(url, await fetchText(url, { retries: 1 }));
    } catch {
      /* Filmlänge und spätere Termine sind optional */
    }
  });
  // Die Terminliste ist maßgeblich, so weit sie reicht – von den Filmseiten nur die Tage danach
  const listedUntil = shows.reduce((max, s) => (s.date > max ? s.date : max), '');
  const later = [];
  for (const url of upcoming.filter((u) => pages.has(u))) {
    const html = pages.get(url);
    const dates = parsePassageFilm(html, url);
    later.push(...dates.filter((s) => s.date > listedUntil));
    // Noch keine Termine, aber ein Filmstart? (Steht der Film schon in der Terminliste, zählt die.)
    const start = dates.length === 0 && !shows.some((s) => s.url === url) ? parsePassageStart(html) : null;
    if (start) later.push({ date: start, time: null, start: true, title: pageTitle(cheerio.load(html)), url });
  }
  const durations = new Map([...pages].map(([url, html]) => [url, parsePassageDuration(html)]));
  return [...shows, ...later].map((s) => ({ ...s, duration: durations.get(s.url) ?? null }));
}
