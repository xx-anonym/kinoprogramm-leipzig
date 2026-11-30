'use strict';

// Geheimer Watchlist-Alarm – öffnet sich nur mit Strg+Ö (Mac: ⌘+Ö).
// Letterboxd-Export (watchlist.csv) einlesen, zeigen, was davon schon läuft, und sich per Mail
// benachrichtigen lassen, sobald ein Film der Liste ins Programm kommt (api/alerts, siehe app.js).
(() => {
  const STORE = 'kinoprogramm-leipzig:watchlist';
  let dialog;
  let entries = [];

  const escapeHtml = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const app = () => window.kinoprogramm?.watchlist;

  /** CSV mit Anführungszeichen, Kommas und Zeilenumbrüchen in Feldern (so exportiert Letterboxd). */
  function parseCsv(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    const s = text.replace(/^﻿/, '');
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quoted) {
        if (c === '"' && s[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ',') {
        row.push(cell);
        cell = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && s[i + 1] === '\n') i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else cell += c;
    }
    if (cell || row.length) rows.push([...row, cell]);
    return rows.filter((r) => r.some((c) => c.trim()));
  }

  /** Watchlist, Listen oder gesehene Filme aus Letterboxd: die Spalten "Name" und "Year". */
  function parseWatchlist(text) {
    const rows = parseCsv(text);
    const header = rows.findIndex((r) => {
      const cols = r.map((c) => c.trim().toLowerCase());
      return cols.includes('name') && cols.includes('year');
    });
    if (header < 0) return [];
    const cols = rows[header].map((c) => c.trim().toLowerCase());
    const name = cols.indexOf('name');
    const year = cols.indexOf('year');
    return rows
      .slice(header + 1)
      .map((r) => ({ n: (r[name] ?? '').trim(), y: Number.parseInt(r[year], 10) }))
      .filter((e) => e.n)
      .map((e) => (e.y >= 1880 && e.y <= 2100 ? e : { n: e.n }));
  }

  function load() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE) || '[]');
      return Array.isArray(saved) ? saved : [];
    } catch {
      return [];
    }
  }

  function save(list) {
    try {
      localStorage.setItem(STORE, JSON.stringify(list));
    } catch {
      /* privater Modus */
    }
  }

  function savedEmail() {
    try {
      return localStorage.getItem(app()?.emailKey) || '';
    } catch {
      return '';
    }
  }

  /** Was davon schon läuft – direkt aus dem geladenen Programm. */
  function renderResult() {
    const box = dialog.querySelector('[data-wl-result]');
    const form = dialog.querySelector('[data-wl-form]');
    form.hidden = entries.length === 0;
    if (!entries.length) {
      box.innerHTML = '';
      return;
    }
    const wl = app();
    if (!wl?.ready()) {
      box.innerHTML = `<p>${entries.length} Filme erkannt.</p>`;
      return;
    }
    const found = wl.matches(entries);
    const list = found
      .slice(0, 30)
      .map((m) => {
        const s = m.shows[0];
        const aka = m.aka[0] ? ` <span class="sub">(${escapeHtml(m.aka[0])})</span>` : '';
        return `<li><button type="button" class="link-button" data-wl-film="${escapeHtml(m.title)}" data-wl-date="${s.date}">${escapeHtml(m.title)}</button>${aka}
          <span class="sub">– ab ${escapeHtml(wl.day(s.date))} ${s.time}, ${escapeHtml(wl.cinemaName(s.cinema))}</span></li>`;
      })
      .join('');
    box.innerHTML = `<p><strong>${entries.length} Filme</strong> erkannt. ${
      found.length
        ? `Davon ${found.length === 1 ? 'läuft gerade einer' : `laufen gerade ${found.length}`} in ${escapeHtml(wl.cityName)}:`
        : `Gerade läuft keiner davon in ${escapeHtml(wl.cityName)}.`
    }</p>${list ? `<ul class="wl-list">${list}</ul>` : ''}`;
  }

  function useText(text) {
    const parsed = parseWatchlist(text);
    const msg = dialog.querySelector('[data-wl-message]');
    msg.textContent = '';
    if (!parsed.length) {
      msg.textContent = 'In der Datei steht keine Liste mit den Spalten „Name“ und „Year“ – ist es der Letterboxd-Export (watchlist.csv)?';
      return;
    }
    entries = parsed;
    save(entries);
    renderResult();
  }

  async function readFile(file) {
    if (!file) return;
    useText(await file.text());
  }

  async function submit(form) {
    const wl = app();
    const email = form.email.value.trim();
    const button = form.querySelector('button');
    const msg = dialog.querySelector('[data-wl-message]');
    button.disabled = true;
    button.textContent = 'Sende …';
    try {
      localStorage.setItem(wl.emailKey, email);
    } catch {
      /* privater Modus */
    }
    let text;
    try {
      const res = await fetch(`${wl.api}/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, city: wl.city, watchlist: entries, website: form.website.value }),
      });
      const data = await res.json().catch(() => ({}));
      text =
        {
          pending: `Fast geschafft: Eine Mail an ${email} ist unterwegs. Bitte bestätige den Link darin – erst dann gilt die Watchlist.`,
          wait: 'Die Bestätigungsmail ist schon unterwegs – schau auch im Spam-Ordner nach.',
          limit: 'Gerade zu viele Anmeldungen – bitte später noch einmal versuchen.',
        }[data.status] ?? data.error;
    } catch {
      text = 'Keine Verbindung – bitte später noch einmal versuchen.';
    }
    msg.textContent = text || 'Das hat leider nicht geklappt. Bitte später noch einmal versuchen.';
    button.disabled = false;
    button.textContent = 'Benachrichtigen';
  }

  function build() {
    const wl = app();
    dialog = document.createElement('dialog');
    dialog.className = 'list-dialog wl-dialog';
    dialog.setAttribute('aria-label', 'Watchlist-Alarm');
    dialog.innerHTML = `
      <div class="dialog-head">
        <h2>Watchlist-Alarm</h2>
        <button type="button" class="dialog-close" data-wl-close aria-label="Schließen">×</button>
      </div>
      <div class="wl-body">
        <p>Lade deine <strong>Letterboxd-Watchlist</strong> hoch – du bekommst eine Mail, sobald einer der Filme in ${escapeHtml(wl?.cityName ?? '')} im Kino läuft.</p>
        <label class="wl-drop" data-wl-drop>
          <input type="file" accept=".csv,text/csv" data-wl-file />
          <span>watchlist.csv auswählen oder hierher ziehen</span>
        </label>
        <p class="wl-help">Die Datei bekommst du bei Letterboxd unter Settings → Data → „Export Your Data“ (in der ZIP-Datei: watchlist.csv).</p>
        <div data-wl-result aria-live="polite"></div>
        <form class="notify wl-form" data-wl-form hidden>
          <div class="notify-row">
            <input type="email" name="email" required maxlength="254" placeholder="deine@mail.de" autocomplete="email" aria-label="E-Mail-Adresse" />
            <button type="submit">Benachrichtigen</button>
          </div>
          <input type="text" name="website" class="hp" tabindex="-1" autocomplete="off" aria-hidden="true" />
          <p class="notify-small">Zuerst kommt eine Mail zum Bestätigen. Danach eine Mail für jeden Film der Liste, sobald er hier läuft – unbegrenzt, bis du über den Link in den Mails abbestellst. Eine neue Liste hochladen ersetzt die alte.</p>
        </form>
        <p class="wl-message" data-wl-message role="status"></p>
      </div>`;
    document.body.appendChild(dialog);

    dialog.querySelector('[data-wl-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close();
      const film = e.target.closest('[data-wl-film]');
      if (film) {
        dialog.close();
        app()?.show(film.dataset.wlFilm, film.dataset.wlDate);
      }
    });
    dialog.querySelector('[data-wl-file]').addEventListener('change', (e) => readFile(e.target.files[0]));
    const drop = dialog.querySelector('[data-wl-drop]');
    drop.addEventListener('dragover', (e) => {
      e.preventDefault();
      drop.classList.add('over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      readFile(e.dataTransfer.files[0]);
    });
    dialog.querySelector('[data-wl-form]').addEventListener('submit', (e) => {
      e.preventDefault();
      submit(e.target);
    });
    entries = load();
  }

  function toggle() {
    if (!dialog) build();
    if (dialog.open) {
      dialog.close();
      return;
    }
    dialog.querySelector('[data-wl-form] input[type=email]').value ||= savedEmail();
    renderResult();
    dialog.showModal();
  }

  /** Strg+Ö – auf dem Mac ⌘+Ö. "Semicolon" ist die physische Ö-Taste (ohne ";" auf US-Tastaturen). */
  function isShortcut(e) {
    if (e.altKey || e.shiftKey) return false;
    const oe = e.key === 'ö' || e.key === 'Ö';
    if ((e.ctrlKey && !e.metaKey) || (e.metaKey && !e.ctrlKey)) return oe || (e.code === 'Semicolon' && e.key !== ';');
    return false;
  }

  document.addEventListener('keydown', (e) => {
    if (isShortcut(e)) {
      e.preventDefault();
      toggle();
    }
  });
})();
