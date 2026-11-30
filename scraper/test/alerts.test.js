// Mail-Benachrichtigungen (api/_lib/alerts.js) – ohne Netz: Datenbank, Mailversand und Programm werden ersetzt.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cleanEmail, cleanQuery, createAlertApi, matchingShows, notificationMail, showKey } from '../../api/_lib/alerts.js';

const NOW = new Date('2026-11-30T18:00:00Z'); // 19:00 Uhr in Leipzig
const TOKEN = 'a'.repeat(48);

const program = {
  cinemas: [{ id: 'cinestar', name: 'CineStar Petersbogen' }],
  films: {
    avatar: { title: 'Avatar: Fire and Ash' },
    alteliebe: { title: 'Alte Liebe' },
  },
  shows: [
    { cinema: 'cinestar', film: 'avatar', date: '2026-11-30', time: '18:30' }, // heute schon vorbei
    { cinema: 'cinestar', film: 'avatar', date: '2026-12-17', time: '20:00', extras: ['3D'], url: 'https://tickets.example/1' },
    { cinema: 'cinestar', film: 'alteliebe', date: '2026-12-01', time: '17:00', version: 'OmU' },
  ],
};

function call(handler, req) {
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
  return Promise.resolve(handler({ method: 'GET', headers: {}, query: {}, ...req }, res)).then(() => ({
    ...res,
    json: () => JSON.parse(res.body || '{}'),
  }));
}

function setup({ dbResults = {}, mailFails = false, configured = true } = {}) {
  const calls = { db: [], mail: [] };
  const api = createAlertApi({
    db: async (name, args) => {
      calls.db.push([name, args]);
      const r = dbResults[name];
      return typeof r === 'function' ? r(args) : r;
    },
    mail: async (m) => {
      if (mailFails) throw new Error('SMTP kaputt');
      calls.mail.push(m);
    },
    program: async () => program,
    isConfigured: () => configured,
    now: () => NOW,
  });
  return { api, calls };
}

test('Eingaben werden geprüft und bereinigt', () => {
  assert.equal(cleanEmail(' kino@example.org '), 'kino@example.org');
  for (const bad of ['', 'kein-at.de', 'a@b', 'a b@c.de', 'x@y.de\nBcc: z@q.de']) assert.equal(cleanEmail(bad), null, bad);
  assert.equal(cleanQuery('  Avatar \n Fire  '), 'Avatar Fire');
  assert.equal(cleanQuery('ab'), null);
  assert.equal(cleanQuery('...'), null);
  assert.equal(cleanQuery('x'.repeat(101)), null);
});

test('Treffer wie bei der Suche der Seite – nur kommende Vorstellungen', () => {
  assert.deepEqual(matchingShows(program, 'avatar', NOW).map((s) => s.date), ['2026-12-17']);
  assert.equal(matchingShows(program, 'AVATAR fire', NOW).length, 1);
  assert.equal(matchingShows(program, 'alte liebe omu', NOW).length, 1, 'Fassung zählt mit');
  assert.equal(matchingShows(program, 'Dune', NOW).length, 0);
});

test('Anmelden: Bestätigungsmail mit Link, Fehlerfälle', async () => {
  const { api, calls } = setup({ dbResults: { kino_alert_subscribe: { status: 'pending', token: TOKEN } } });
  const body = { email: 'kino@example.org', query: 'Dune', city: 'hamburg' };
  const ok = await call(api.subscribe, { method: 'POST', body, headers: { origin: 'https://kinoprogramm-hamburg.vercel.app' } });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.json(), { status: 'pending' });
  assert.equal(ok.headers['access-control-allow-origin'], 'https://kinoprogramm-hamburg.vercel.app');
  assert.deepEqual(calls.db[0], ['kino_alert_subscribe', { p_email: 'kino@example.org', p_query: 'Dune', p_city: 'hamburg' }]);
  assert.equal(calls.mail.length, 1);
  assert.equal(calls.mail[0].to, 'kino@example.org');
  assert.match(calls.mail[0].subject, /„Dune“/);
  assert.match(calls.mail[0].text, new RegExp(`/api/alerts/confirm\\?token=${TOKEN}`));
  assert.match(calls.mail[0].text, /in Hamburg/);

  // fremde Seiten bekommen keine CORS-Freigabe
  const evil = await call(api.subscribe, { method: 'POST', body, headers: { origin: 'https://evil.example' } });
  assert.equal(evil.headers['access-control-allow-origin'], undefined);

  assert.equal((await call(api.subscribe, { method: 'POST', body: { ...body, email: 'quatsch' } })).statusCode, 400);
  assert.equal((await call(api.subscribe, { method: 'POST', body: { ...body, city: 'berlin' } })).statusCode, 400);
  assert.equal((await call(api.subscribe, { method: 'GET' })).statusCode, 405);

  // Honigtopf: tut so, als ob, macht aber nichts
  const before = calls.db.length;
  assert.deepEqual((await call(api.subscribe, { method: 'POST', body: { ...body, website: 'http://spam' } })).json(), { status: 'pending' });
  assert.equal(calls.db.length, before);
});

