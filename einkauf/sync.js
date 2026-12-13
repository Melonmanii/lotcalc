'use strict';
// ============================================================
// Familien-Abgleich über Supabase – offline-first.
// Die App arbeitet immer mit den lokalen Daten (S). Jede Änderung wird
// mit dem zuletzt bekannten Stand verglichen und landet als Zeile in
// einer Warteschlange (outbox), die gesendet wird, sobald Netz da ist.
// Änderungen der anderen kommen live über Realtime herein.
// ============================================================
const SB_URL = 'https://wtrruzixukjzpcnsstli.supabase.co';
// Publishable Key: darf öffentlich sein, die Daten schützen die RLS-Regeln (siehe supabase.sql)
const SB_KEY = 'sb_publishable_3BFJqY3eHvEq95QYR3wywA_UQJ_osda';
const SYNC_STORE = 'einkauf-sync';

let sb = null, channel = null, flushing = false, flushTimer = null, lastErr = null, needPull = false;
let Y = loadSync();   // { home: {id,name,code} | null, outbox: {"items:<id>": {op,row}}, base: {"items:<id>": json} }

function loadSync() {
  try { const y = JSON.parse(localStorage.getItem(SYNC_STORE)); if (y && 'home' in y) return y; } catch (e) {}
  return { home: null, outbox: {}, base: {} };
}
function saveSync() { localStorage.setItem(SYNC_STORE, JSON.stringify(Y)); }
const pending = () => Object.keys(Y.outbox).length;

function client() {
  if (!sb) sb = supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true, storageKey: 'einkauf-auth' } });
  return sb;
}
async function ensureAuth() {
  const c = client();
  const { data } = await c.auth.getSession();
  if (data.session) return data.session;
  const r = await c.auth.signInAnonymously();
  if (r.error) throw r.error;
  return r.data.session;
}
const isNetErr = e => !navigator.onLine || /fetch|network|load failed|timeout|abort/i.test((e && (e.message || e.details)) || '');

// ---------- Lokale Daten ↔ Datenbank-Zeilen ----------
function rowsOf(st) {
  const out = {}, hid = Y.home.id;
  for (const l of st.lists) {
    out['lists:' + l.id] = { id: l.id, household_id: hid, name: l.name };
    for (const i of l.items) out['items:' + i.id] = {
      id: i.id, list_id: l.id, household_id: hid, name: i.name, qty: i.qty || '', cat: i.cat || 'sonst', note: i.note || '',
      done: !!i.done, done_at: i.doneAt ? new Date(i.doneAt).toISOString() : null, created_at: new Date(i.ts || Date.now()).toISOString(),
    };
  }
  return out;
}
const fromRow = r => ({ id: r.id, name: r.name, qty: r.qty, cat: r.cat, note: r.note, done: r.done,
  doneAt: r.done_at ? Date.parse(r.done_at) : undefined, ts: Date.parse(r.created_at) });

function rebase() {
  const now = rowsOf(S); Y.base = {};
  for (const k in now) Y.base[k] = JSON.stringify(now[k]);
  saveSync();
}
function storeLocal() { localStorage.setItem(STORE, JSON.stringify(S)); }

// Wird von save() aufgerufen: Unterschiede zum letzten Stand in die Warteschlange
function onLocalChange() {
  if (!Y.home) return;
  const now = rowsOf(S);
  for (const k in now) {
    const j = JSON.stringify(now[k]);
    if (Y.base[k] !== j) { Y.outbox[k] = { op: 'up', row: now[k] }; Y.base[k] = j; }
  }
  for (const k in Y.base) if (!(k in now)) { Y.outbox[k] = { op: 'del' }; delete Y.base[k]; }
  saveSync(); showState();
  clearTimeout(flushTimer); flushTimer = setTimeout(flush, 250);
}

// ---------- Senden ----------
async function flush() {
  if (!Y.home || flushing || !pending()) return;
  if (!navigator.onLine) { lastErr = 'net'; return showState(); }
  flushing = true;
  const snap = Object.assign({}, Y.outbox), keys = Object.keys(snap);
  const pick = (t, op) => keys.filter(k => k.startsWith(t + ':') && snap[k].op === op);
  try {
    await ensureAuth();
    const c = client();
    // Reihenfolge: erst Listen anlegen, dann Artikel, Listen zuletzt löschen
    for (const [t, op] of [['lists', 'up'], ['items', 'del'], ['items', 'up'], ['lists', 'del']]) {
      const ks = pick(t, op); if (!ks.length) continue;
      const r = op === 'up'
        ? await c.from(t).upsert(ks.map(k => snap[k].row))
        : await c.from(t).delete().in('id', ks.map(k => k.slice(t.length + 1)));
      if (r.error) throw r.error;
    }
    for (const k of keys) if (Y.outbox[k] === snap[k]) delete Y.outbox[k];
    lastErr = null;
  } catch (e) {
    if (isNetErr(e)) lastErr = 'net';
    else {
      // Dauerhafter Fehler (z. B. kein Zugriff mehr): nicht ewig festhängen
      console.error('Sync-Fehler', e);
      for (const k of keys) if (Y.outbox[k] === snap[k]) delete Y.outbox[k];
      lastErr = 'other'; needPull = true;
      toast('Abgleich fehlgeschlagen: ' + (e.message || 'unbekannter Fehler'));
    }
  }
  saveSync(); flushing = false; showState();
  if (pending() && !lastErr) return flush();
  if (!pending() && needPull) pull();
}

