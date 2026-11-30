// Mail-Benachrichtigungen: "Sag mir Bescheid, sobald dieser Film läuft".
// Läuft als Vercel-Funktion im Projekt kinoprogramm-leipzig und bedient beide Städte.
//
//   Anmeldungen  Supabase (Projekt "tauchlog", Bereich kinoprogramm) – nur über die Funktionen
//                kino_alert_* erreichbar, die das Geheimnis ALERT_SECRET verlangen
//   Mailversand  Gmail mit App-Passwort (GMAIL_USER, GMAIL_APP_PASSWORD)
//
// Ablauf: Anmelden → Bestätigungsmail (Double-Opt-in) → stündlich prüft notify, ob der Titel im
// Programm aufgetaucht ist → eine Mail mit den Terminen → die Anmeldung ruht 30 Tage und wird dann
// gelöscht – außer jemand wählt in der Mail "bei weiteren Terminen wieder benachrichtigen": Dann gibt
// es die nächste Mail, sobald neue (noch nicht gemeldete) Termine dazukommen.
//
// Geheime Watchlist (Strg/Cmd+Ö auf der Seite): eine Anmeldung mit der ganzen Letterboxd-Watchlist
// (Spalte titles). Sie bleibt unbegrenzt aktiv (bis zum Abbestellen) und meldet jeden Film der Liste,
// sobald er ins Programm kommt.

import { cleanWatchlist, watchlistMatches } from './watchlist.js';

export const SITES = {
  leipzig: { name: 'Leipzig', url: 'https://kinoprogramm-leipzig.vercel.app' },
  hamburg: { name: 'Hamburg', url: 'https://kinoprogramm-hamburg.vercel.app' },
};
export const API_URL = `${SITES.leipzig.url}/api/alerts`;
const TZ = 'Europe/Berlin';
const MAX_SHOWS_IN_MAIL = 12;
const MAX_MAILS_PER_RUN = 50;

const env = (name) => process.env[name] ?? '';

// ---------- Text ----------

/** Wie die Suche der Seite: Kleinbuchstaben, ohne Akzente, ß → ss. */
export const fold = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '');

export const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Suchbegriff bereinigen: keine Steuerzeichen, einfache Leerzeichen, 3 bis 100 Zeichen. */
export function cleanQuery(raw) {
  const q = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return q.length >= 3 && q.length <= 100 && fold(q).replace(/[^a-z0-9]/g, '').length >= 2 ? q : null;
}

export function cleanEmail(raw) {
  const email = String(raw ?? '').trim();
  return email.length <= 254 && /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[a-z]{2,}$/i.test(email) ? email : null;
}

