// Letterboxd-Watchlist mit dem Programm abgleichen.
// Letterboxd nennt die Filme meist englisch ("Love Actually"), die Kinos deutsch ("Tatsächlich… Liebe").
// Deshalb zählen neben dem angezeigten Titel auch die IMDb-Titel des Films (program.json: films[].aka,
// Originaltitel) – und das Jahr, damit Neuverfilmungen nicht verwechselt werden ("The Killer" 2023 ≠ 1989).
// Die gleiche Regel steckt in public/app.js (Vorschau im Watchlist-Dialog).

/** Wie scraper/src/lib/normalize.js – ein Test prüft, dass beide gleich rechnen. */
export function filmKey(title) {
  return String(title)
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\(\s*(19|20)\d{2}\s*\)\s*$/, '')
    .replace(/^\s*(der|die|das|the)\s+/, '')
    .replace(/&|\s\+\s/g, 'und')
    .replace(/[^a-z0-9]+/g, '');
}

export const MAX_WATCHLIST = 3000;

/** Einträge aus dem Browser prüfen: [{ n: Name, y: Jahr }], ohne Doppelte. Ungültig → null. */
export function cleanWatchlist(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WATCHLIST) return null;
  const seen = new Set();
  const list = [];
  for (const e of raw) {
    const n = String(e?.n ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    const y = Number.isInteger(e?.y) && e.y >= 1880 && e.y <= 2100 ? e.y : null;
    if (!n || filmKey(n).length < 2 || seen.has(`${filmKey(n)}|${y}`)) continue;
    seen.add(`${filmKey(n)}|${y}`);
    list.push(y ? { n, y } : { n });
  }
  return list.length ? list : null;
}

/** Passt das Jahr? Fehlt eines, nur bei unverwechselbar langen Titeln ("Home", "Us" sind zu kurz). */
const yearFits = (wanted, film, key) => (wanted && film ? Math.abs(wanted - film) <= 1 : key.length >= 10);

/**
 * Filme aus dem Programm, die auf der Watchlist stehen und noch kommende Vorstellungen haben.
 * → [{ film, title, aka, shows }] nach dem ersten Termin sortiert
 */
export function watchlistMatches(program, entries, today, nowTime = '00:00') {
  const wanted = new Map(); // Titel-Schlüssel → [Jahr …]
  for (const { n, y } of entries ?? []) {
    const k = filmKey(n);
    if (k.length >= 2) wanted.set(k, [...(wanted.get(k) ?? []), y ?? null]);
  }
  const upcoming = new Map();
  for (const s of program?.shows ?? []) {
    if (s.date < today || (s.date === today && s.time <= nowTime)) continue;
    if (!upcoming.has(s.film)) upcoming.set(s.film, []);
    upcoming.get(s.film).push(s);
  }
  const result = [];
  for (const [film, shows] of upcoming) {
    const f = program.films?.[film] ?? {};
    const year = f.released ?? f.year ?? null;
    const keys = new Set([film, filmKey(f.title ?? ''), ...(f.aka ?? []).map(filmKey), ...(f.original ? [filmKey(f.original)] : [])]);
    if ([...keys].some((k) => (wanted.get(k) ?? []).some((y) => yearFits(y, year, k)))) {
      result.push({ film, title: f.title ?? film, aka: f.aka ?? [], shows });
    }
  }
  const first = (m) => `${m.shows[0].date} ${m.shows[0].time}`;
  return result.sort((a, b) => first(a).localeCompare(first(b)));
}