// ---------- Alles vom Server holen ----------
async function pull() {
  if (!Y.home) return;
  if (pending()) { needPull = true; return flush(); }
  needPull = false;
  try {
    await ensureAuth();
    const c = client(), hid = Y.home.id;
    const [l, i] = await Promise.all([
      c.from('lists').select('id,name,created_at').eq('household_id', hid).order('created_at'),
      c.from('items').select('*').eq('household_id', hid),
    ]);
    if (l.error || i.error) throw (l.error || i.error);
    if (pending()) { needPull = true; return; }   // inzwischen lokal geändert → nach dem Senden erneut
    const keep = S.lists.map(x => x.id);
    S.lists = l.data.map(x => ({ id: x.id, name: x.name, items: i.data.filter(r => r.list_id === x.id).map(fromRow) }));
    // lokale Reihenfolge der Listen beibehalten
    S.lists.sort((a, b) => ((keep.indexOf(a.id) + 1) || 1e9) - ((keep.indexOf(b.id) + 1) || 1e9));
    rebase();
    ensureList();
    lastErr = null; showState(); render();
  } catch (e) {
    lastErr = isNetErr(e) ? 'net' : 'other'; showState();
    if (lastErr === 'other') console.error('Laden fehlgeschlagen', e);
  }
}

// Es muss immer mindestens eine Liste geben
function ensureList() {
  if (!S.lists.length) { const id = uid(); S.lists.push({ id, name: 'Wocheneinkauf', items: [] }); S.current = id; save(); }
  else { if (!S.lists.find(l => l.id === S.current)) S.current = S.lists[0].id; storeLocal(); }
}

// ---------- Live-Änderungen der anderen ----------
let renderQueued = false;
function remote(t, p) {
  const ev = p.eventType, row = ev === 'DELETE' ? p.old : p.new;
  if (!Y.home || !row || !row.id) return;
  if (Y.outbox[t + ':' + row.id]) return;           // eigene, noch nicht gesendete Änderung gewinnt
  if (ev !== 'DELETE' && row.household_id !== Y.home.id) return;
  if (t === 'lists') {
    if (ev === 'DELETE') S.lists = S.lists.filter(l => l.id !== row.id);
    else { const l = S.lists.find(x => x.id === row.id); if (l) l.name = row.name; else S.lists.push({ id: row.id, name: row.name, items: [] }); }
  } else {
    for (const l of S.lists) l.items = l.items.filter(i => i.id !== row.id);
    if (ev !== 'DELETE') {
      const l = S.lists.find(x => x.id === row.list_id);
      if (l) l.items.push(fromRow(row)); else needPull = true;
    }
  }
  rebase(); ensureList();
  if (needPull) pull();
  if (!renderQueued) { renderQueued = true; requestAnimationFrame(() => { renderQueued = false; render(); }); }
}

function subscribe() {
  const c = client(), hid = Y.home.id;
  if (channel) c.removeChannel(channel);
  const f = { schema: 'public', filter: 'household_id=eq.' + hid };
  channel = c.channel('home-' + hid)
    .on('postgres_changes', { event: 'INSERT', table: 'items', ...f }, p => remote('items', p))
    .on('postgres_changes', { event: 'UPDATE', table: 'items', ...f }, p => remote('items', p))
    .on('postgres_changes', { event: 'INSERT', table: 'lists', ...f }, p => remote('lists', p))
    .on('postgres_changes', { event: 'UPDATE', table: 'lists', ...f }, p => remote('lists', p))
    // Löschungen lassen sich nicht filtern, kommen nur mit der ID – fremde IDs gibt es lokal nicht
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'items' }, p => remote('items', p))
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'lists' }, p => remote('lists', p))
    .subscribe(status => { if (status === 'SUBSCRIBED') flush().then(pull); });
}

// ---------- Familie anlegen / beitreten / verlassen ----------
const one = d => Array.isArray(d) ? d[0] : d;