test('Anmelden: schon unterwegs, schon aktiv, Grenze erreicht, nicht eingerichtet', async () => {
  const body = { email: 'kino@example.org', query: 'Dune', city: 'leipzig' };
  for (const status of ['wait', 'active']) {
    const { api, calls } = setup({ dbResults: { kino_alert_subscribe: { status } } });
    assert.deepEqual((await call(api.subscribe, { method: 'POST', body })).json(), { status });
    assert.equal(calls.mail.length, 0, `${status}: keine neue Mail`);
  }
  const limited = setup({ dbResults: { kino_alert_subscribe: { status: 'limit' } } });
  assert.equal((await call(limited.api.subscribe, { method: 'POST', body })).statusCode, 429);
  const off = setup({ configured: false });
  assert.equal((await call(off.api.subscribe, { method: 'POST', body })).statusCode, 503);
  assert.deepEqual((await call(off.api.status, {})).json(), { enabled: false });
  // Zwischengespeichert für alle Seiten gleich – darf also nicht an der anfragenden Seite hängen
  for (const origin of [undefined, 'https://kinoprogramm-leipzig.vercel.app', 'https://kinoprogramm-hamburg.vercel.app']) {
    assert.equal((await call(off.api.status, { headers: { origin } })).headers['access-control-allow-origin'], '*');
  }
  const broken = setup({ dbResults: { kino_alert_subscribe: { status: 'pending', token: TOKEN } }, mailFails: true });
  assert.equal((await call(broken.api.subscribe, { method: 'POST', body })).statusCode, 500);
});

test('Bestätigen und Abbestellen erst per Knopf (Virenscanner öffnen Links von selbst)', async () => {
  const { api, calls } = setup({
    dbResults: {
      kino_alert_confirm: { status: 'confirmed', query: 'Dune <3', city: 'leipzig' },
      kino_alert_unsubscribe: { status: 'deleted', query: 'Dune', city: 'leipzig' },
    },
  });
  const view = await call(api.confirm, { query: { token: TOKEN } });
  assert.equal(view.statusCode, 200);
  assert.match(view.body, /<form method="post">/);
  assert.equal(calls.db.length, 0, 'GET ändert nichts');

  const done = await call(api.confirm, { method: 'POST', body: { token: TOKEN } });
  assert.match(done.body, /Bestätigt/);
  assert.match(done.body, /„Dune &lt;3“/, 'Suchbegriff wird maskiert');
  assert.deepEqual(calls.db.at(-1), ['kino_alert_confirm', { p_token: TOKEN }]);

  assert.match((await call(api.unsubscribe, { method: 'POST', body: { token: TOKEN } })).body, /gelöscht/);
  assert.equal((await call(api.confirm, { query: { token: 'kaputt' } })).statusCode, 400);
});

