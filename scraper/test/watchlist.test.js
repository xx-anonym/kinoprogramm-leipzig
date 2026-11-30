// Letterboxd-Watchlist (api/_lib/watchlist.js und der Watchlist-Weg in api/_lib/alerts.js) – ohne Netz.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { filmKey as scraperFilmKey } from '../src/lib/normalize.js';
import { cleanWatchlist, filmKey, watchlistMatches } from '../../api/_lib/watchlist.js';
import { createAlertApi } from '../../api/_lib/alerts.js';

const TODAY = '2026-12-01';
const TOKEN = 'c'.repeat(48);

const program = {
  cinemas: [
    { id: 'passage', name: 'Passage Kinos' },
    { id: 'studio', name: 'Studio-Kino' },
  ],
  films: {
    tatsachlichliebe: { title: 'Tatsächlich… Liebe', aka: ['Love Actually'], released: 2003 },
    meinnachbartotoro: { title: 'Mein Nachbar Totoro', aka: ['My Neighbor Totoro', 'Tonari no Totoro'], released: 1988 },
    killer: { title: 'The Killer', released: 1989 },
    home: { title: 'Home' },
    holdovers: { title: 'The Holdovers', year: 2023 },
    gestern: { title: 'Gestern gelaufen', aka: ['Yesterday Movie'], released: 2020 },
  },
  shows: [
    { cinema: 'studio', film: 'gestern', date: '2026-11-30', time: '20:00' },
    { cinema: 'passage', film: 'meinnachbartotoro', date: '2026-12-02', time: '15:00' },
    { cinema: 'passage', film: 'tatsachlichliebe', date: '2026-12-13', time: '16:00', version: 'OmU', url: 'https://www.passage-kinos.de/x' },
    { cinema: 'studio', film: 'killer', date: '2026-12-03', time: '22:00' },
    { cinema: 'studio', film: 'home', date: '2026-12-03', time: '18:00' },
    { cinema: 'studio', film: 'holdovers', date: '2026-12-20', time: '18:30' },
  ],
};

const watchlist = [
  { n: 'Love Actually', y: 2003 },
  { n: 'My Neighbor Totoro', y: 1988 },
  { n: 'The Killer', y: 2023 }, // Fincher – im Kino läuft John Woos von 1989
  { n: 'Home', y: 2009 }, // im Programm ohne Jahr, Titel zu kurz → zu unsicher
  { n: 'The Holdovers', y: 2023 },
  { n: 'Yesterday Movie', y: 2020 }, // nur gestern
];

test('filmKey rechnet wie der Scraper', () => {
  for (const t of ['Tatsächlich… Liebe', 'The Holdovers', 'Die Feuerzangenbowle (1944)', 'Arnie & Barney', 'Minions + Monster', 'Ça ira', 'Straße']) {
    assert.equal(filmKey(t), scraperFilmKey(t), t);
  }
});

test('Watchlist wird bereinigt: ohne Doppelte, Jahr nur wenn plausibel', () => {
  assert.deepEqual(
    cleanWatchlist([{ n: ' Love  Actually ', y: 2003 }, { n: 'Love Actually', y: 2003 }, { n: 'They Follow' }, { n: '', y: 2000 }, { n: 'X', y: 1 }, { n: 'Old', y: 1700 }]),
    [{ n: 'Love Actually', y: 2003 }, { n: 'They Follow' }, { n: 'Old' }],
  );
  assert.equal(cleanWatchlist([]), null);
  assert.equal(cleanWatchlist('quatsch'), null);
  assert.equal(cleanWatchlist(Array.from({ length: 3001 }, (_, i) => ({ n: `Film ${i}` }))), null);
});

test('Abgleich über deutschen Titel, IMDb-Titel und Jahr', () => {
  const found = watchlistMatches(program, watchlist, TODAY, '12:00');
  assert.deepEqual(
    found.map((m) => m.title),
    ['Mein Nachbar Totoro', 'Tatsächlich… Liebe', 'The Holdovers'],
    'nach erstem Termin sortiert; nicht: The Killer (anderes Jahr), Home (zu unsicher), Gestern (vorbei)',
  );
  assert.equal(found[1].shows[0].version, 'OmU');
});

function setup(dbResults = {}) {
  const calls = { db: [], mail: [] };
  const api = createAlertApi({
    db: async (name, args) => {
      calls.db.push([name, args]);
      const r = dbResults[name];
      return typeof r === 'function' ? r(args) : r;
    },
    mail: async (m) => calls.mail.push(m),
    program: async () => program,
    isConfigured: () => true,
    now: () => new Date(`${TODAY}T11:00:00Z`),
  });
  return { api, calls };
}