async function createHome(name) {
  await ensureAuth();
  const c = client();
  const r = await c.rpc('create_household', { p_name: name });
  if (r.error) throw r.error;
  const h = one(r.data);
  const l = await c.from('lists').select('id').eq('household_id', h.id);
  if (l.error) throw l.error;
  // Vorhandene Listen mitnehmen: erste Liste wird die Standardliste der Familie
  const curIdx = Math.max(0, S.lists.findIndex(x => x.id === S.current));
  S.lists.forEach((list, n) => { list.id = (n === 0 && l.data[0]) ? l.data[0].id : uid(); list.items.forEach(i => { i.id = uid(); }); });
  S.current = S.lists[curIdx].id;
  Y = { home: { id: h.id, name: h.name, code: h.code }, outbox: {}, base: {} };
  saveSync(); save(); render(); subscribe();
}

async function joinHome(code) {
  await ensureAuth();
  const c = client();
  const r = await c.rpc('join_household', { p_code: code.trim().toUpperCase() });
  if (r.error) throw r.error;
  const h = one(r.data);
  const old = S.lists;
  if (channel) c.removeChannel(channel);
  Y = { home: { id: h.id, name: h.name, code: h.code }, outbox: {}, base: {} };
  saveSync();
  S.lists = [];
  await pull();
  if (lastErr) {   // zurück zum alten Stand, nichts verlieren
    S.lists = old; ensureList(); Y = { home: null, outbox: {}, base: {} }; saveSync(); lastErr = null; showState(); render();
    throw new Error('Familienlisten konnten nicht geladen werden');
  }
  // Offene Artikel von diesem Gerät nicht verlieren: in die passende Familienliste übernehmen
  let added = 0;
  for (const ol of old) {
    const target = S.lists.find(x => key(x.name) === key(ol.name)) || S.lists[0];
    for (const i of ol.items) {
      if (i.done || target.items.some(x => !x.done && key(x.name) === key(i.name))) continue;
      target.items.push(Object.assign({}, i, { id: uid() })); added++;
    }
  }
  if (added) save();
  render(); subscribe();
  return added;
}

async function leaveHome() {
  const c = client(), hid = Y.home.id;
  try {
    const { data } = await c.auth.getUser();
    if (data.user) await c.from('members').delete().eq('household_id', hid).eq('user_id', data.user.id);
  } catch (e) {}
  if (channel) c.removeChannel(channel);
  channel = null; lastErr = null;
  Y = { home: null, outbox: {}, base: {} }; saveSync(); showState();
}

// ---------- Anzeige ----------
function stateOf() {
  if (!Y.home) return 'off';
  if (lastErr === 'other') return 'error';
  if (!navigator.onLine || lastErr === 'net') return 'offline';
  return pending() ? 'wait' : 'ok';
}
const STATE_TXT = {
  off: 'Nur auf diesem Gerät',
  ok: 'Alles abgeglichen',
  wait: 'Wird gesendet …',
  offline: 'Offline – Änderungen werden gesendet, sobald wieder Netz da ist',
  error: 'Abgleich gestört – tippe auf „Jetzt abgleichen“',
};
function showState() {
  const s = stateOf(), b = $('syncBtn');
  if (b) { b.dataset.state = s; b.title = Y.home ? `${Y.home.name}: ${STATE_TXT[s]}` : 'Gemeinsam einkaufen'; }
  const t = $('syncTxt');
  if (t) t.textContent = STATE_TXT[s] + (pending() && s !== 'ok' ? ` (${pending()} offen)` : '');
}

function inviteLink() { return location.origin + location.pathname + '?familie=' + Y.home.code; }