function berlinNow(now = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

const WATCHLIST_QUERY = 'Letterboxd-Watchlist';
const MAX_FILMS_IN_MAIL = 15;
const MAX_SHOWS_PER_FILM = 4;

const WEEKDAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
const dayText = (iso) => `${WEEKDAYS[new Date(`${iso}T12:00:00Z`).getUTCDay()]} ${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;

/** Eine Vorstellung eindeutig benennen – um schon gemeldete Termine wiederzuerkennen. */
export const showKey = (s) => `${s.cinema}|${s.date}|${s.time}|${s.film}`;

/** Kommende Vorstellungen, auf die der Suchbegriff passt – dieselbe Regel wie die Suche der Seite. */
export function matchingShows(program, query, now = new Date()) {
  const tokens = fold(query).split(/\s+/).filter(Boolean);
  const { date, time } = berlinNow(now);
  if (!tokens.length || !Array.isArray(program?.shows)) return [];
  return program.shows.filter((s) => {
    if (s.date < date || (s.date === date && s.time <= time)) return false;
    const film = program.films?.[s.film];
    const haystack = fold(`${film?.title ?? ''} ${s.version ?? ''} ${(s.extras || []).join(' ')} ${s.label ?? ''}`);
    return tokens.every((t) => haystack.includes(t));
  });
}

// ---------- Mails ----------

export function confirmationMail({ email, query, city, token }) {
  const site = SITES[city];
  const confirm = `${API_URL}/confirm?token=${token}`;
  const cancel = `${API_URL}/unsubscribe?token=${token}`;
  const text = [
    'Hallo,',
    '',
    `du möchtest eine Mail bekommen, sobald „${query}“ in ${site.name} im Kino läuft. Bitte bestätige das hier:`,
    confirm,
    '',
    'Warst du das nicht? Dann ignoriere diese Mail einfach – ohne Bestätigung passiert nichts, und die Adresse wird nach 7 Tagen gelöscht.',
    `Später abbestellen: ${cancel}`,
    '',
    `Kinoprogramm ${site.name} – ${site.url}`,
  ].join('\n');
  const html = `<p>Hallo,</p>
<p>du möchtest eine Mail bekommen, sobald <strong>„${escapeHtml(query)}“</strong> in ${site.name} im Kino läuft.</p>
<p><a href="${confirm}" style="display:inline-block;padding:10px 16px;background:#b3261e;color:#fff;border-radius:6px;text-decoration:none">Benachrichtigung bestätigen</a></p>
<p style="color:#666">Warst du das nicht? Dann ignoriere diese Mail einfach – ohne Bestätigung passiert nichts, und die Adresse wird nach 7 Tagen gelöscht. <a href="${cancel}" style="color:#666">Abbestellen</a></p>
<p style="color:#666">Kinoprogramm ${site.name} – <a href="${site.url}" style="color:#666">${site.url.replace('https://', '')}</a></p>`;
  return { to: email, subject: `Bitte bestätigen: Benachrichtigung für „${query}“`, text, html, city };
}

/** Mail mit den (neuen) Terminen. Wer schon einmal benachrichtigt wurde (known), bekommt "Neue Termine". */
export function notificationMail({ email, query, city, token, known = [] }, shows, program) {
  const site = SITES[city];
  const repeat = known.length > 0;
  const again = `${API_URL}/again?token=${token}`;
  const cancel = `${API_URL}/unsubscribe?token=${token}`;
  const cinemas = new Map((program.cinemas ?? []).map((c) => [c.id, c.name]));
  const listed = shows.slice(0, MAX_SHOWS_IN_MAIL).map((s) => {
    const film = program.films?.[s.film]?.title ?? s.film;
    const tags = [s.version, ...(s.extras || [])].filter(Boolean);
    return {
      when: `${dayText(s.date)} ${s.time}`,
      what: `${film}${tags.length ? ` (${tags.join(', ')})` : ''}`,
      where: cinemas.get(s.cinema) ?? s.cinema,
      url: /^https?:\/\//.test(s.url ?? '') ? s.url : null,
    };
  });
  const more = shows.length - listed.length;
  const link = `${site.url}/?q=${encodeURIComponent(query)}`;
  const text = [
    repeat ? `Neue Termine für „${query}“ in ${site.name}:` : `Gute Nachricht: Für „${query}“ gibt es Termine in ${site.name}:`,
    '',
    ...listed.map((l) => `${l.when}  ${l.what} – ${l.where}`),
    ...(more > 0 ? [`… und ${more} weitere`] : []),
    '',
    `Alle Termine: ${link}`,
    '',
    `Bei weiteren Terminen wieder benachrichtigen: ${again}`,
    `Sonst kommt keine weitere Mail, und deine Adresse wird in 30 Tagen gelöscht. Sofort löschen: ${cancel}`,
  ].join('\n');
  const rows = listed
    .map(
      (l) =>
        `<tr><td style="padding:3px 12px 3px 0;white-space:nowrap">${l.url ? `<a href="${escapeHtml(l.url)}">${escapeHtml(l.when)}</a>` : escapeHtml(l.when)}</td><td style="padding:3px 12px 3px 0">${escapeHtml(l.what)}</td><td style="padding:3px 0;color:#666">${escapeHtml(l.where)}</td></tr>`,
    )
    .join('');
  const intro = repeat ? 'Neue Termine für' : 'Gute Nachricht: Für';
  const html = `<p>${intro} <strong>„${escapeHtml(query)}“</strong> ${repeat ? 'in' : 'gibt es Termine in'} ${site.name}:</p>
<table style="border-collapse:collapse">${rows}</table>
${more > 0 ? `<p>… und ${more} weitere</p>` : ''}
<p><a href="${escapeHtml(link)}">Alle Termine im Kinoprogramm ${site.name}</a></p>
<p><a href="${again}" style="display:inline-block;padding:10px 16px;background:#b3261e;color:#fff;border-radius:6px;text-decoration:none">Bei weiteren Terminen wieder benachrichtigen</a></p>
<p style="color:#666">Sonst kommt keine weitere Mail, und deine Adresse wird in 30 Tagen gelöscht. <a href="${cancel}" style="color:#666">Sofort löschen</a></p>`;
  const subject = repeat ? `Neue Termine: „${query}“ in ${site.name}` : `„${query}“ läuft jetzt in ${site.name}`;
  return { to: email, subject, text, html, city };
}

export function watchlistConfirmationMail({ email, city, token, count, update }) {
  const site = SITES[city];
  const confirm = `${API_URL}/confirm?token=${token}`;
  const cancel = `${API_URL}/unsubscribe?token=${token}`;
  const what = update
    ? `deine Watchlist-Benachrichtigung für ${site.name} soll aktualisiert werden – jetzt mit ${count} Filmen.`
    : `du möchtest eine Mail bekommen, sobald einer der ${count} Filme deiner Letterboxd-Watchlist in ${site.name} im Kino läuft.`;
  const text = [
    'Hallo,',
    '',
    `${what} Bitte bestätige das hier:`,
    confirm,
    '',
    'Warst du das nicht? Dann ignoriere diese Mail einfach – ohne Bestätigung ändert sich nichts.',
    `Abbestellen: ${cancel}`,
    '',
    `Kinoprogramm ${site.name} – ${site.url}`,
  ].join('\n');
  const html = `<p>Hallo,</p>
<p>${escapeHtml(what)}</p>
<p><a href="${confirm}" style="display:inline-block;padding:10px 16px;background:#b3261e;color:#fff;border-radius:6px;text-decoration:none">Watchlist bestätigen</a></p>
<p style="color:#666">Warst du das nicht? Dann ignoriere diese Mail einfach – ohne Bestätigung ändert sich nichts. <a href="${cancel}" style="color:#666">Abbestellen</a></p>
<p style="color:#666">Kinoprogramm ${site.name} – <a href="${site.url}" style="color:#666">${site.url.replace('https://', '')}</a></p>`;
  return { to: email, subject: `Bitte bestätigen: Watchlist-Benachrichtigung (${count} Filme)`, text, html, city };
}

/** Mail mit den Filmen der Watchlist, die neu im Programm sind – je Film die nächsten Termine. */
export function watchlistMail({ email, city, token }, matches, program) {
  const site = SITES[city];
  const cancel = `${API_URL}/unsubscribe?token=${token}`;
  const cinemas = new Map((program.cinemas ?? []).map((c) => [c.id, c.name]));
  const films = matches.slice(0, MAX_FILMS_IN_MAIL).map((m) => ({
    heading: `${m.title}${m.aka[0] ? ` (${m.aka[0]})` : ''}`,
    link: `${site.url}/?q=${encodeURIComponent(m.title)}`,
    more: m.shows.length - MAX_SHOWS_PER_FILM,
    shows: m.shows.slice(0, MAX_SHOWS_PER_FILM).map((s) => {
      const tags = [s.version, ...(s.extras || [])].filter(Boolean);
      return {
        text: `${dayText(s.date)} ${s.time} – ${cinemas.get(s.cinema) ?? s.cinema}${tags.length ? ` (${tags.join(', ')})` : ''}`,
        url: /^https?:\/\//.test(s.url ?? '') ? s.url : null,
      };
    }),
  }));
  const rest = matches.length - films.length;
  const intro = matches.length === 1 ? `Ein Film aus deiner Watchlist läuft in ${site.name}:` : `${matches.length} Filme aus deiner Watchlist laufen in ${site.name}:`;
  const outro = `Kommt ein weiterer Film deiner Watchlist ins Programm, bekommst du wieder eine Mail – so lange, bis du abbestellst. Neue Watchlist hochladen: Strg+Ö (Mac: ⌘+Ö) auf ${site.url.replace('https://', '')}`;
  const text = [
    intro,
    '',
    ...films.flatMap((f) => [f.heading, ...f.shows.map((s) => `  ${s.text}`), ...(f.more > 0 ? [`  … und ${f.more} weitere: ${f.link}`] : []), '']),
    ...(rest > 0 ? [`… und ${rest} weitere Filme: ${site.url}`, ''] : []),
    outro,
    `Abbestellen: ${cancel}`,
  ].join('\n');
  const html = `<p>${escapeHtml(intro)}</p>
${films
  .map(
    (f) => `<p style="margin:14px 0 4px"><strong><a href="${escapeHtml(f.link)}" style="color:inherit">${escapeHtml(f.heading)}</a></strong></p>
<ul style="margin:0;padding-left:18px">${f.shows.map((s) => `<li>${s.url ? `<a href="${escapeHtml(s.url)}">${escapeHtml(s.text)}</a>` : escapeHtml(s.text)}</li>`).join('')}${f.more > 0 ? `<li><a href="${escapeHtml(f.link)}">… und ${f.more} weitere</a></li>` : ''}</ul>`,
  )
  .join('\n')}
${rest > 0 ? `<p><a href="${site.url}">… und ${rest} weitere Filme</a></p>` : ''}
<p style="color:#666">${escapeHtml(outro)} · <a href="${cancel}" style="color:#666">Abbestellen</a></p>`;
  const subject = matches.length === 1 ? `Aus deiner Watchlist: „${matches[0].title}“ läuft in ${site.name}` : `Aus deiner Watchlist: ${matches.length} Filme laufen in ${site.name}`;
  return { to: email, subject, text, html, city };
}

// ---------- Anbindung (in Tests ersetzbar) ----------

async function rpc(name, args = {}) {
  const res = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: env('SUPABASE_KEY'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_secret: env('ALERT_SECRET'), ...args }),
  });
  if (!res.ok) throw new Error(`Datenbank ${name}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

let transport;
async function sendMail({ to, subject, text, html, city }) {
  if (!transport) {
    const { default: nodemailer } = await import('nodemailer');
    transport = nodemailer.createTransport({ service: 'gmail', auth: { user: env('GMAIL_USER'), pass: env('GMAIL_APP_PASSWORD') } });
  }
  await transport.sendMail({ from: { name: `Kinoprogramm ${SITES[city].name}`, address: env('GMAIL_USER') }, to, subject, text, html });
}

async function fetchProgram(city) {
  const res = await fetch(`${SITES[city].url}/data/program.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Programm ${city}: HTTP ${res.status}`);
  return res.json();
}

const configured = () =>
  Boolean(env('SUPABASE_URL') && env('SUPABASE_KEY') && env('ALERT_SECRET') && env('GMAIL_USER') && env('GMAIL_APP_PASSWORD'));

// ---------- HTTP ----------

const ORIGINS = new Set(Object.values(SITES).map((s) => s.url));

function cors(req, res) {
  const origin = req.headers?.origin;
  res.setHeader('Vary', 'Origin');
  if (ORIGINS.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/** Kleine Seite für Bestätigen/Abbestellen (aus dem Link in der Mail). */
function page(res, status, { title, body, city = 'leipzig' }) {
  const site = SITES[city] ?? SITES.leipzig;
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.end(`<!doctype html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} – Kinoprogramm ${site.name}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:12vh auto;padding:0 16px;color:#1d1b1a;background:#faf8f6}
h1{font-size:1.3rem}button{font:inherit;padding:10px 18px;border:0;border-radius:6px;background:#b3261e;color:#fff;cursor:pointer}
a{color:#b3261e}@media (prefers-color-scheme:dark){body{background:#151312;color:#eee}a{color:#f2b8b5}}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}<p><a href="${site.url}">Zum Kinoprogramm ${site.name}</a></p></body></html>`);
}

/** Bestätigen und Abbestellen erst per Knopf (POST): Virenscanner in Postfächern öffnen Links von selbst. */
const actionForm = (token, label) =>
  `<form method="post"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">${escapeHtml(label)}</button></form>`;

const tokenOf = (req) => {
  const t = String(req.body?.token ?? req.query?.token ?? '');
  return /^[0-9a-f]{48}$/.test(t) ? t : null;
};

export function createAlertApi({ db = rpc, mail = sendMail, program = fetchProgram, isConfigured = configured, now = () => new Date() } = {}) {
  /** Ganze Watchlist anmelden (oder eine bestätigte ersetzen – gilt erst nach erneuter Bestätigung). */
  async function subscribeWatchlist(res, { email, city, watchlist }) {
    const titles = cleanWatchlist(watchlist);
    if (!titles || !city) return sendJson(res, 400, { error: 'Die Watchlist ist leer oder zu groß.' });
    if (!isConfigured()) return sendJson(res, 503, { error: 'Benachrichtigungen sind noch nicht eingerichtet.' });
    try {
      const r = await db('kino_alert_subscribe_watchlist', { p_email: email, p_city: city, p_titles: titles });
      if (r.status === 'limit') return sendJson(res, 429, { status: 'limit' });
      if (r.status === 'pending') {
        await mail(watchlistConfirmationMail({ email, city, token: r.token, count: titles.length, update: r.update }));
      }
      return sendJson(res, 200, { status: r.status, count: titles.length });
    } catch (err) {
      console.error(err);
      return sendJson(res, 500, { error: 'Das hat leider nicht geklappt. Bitte später noch einmal versuchen.' });
    }
  }

  return {
    /** GET – kann die Seite das Formular anbieten? */
    // Vercel hält die Antwort 5 Minuten im Zwischenspeicher – für beide Seiten dieselbe. Deshalb
    // hier "*" statt der anfragenden Seite: sonst bekäme Hamburg ggf. die für Leipzig gespeicherte
    // Antwort (ohne Freigabe) und zeigte kein Formular. Verrät nichts, also unbedenklich.
    async status(req, res) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'public, max-age=300');
      sendJson(res, 200, { enabled: isConfigured() });
    },

    /** POST { email, query, city } – Anmeldung anlegen und Bestätigungsmail schicken. */
    async subscribe(req, res) {
      cors(req, res);
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
      }
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Nur POST' });
      const body = typeof req.body === 'string' ? safeJson(req.body) : (req.body ?? {});
      if (body.website) return sendJson(res, 200, { status: 'pending' }); // Honigtopf-Feld: Bot
      const email = cleanEmail(body.email);
      const city = SITES[body.city] ? body.city : null;
      if (!email) return sendJson(res, 400, { error: 'Bitte eine gültige E-Mail-Adresse angeben.' });
      if (body.watchlist !== undefined) return subscribeWatchlist(res, { email, city, watchlist: body.watchlist });
      const query = cleanQuery(body.query);
      if (!query || !city || query.toLowerCase() === WATCHLIST_QUERY.toLowerCase()) return sendJson(res, 400, { error: 'Ungültiger Suchbegriff.' });
      if (!isConfigured()) return sendJson(res, 503, { error: 'Benachrichtigungen sind noch nicht eingerichtet.' });
      try {
        const result = await db('kino_alert_subscribe', { p_email: email, p_query: query, p_city: city });
        if (result.status === 'pending') await mail(confirmationMail({ email, query, city, token: result.token }));
        if (result.status === 'limit') return sendJson(res, 429, { status: 'limit' });
        return sendJson(res, 200, { status: result.status });
      } catch (err) {
        console.error(err);
        return sendJson(res, 500, { error: 'Das hat leider nicht geklappt. Bitte später noch einmal versuchen.' });
      }
    },

    /** GET ?token= zeigt den Knopf, POST bestätigt. */
    async confirm(req, res) {
      const token = tokenOf(req);
      if (!token) return page(res, 400, { title: 'Link ungültig', body: '<p>Dieser Link ist unvollständig.</p>' });
      if (req.method !== 'POST') {
        return page(res, 200, { title: 'Benachrichtigung bestätigen', body: `<p>Ein Klick noch:</p>${actionForm(token, 'Ja, Benachrichtigung einschalten')}` });
      }
      try {
        const r = await db('kino_alert_confirm', { p_token: token });
        if (r.status === 'unknown') {
          return page(res, 404, { title: 'Nicht gefunden', body: '<p>Diese Anmeldung gibt es nicht mehr – vielleicht war sie älter als 7 Tage oder ist schon erledigt.</p>' });
        }
        const where = SITES[r.city]?.name ?? '';
        if (r.watchlist) {
          return page(res, 200, {
            city: r.city,
            title: 'Watchlist bestätigt',
            body: `<p>Sobald einer der ${r.watchlist} Filme deiner Watchlist in ${where} läuft, bekommst du eine Mail – Filme, die schon laufen, gleich mit dem nächsten stündlichen Abgleich.</p><p><a href="${API_URL}/unsubscribe?token=${token}">Doch nicht? Abbestellen</a></p>`,
          });
        }
        return page(res, 200, {
          city: r.city,
          title: 'Bestätigt',
          body: `<p>Sobald „${escapeHtml(r.query)}“ in ${where} im Programm auftaucht, bekommst du eine Mail. Darin kannst du wählen, ob du auch bei weiteren Terminen Bescheid bekommen möchtest.</p><p><a href="${API_URL}/unsubscribe?token=${token}">Doch nicht? Abbestellen</a></p>`,
        });
      } catch (err) {
        console.error(err);
        return page(res, 500, { title: 'Fehler', body: '<p>Das hat leider nicht geklappt. Bitte später noch einmal versuchen.</p>' });
      }
    },

    /** Link aus der Benachrichtigung: GET ?token= zeigt den Knopf, POST meldet wieder an (nur neue Termine). */
    async again(req, res) {
      const token = tokenOf(req);
      if (!token) return page(res, 400, { title: 'Link ungültig', body: '<p>Dieser Link ist unvollständig.</p>' });
      if (req.method !== 'POST') {
        return page(res, 200, { title: 'Wieder benachrichtigen', body: `<p>Bei neuen Terminen noch einmal Bescheid bekommen?</p>${actionForm(token, 'Ja, bei weiteren Terminen benachrichtigen')}` });
      }
      try {
        const r = await db('kino_alert_again', { p_token: token });
        if (r.status === 'unknown') {
          return page(res, 404, { title: 'Nicht gefunden', body: '<p>Diese Anmeldung gibt es nicht mehr – nach 30 Tagen wird sie gelöscht. Melde dich einfach über die Suche neu an.</p>' });
        }
        const where = SITES[r.city]?.name ?? '';
        return page(res, 200, {
          city: r.city,
          title: 'Alles klar',
          body: `<p>Sobald ein neuer Termin für „${escapeHtml(r.query)}“ in ${where} dazukommt, bekommst du wieder eine Mail – mit nur den neuen Terminen.</p><p><a href="${API_URL}/unsubscribe?token=${token}">Doch nicht? Abbestellen</a></p>`,
        });
      } catch (err) {
        console.error(err);
        return page(res, 500, { title: 'Fehler', body: '<p>Das hat leider nicht geklappt. Bitte später noch einmal versuchen.</p>' });
      }
    },

    /** GET ?token= zeigt den Knopf, POST löscht die Anmeldung. */
    async unsubscribe(req, res) {
      const token = tokenOf(req);
      if (!token) return page(res, 400, { title: 'Link ungültig', body: '<p>Dieser Link ist unvollständig.</p>' });
      if (req.method !== 'POST') {
        return page(res, 200, { title: 'Benachrichtigung abbestellen', body: actionForm(token, 'Abbestellen und Adresse löschen') });
      }
      try {
        const r = await db('kino_alert_unsubscribe', { p_token: token });
        return page(res, 200, {
          city: r.city,
          title: 'Abbestellt',
          body:
            r.status !== 'deleted'
              ? '<p>Diese Anmeldung gibt es schon nicht mehr.</p>'
              : r.query === WATCHLIST_QUERY
                ? '<p>Der Watchlist-Alarm ist gelöscht – samt deiner Adresse und der Filmliste.</p>'
                : `<p>Die Benachrichtigung für „${escapeHtml(r.query)}“ ist gelöscht – samt deiner Adresse.</p>`,
        });
      } catch (err) {
        console.error(err);
        return page(res, 500, { title: 'Fehler', body: '<p>Das hat leider nicht geklappt. Bitte später noch einmal versuchen.</p>' });
      }
    },

    /** POST (stündlich aus dem GitHub-Workflow) – fällige Benachrichtigungen verschicken. */
    async notify(req, res) {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'Nur POST' });
      if (!isConfigured()) return sendJson(res, 503, { error: 'nicht eingerichtet' });
      try {
        const due = await db('kino_alert_due');
        const programs = new Map();
        let sent = 0;
        let failed = 0;
        for (const alert of due) {
          if (sent >= MAX_MAILS_PER_RUN) break;
          if (!SITES[alert.city]) continue;
          if (!programs.has(alert.city)) programs.set(alert.city, await program(alert.city));
          if (alert.titles) {
            // Watchlist: jeder Film einmal, sobald er im Programm ist – fällt er heraus und kommt wieder, erneut
            const { date, time } = berlinNow(now());
            const matches = watchlistMatches(programs.get(alert.city), alert.titles, date, time);
            const known = new Set(alert.known ?? []);
            const fresh = matches.filter((m) => !known.has(m.film));
            if (!fresh.length) continue;
            try {
              await mail(watchlistMail(alert, fresh, programs.get(alert.city)));
              sent++;
              await db('kino_alert_seen', { p_id: alert.id, p_keys: matches.map((m) => m.film) });
            } catch (err) {
              failed++;
              console.error(`Watchlist ${alert.id}:`, err);
            }
            continue;
          }
          const matches = matchingShows(programs.get(alert.city), alert.query, now());
          // Wer "erneut" gewählt hat, bekommt nur Termine, die in der letzten Mail noch nicht standen
          const known = new Set(alert.known ?? []);
          const fresh = matches.filter((s) => !known.has(showKey(s)));
          if (!fresh.length) continue;
          try {
            await mail(notificationMail(alert, fresh, programs.get(alert.city)));
            sent++;
            await db('kino_alert_notified', { p_id: alert.id, p_shows: matches.map(showKey) });
          } catch (err) {
            failed++;
            console.error(`Benachrichtigung ${alert.id}:`, err);
          }
        }
        return sendJson(res, failed ? 500 : 200, { due: due.length, sent, failed });
      } catch (err) {
        console.error(err);
        return sendJson(res, 500, { error: String(err.message ?? err) });
      }
    },
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export const api = createAlertApi();