async function call(handler, req) {
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    end(body = '') {
      this.body = body;
    },
  };
  await handler({ method: 'POST', headers: {}, query: {}, ...req }, res);
  return { ...res, json: () => JSON.parse(res.body || '{}') };
}

test('Watchlist anmelden: Bestätigungsmail mit Anzahl, Aktualisieren nur nach erneuter Bestätigung', async () => {
  const { api, calls } = setup({ kino_alert_subscribe_watchlist: { status: 'pending', token: TOKEN, update: false } });
  const res = await call(api.subscribe, { body: { email: 'kino@example.org', city: 'leipzig', watchlist } });
  assert.deepEqual(res.json(), { status: 'pending', count: 6 });
  assert.equal(calls.db[0][0], 'kino_alert_subscribe_watchlist');
  assert.equal(calls.db[0][1].p_titles.length, 6);
  assert.match(calls.mail[0].subject, /Watchlist-Benachrichtigung \(6 Filme\)/);
  assert.match(calls.mail[0].text, /einer der 6 Filme deiner Letterboxd-Watchlist in Leipzig/);

  const upd = setup({ kino_alert_subscribe_watchlist: { status: 'pending', token: TOKEN, update: true } });
  await call(upd.api.subscribe, { body: { email: 'kino@example.org', city: 'leipzig', watchlist } });
  assert.match(upd.calls.mail[0].text, /soll aktualisiert werden – jetzt mit 6 Filmen/);

  assert.equal((await call(api.subscribe, { body: { email: 'kino@example.org', city: 'leipzig', watchlist: [] } })).statusCode, 400);
  // Der Suchbegriff "Letterboxd-Watchlist" ist für Watchlists reserviert
  assert.equal((await call(api.subscribe, { body: { email: 'kino@example.org', city: 'leipzig', query: 'Letterboxd-Watchlist' } })).statusCode, 400);
});

test('Stündlicher Lauf: Watchlist meldet jeden Film einmal – bis er aus dem Programm fällt', async () => {
  const alert = { id: 'w1', email: 'kino@example.org', query: 'Letterboxd-Watchlist', city: 'leipzig', token: TOKEN, known: [], titles: watchlist };
  const first = setup({ kino_alert_due: [alert], kino_alert_seen: 1 });
  assert.deepEqual((await call(first.api.notify, {})).json(), { due: 1, sent: 1, failed: 0 });
  const m = first.calls.mail[0];
  assert.match(m.subject, /Aus deiner Watchlist: 3 Filme laufen in Leipzig/);
  assert.match(m.text, /Tatsächlich… Liebe \(Love Actually\)\n {2}So 13\.12\. 16:00 – Passage Kinos \(OmU\)/);
  assert.doesNotMatch(m.text, /The Killer/);
  assert.deepEqual(first.calls.db.at(-1), ['kino_alert_seen', { p_id: 'w1', p_keys: ['meinnachbartotoro', 'tatsachlichliebe', 'holdovers'] }]);

  // Nächste Stunde: nichts Neues → keine Mail
  const quiet = setup({ kino_alert_due: [{ ...alert, known: ['meinnachbartotoro', 'tatsachlichliebe', 'holdovers'] }] });
  assert.deepEqual((await call(quiet.api.notify, {})).json(), { due: 1, sent: 0, failed: 0 });

  // Ein Film ist neu dazugekommen → nur der
  const later = setup({ kino_alert_due: [{ ...alert, known: ['meinnachbartotoro', 'holdovers'] }], kino_alert_seen: 1 });
  await call(later.api.notify, {});
  assert.match(later.calls.mail[0].subject, /„Tatsächlich… Liebe“ läuft in Leipzig/);
});

test('Bestätigen und Abbestellen einer Watchlist', async () => {
  const { api } = setup({
    kino_alert_confirm: { status: 'confirmed', query: 'Letterboxd-Watchlist', city: 'hamburg', watchlist: 552 },
    kino_alert_unsubscribe: { status: 'deleted', query: 'Letterboxd-Watchlist', city: 'hamburg' },
  });
  assert.match((await call(api.confirm, { body: { token: TOKEN } })).body, /einer der 552 Filme deiner Watchlist in Hamburg/);
  assert.match((await call(api.unsubscribe, { body: { token: TOKEN } })).body, /Der Watchlist-Alarm ist gelöscht/);
});