test('Stündlicher Lauf: nur passende Anmeldungen bekommen eine Mail, die Termine werden gemerkt', async () => {
  const due = [
    { id: 'id-avatar', email: 'a@example.org', query: 'Avatar', city: 'leipzig', token: TOKEN, known: [] },
    { id: 'id-dune', email: 'b@example.org', query: 'Dune', city: 'leipzig', token: TOKEN, known: [] },
  ];
  const { api, calls } = setup({ dbResults: { kino_alert_due: due, kino_alert_notified: 1 } });
  const res = await call(api.notify, { method: 'POST' });
  assert.deepEqual(res.json(), { due: 2, sent: 1, failed: 0 });
  assert.equal(calls.mail.length, 1);
  assert.equal(calls.mail[0].to, 'a@example.org');
  assert.match(calls.mail[0].subject, /„Avatar“ läuft jetzt in Leipzig/);
  assert.match(calls.mail[0].text, /Do 17\.12\. 20:00 {2}Avatar: Fire and Ash \(3D\) – CineStar Petersbogen/);
  assert.match(calls.mail[0].text, /\?q=Avatar/);
  assert.match(calls.mail[0].text, new RegExp(`Bei weiteren Terminen wieder benachrichtigen: .*/api/alerts/again\\?token=${TOKEN}`));
  assert.deepEqual(calls.db.at(-1), ['kino_alert_notified', { p_id: 'id-avatar', p_shows: ['cinestar|2026-12-17|20:00|avatar'] }]);
  assert.equal((await call(api.notify, { method: 'GET' })).statusCode, 405);

  // Mail scheitert → nichts gemerkt, nächster Lauf versucht es erneut
  const failing = setup({ dbResults: { kino_alert_due: due }, mailFails: true });
  const r2 = await call(failing.api.notify, { method: 'POST' });
  assert.equal(r2.statusCode, 500);
  assert.ok(!failing.calls.db.some(([name]) => name === 'kino_alert_notified'));
});

test('Erneut benachrichtigen: nur Termine, die in der letzten Mail noch nicht standen', async () => {
  const known = program.shows.map(showKey); // alles schon gemeldet
  const alert = { id: 'id-avatar', email: 'a@example.org', query: 'Avatar', city: 'leipzig', token: TOKEN, known };
  const quiet = setup({ dbResults: { kino_alert_due: [alert] } });
  assert.deepEqual((await call(quiet.api.notify, { method: 'POST' })).json(), { due: 1, sent: 0, failed: 0 });
  assert.equal(quiet.calls.mail.length, 0, 'nichts Neues → keine Mail');

  const newShow = { cinema: 'cinestar', film: 'avatar', date: '2026-12-18', time: '17:00' };
  program.shows.push(newShow);
  try {
    const { api, calls } = setup({ dbResults: { kino_alert_due: [alert], kino_alert_notified: 1 } });
    assert.deepEqual((await call(api.notify, { method: 'POST' })).json(), { due: 1, sent: 1, failed: 0 });
    assert.match(calls.mail[0].subject, /^Neue Termine: „Avatar“ in Leipzig/);
    assert.match(calls.mail[0].text, /Fr 18\.12\. 17:00/);
    assert.doesNotMatch(calls.mail[0].text, /Do 17\.12\./, 'schon gemeldeter Termin fehlt');
    // gemerkt werden alle aktuellen Termine, damit nichts doppelt kommt
    assert.deepEqual(calls.db.at(-1)[1].p_shows.sort(), ['cinestar|2026-12-17|20:00|avatar', 'cinestar|2026-12-18|17:00|avatar']);
  } finally {
    program.shows.pop();
  }
});

test('Link „wieder benachrichtigen“: erst Knopf, dann aktiv', async () => {
  const { api, calls } = setup({ dbResults: { kino_alert_again: { status: 'armed', query: 'Avatar', city: 'hamburg' } } });
  const view = await call(api.again, { query: { token: TOKEN } });
  assert.match(view.body, /<form method="post">/);
  assert.equal(calls.db.length, 0);
  const done = await call(api.again, { method: 'POST', body: { token: TOKEN } });
  assert.match(done.body, /neuer Termin für „Avatar“ in Hamburg/);
  assert.deepEqual(calls.db.at(-1), ['kino_alert_again', { p_token: TOKEN }]);
  const gone = setup({ dbResults: { kino_alert_again: { status: 'unknown' } } });
  assert.equal((await call(gone.api.again, { method: 'POST', body: { token: TOKEN } })).statusCode, 404);
});

test('Benachrichtigung listet höchstens zwölf Termine', () => {
  const many = { ...program, shows: Array.from({ length: 20 }, (_, i) => ({ cinema: 'cinestar', film: 'avatar', date: '2026-12-17', time: `1${i % 10}:00` })) };
  const m = notificationMail({ email: 'a@example.org', query: 'Avatar', city: 'leipzig' }, many.shows, many);
  assert.match(m.text, /… und 8 weitere/);
  assert.equal((m.html.match(/<tr>/g) ?? []).length, 12);
});