function familySheet(prefill) {
  if (Y.home) {
    openSheet(`<h2>👨‍👩‍👧 ${esc(Y.home.name)}</h2>
      <p class="hint">Alle mit diesem Code sehen dieselben Listen, live.</p>
      <div class="code">${esc(Y.home.code)}</div>
      <p class="hint" id="syncTxt"></p><p class="hint" id="memberTxt"></p>
      <div class="btns"><button class="btn pri" id="fInvite">📤 Einladung teilen</button></div>
      <div class="btns"><button class="btn" id="fSync">↻ Jetzt abgleichen</button><button class="btn" id="fClose">Schließen</button></div>
      <div class="btns"><button class="btn del" style="flex:1" id="fLeave">Familie auf diesem Gerät verlassen</button></div>`);
    showState();
    client().from('members').select('*', { count: 'exact', head: true }).eq('household_id', Y.home.id)
      .then(r => { if (r.count && $('memberTxt')) $('memberTxt').textContent = r.count === 1 ? 'Bisher nur dieses Gerät – lade die anderen ein!' : `${r.count} Geräte verbunden`; });
    $('fClose').onclick = closeSheet;
    $('fSync').onclick = async () => { lastErr = null; showState(); await flush(); await pull(); toast(stateOf() === 'ok' ? 'Alles abgeglichen' : STATE_TXT[stateOf()]); };
    $('fInvite').onclick = async () => {
      const text = `🛒 Komm in unsere gemeinsame Einkaufsliste „${Y.home.name}“!\n\nLink öffnen: ${inviteLink()}\noder in der App unter 👨‍👩‍👧 den Code eingeben: ${Y.home.code}`;
      try { if (navigator.share) await navigator.share({ text }); else { await navigator.clipboard.writeText(text); toast('Einladung kopiert'); } }
      catch (e) { if (e.name !== 'AbortError') { try { await navigator.clipboard.writeText(text); toast('Einladung kopiert'); } catch (_) {} } }
    };
    let armed = false;
    $('fLeave').onclick = async () => {
      if (!armed) { armed = true; $('fLeave').textContent = 'Wirklich verlassen? Nochmal tippen'; return; }
      await leaveHome(); closeSheet(); render();
      toast('Familie verlassen – die Listen bleiben auf diesem Gerät');
    };
    return;
  }
  openSheet(`<h2>👨‍👩‍👧 Gemeinsam einkaufen</h2>
    <p class="hint">Alle in der Familie sehen dieselben Listen, live auf jedem Handy. Ohne Anmeldung, ohne Passwort.</p>
    <div class="field"><label>Einen Code bekommen? Hier beitreten</label>
      <div class="addrow"><input id="fCode" placeholder="z. B. 7F3A9C21" value="${esc(prefill || '')}" autocapitalize="characters" autocomplete="off" spellcheck="false">
      <button class="btn pri" id="fJoin" style="flex:0 0 auto">Beitreten</button></div></div>
    <p class="hint">Offene Artikel von diesem Gerät werden in die Familienliste übernommen.</p>
    <hr style="border:0;border-top:1px solid var(--line);margin:16px 0">
    <div class="field"><label>Oder eine neue Familie anlegen</label>
      <div class="addrow"><input id="fName" placeholder="z. B. Familie Müller" autocomplete="off">
      <button class="btn" id="fNew" style="flex:0 0 auto">Anlegen</button></div></div>
    <p class="hint">Deine Listen werden mitgenommen. Danach bekommst du einen Code für die anderen.</p>`);
  const busy = (b, on, txt) => { b.disabled = on; b.textContent = txt; };
  $('fJoin').onclick = async () => {
    const code = $('fCode').value.trim(); if (!code) return $('fCode').focus();
    if (!navigator.onLine) return toast('Zum Beitreten braucht es Internet');
    busy($('fJoin'), true, '…');
    try {
      const added = await joinHome(code);
      closeSheet(); toast(`Willkommen bei „${Y.home.name}“!` + (added ? ` ${added} Artikel übernommen` : ''));
    } catch (e) {
      busy($('fJoin'), false, 'Beitreten');
      toast(/unbekannt/i.test(e.message) ? 'Diesen Code gibt es nicht' : 'Beitreten fehlgeschlagen: ' + e.message);
    }
  };
  $('fNew').onclick = async () => {
    if (!navigator.onLine) return toast('Zum Anlegen braucht es Internet');
    busy($('fNew'), true, '…');
    try { await createHome($('fName').value.trim() || 'Familie'); familySheet(); toast('Familie angelegt – jetzt die anderen einladen'); }
    catch (e) { busy($('fNew'), false, 'Anlegen'); toast('Anlegen fehlgeschlagen: ' + e.message); }
  };
  if (prefill) setTimeout(() => $('fJoin').focus(), 300);
}

// ---------- Start ----------
$('syncBtn').addEventListener('click', () => familySheet());
window.addEventListener('online', () => { lastErr = null; flush().then(pull); });
window.addEventListener('offline', showState);
document.addEventListener('visibilitychange', () => {
  // Handys kappen die Live-Verbindung im Hintergrund → beim Zurückkommen nachladen
  if (document.visibilityState === 'visible' && Y.home) { flush().then(pull); }
});
window.addEventListener('storage', e => { if (e.key === SYNC_STORE) { Y = loadSync(); showState(); } });
setInterval(() => { if (Y.home && pending()) flush(); }, 15000);

(function start() {
  const code = new URLSearchParams(location.search).get('familie');
  if (code) history.replaceState(null, '', location.pathname);
  showState();
  if (Y.home) { subscribe(); flush().then(pull); }
  if (code && (!Y.home || Y.home.code !== code.toUpperCase())) {
    if (Y.home) toast(`Du bist schon in „${Y.home.name}“ – zum Wechseln erst verlassen`);
    else familySheet(code.toUpperCase());
  }
})();
