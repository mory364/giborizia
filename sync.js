// Keeps this device and the owner's private GitHub repository the same: one file per document, one per photo.
(() => {
  const API = 'https://api.github.com', REPO = 'giborizia-data', S = window.gibStore, HOME = 'data/users/me/', FRESH = 60000;
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }, TYPE = Object.fromEntries(Object.entries(EXT).map(([a, b]) => [b, a]));
  // the key and what was last agreed with the repository are kept apart from the data, so a backup file never holds them
  const box = S.store('giborizia-sync', d => { d.createObjectStore('kv'); }), kv = (mode, fn) => box(['kv'], mode, t => fn(t.objectStore('kv')));
  // the connection is written in two places, so losing one does not disconnect the device
  const SPARE = 'gib-sync-conf', spare = v => { try { if (v === undefined) return JSON.parse(localStorage.getItem(SPARE)); v ? localStorage.setItem(SPARE, JSON.stringify(v)) : localStorage.removeItem(SPARE); } catch (e) {} return null; };
  const get = k => kv('readonly', s => s.get(k)), put = (k, v) => kv('readwrite', s => s.put(v, k));
  const fresh = () => ({ docs: {}, photos: {}, gone: {}, first: true });
  const err = (code, status) => Object.assign(new Error(code), { code, status });

  let conf = null, seen = null, running = null, again = false, timer = null, state = { s: 'off' };
  async function call(method, path, body, head, token) {
    let r; const stop = new AbortController(); setTimeout(() => stop.abort(), body || /\/blobs\//.test(path) ? 90000 : 20000);  // an answer that never comes must not hold everything up
    try {
      r = await fetch(API + path, { method, cache: 'no-store', signal: stop.signal, headers: Object.assign({ Authorization: 'Bearer ' + (token || conf.token), Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, head), body: body && JSON.stringify(body) });
    } catch (e) { throw err('offline'); }
    if (r.ok || r.status === 304) return r;
    if (r.status === 401) throw err('key', 401);
    if (r.status === 429 || (r.status === 403 && (r.headers.get('retry-after') || r.headers.get('x-ratelimit-remaining') === '0'))) throw err('busy', r.status);
    if (r.status === 403) throw err(/rate limit/i.test(await r.text().catch(() => '')) ? 'busy' : 'rights', 403);
    throw err('http', r.status);
  }
  const at = () => '/repos/' + conf.owner + '/' + conf.repo;
  const fileOf = p => 'docs/' + (p.startsWith(HOME) ? p.slice(HOME.length) : '_' + p) + '.json';
  const docOf = f => { const n = f.slice(5, -5); return n[0] === '_' ? n.slice(1) : HOME + n; };
  const url = f => at() + '/contents/' + f.split('/').map(encodeURIComponent).join('/');
  const utf = t => S.b64(new TextEncoder().encode(t).buffer), untf = b => new TextDecoder().decode(S.unb64(b));
  const clash = e => { if (e.status === 409 || e.status === 422) throw err('again'); throw e; };
  const send = (f, b64, sha) => call('PUT', url(f), Object.assign({ message: 'sync', content: b64 }, sha ? { sha } : {})).then(r => r.json(), clash).then(j => j.content.sha);
  const drop = (f, sha) => call('DELETE', url(f), { message: 'sync', sha }).catch(e => { if (e.status !== 404) clash(e); });
  const blob = sha => call('GET', at() + '/git/blobs/' + sha).then(r => r.json()).then(j => j.content.replace(/\s/g, ''));

  async function files() {
    let r;
    try { r = await call('GET', at() + '/git/trees/' + encodeURIComponent(conf.branch) + '?recursive=1', null, seen && seen.tag ? { 'If-None-Match': seen.tag } : {}); }
    catch (e) { if (e.status === 409) return {}; if (e.status === 404) throw err('repo'); throw e; }
    if (r.status === 304 && seen) return seen.map;
    const j = await r.json(); if (j.truncated || !Array.isArray(j.tree)) throw err('http');
    seen = { tag: r.headers.get('etag'), size: Object.fromEntries(j.tree.map(x => [x.path, x.size])), map: Object.fromEntries(j.tree.filter(x => x.type === 'blob').map(x => [x.path, x.sha])) };
    return seen.map;
  }

  async function round() {
    const map = await files(), now = Date.now(); let base = await get('base') || fresh(), redo = false;
    const local = Object.fromEntries(await S.docs()), have = new Set(await S.photoIds());
    const names = Object.keys(map).filter(f => /^docs\/.+\.json$/.test(f)), known = Object.keys(base.docs).length;
    // an emptied side is never read as "delete everything": start over and join instead
    if (known && (!Object.keys(local).length || (!names.length && Object.values(base.docs).every(b => now - b.at > FRESH)))) base = fresh();
    const save = () => put('base', base);
    // joining for the first time: where the two sides differ, the one that holds more is the real one
    if (base.first === true) base.first = Object.values(local).reduce((n, v) => n + new TextEncoder().encode(JSON.stringify(v)).length, 0) > names.reduce((n, f) => n + (seen.size[f] || 0), 0) ? 'local' : 'remote';
    // GitHub may answer for a moment with the state before our own last write
    const settle = (f, r, b) => {
      if (b && r !== b.sha && now - b.at < FRESH && (r === undefined ? b.own : (b.prev || []).includes(r))) return b.sha;
      const g = base.gone[f]; return !b && r && g && g.sha === r && now - g.at < FRESH ? undefined : r;
    };
    const keep = (o, k, sha, json, own) => { const b = o[k]; o[k] = { sha, json, own: !!own, at: Date.now(), prev: b ? [b.sha, ...(b.prev || [])].slice(0, 20) : [] }; };
    const forget = (o, k, f) => { if (o[k]) base.gone[f] = { sha: o[k].sha, at: Date.now() }; delete o[k]; };
    Object.keys(base.gone).forEach(f => { if (now - base.gone[f].at > FRESH) delete base.gone[f]; });

    // photos travel first, so a document never points at one that has not arrived
    const shots = {}, later = [];
    Object.keys(map).forEach(f => { const m = f.match(/^photos\/([A-Za-z0-9_-]{8,64})\.(jpg|png|webp|gif)$/); if (m) shots[m[1]] = f; });
    // the ones this device lacks come several at a time
    const lack = Object.keys(shots).filter(id => !have.has(id) && !base.photos[id] && settle(shots[id], map[shots[id]]));
    for (let i = 0; i < lack.length; i += 4) {
      await Promise.all(lack.slice(i, i + 4).map(async id => { const f = shots[id]; await S.keepPhoto(id, { type: TYPE[f.split('.').pop()], buf: S.unb64(await blob(map[f])) }); keep(base.photos, id, map[f]); base.photos[id].f = f; have.add(id); }));
      await save();
    }
    for (const id of new Set([...have, ...Object.keys(shots), ...Object.keys(base.photos)])) {
      const b = base.photos[id], f = shots[id] || (b && b.f), r = settle(f, shots[id] && map[f], b), here = have.has(id);
      if (here && !r) {
        if (b) { later.push(() => S.dropPhoto(id).then(() => forget(base.photos, id, f))); continue; }
        const v = await S.photo(id); if (!v) continue;
        const n = 'photos/' + id + '.' + (EXT[v.type] || 'jpg'); keep(base.photos, id, await send(n, S.b64(v.buf)), undefined, true); base.photos[id].f = n; await save();
      } else if (!here && r) {
        if (b) { later.push(() => drop(f, r).then(() => forget(base.photos, id, f))); continue; }
        await S.keepPhoto(id, { type: TYPE[f.split('.').pop()], buf: S.unb64(await blob(r)) }); keep(base.photos, id, r); base.photos[id].f = f; await save();
      } else if (!here) delete base.photos[id];
      else if (!b) { keep(base.photos, id, r); base.photos[id].f = f; }
    }

    for (const p of new Set([...Object.keys(local), ...names.map(docOf), ...Object.keys(base.docs)])) {
      const f = fileOf(p), b = base.docs[p], r = settle(f, map[f], b), L = S.canon(local[p]);
      const mine = L !== (b && b.json), theirs = r !== (b && b.sha);
      if (!mine && !theirs) continue;
      let rv; if (theirs && r) { try { rv = JSON.parse(untf(await blob(r))); } catch (e) { if (e.code) throw e; continue; } }
      const R = S.canon(rv);
      let next = !mine ? rv : !theirs ? local[p] : rv === undefined ? local[p] : local[p] === undefined ? rv : S.merge(b && JSON.parse(b.json), local[p], rv, b ? 'local' : base.first || 'remote');
      const N = S.canon(next);
      if (N !== L && !await S.arrive(p, L, next)) { redo = true; continue; }
      let sha = r;
      if (N !== (theirs ? R : b && b.json)) { if (next === undefined) await drop(f, r); else sha = await send(f, utf(JSON.stringify(next)), r); }
      if (next === undefined) forget(base.docs, p, f); else keep(base.docs, p, sha, N, sha !== r);
      await save();
    }
    for (const go of later) await go();
    if (!redo) base.first = false;
    await save();
    if (redo) throw err('again');
  }

  const show = s => { state = s; paint(); };
  // a passing failure is tried again at once and is called a failure only when it lasts
  let since = 0, tries = 0;
  const good = () => { since = tries = 0; show({ s: 'ok', at: Date.now() }); };
  const bad = e => {
    console.warn('sync', e.code || e); since = since || Date.now(); const lasting = Date.now() - since > 45000;
    show({ s: e.code || 'http', soft: !lasting, at: state.at }); if (!document.hidden) soon([1000, 2000, 4000, 8000][tries++] || 10000);
  };
  function sync() {
    if (!conf) return Promise.resolve();
    if (running) { again = true; return running; }
    clearTimeout(timer);
    const body = async () => {
      for (let i = 0; i < 5; i++) {
        again = false;
        try { await round(); } catch (e) { if (e.code !== 'again') throw e; seen = null; await new Promise(ok => setTimeout(ok, 400 * (i + 1))); continue; }
        if (!again) return;
      }
      throw err('busy');
    };
    if (state.s === 'off') show({ s: 'work' });
    const wait = new AbortController(), t = setTimeout(() => wait.abort(), 25000), go = () => { clearTimeout(t); return body(); };
    running = (navigator.locks ? navigator.locks.request('gib-sync', { signal: wait.signal }, go) : go()).then(() => { running = null; good(); if (again) soon(100); window.dispatchEvent(new Event('gib-synced')); }, e => { running = null; bad(e); });
    return running;
  }
  const soon = ms => { if (!conf) return; clearTimeout(timer); timer = setTimeout(sync, ms); };
  window.addEventListener('gib-write', () => { if (running) again = true; else soon(1500); });
  window.addEventListener('online', () => soon(300));
  document.addEventListener('visibilitychange', () => { if (document.hidden) { if (timer) sync(); return; } since = tries = 0; if (conf) soon(200); else load(); });
  let tick = 0; setInterval(() => { tick++; if (!document.hidden && (!/^(key|rights)$/.test(state.s) || tick % 6 === 0)) sync(); }, 10000);

  async function connect(token) {
    const me = await call('GET', '/user', null, null, token).then(r => r.json());
    const repo = await call('GET', '/repos/' + me.login + '/' + REPO, null, null, token).then(r => r.json(), e => { throw e.status === 404 ? err('repo') : e; });
    if (repo.private !== true) throw err('public');
    conf = { token, owner: repo.owner.login, repo: repo.name, branch: repo.default_branch || 'main' };
    try { await call('PUT', url('giborizia.json'), { message: 'start', content: utf('{"v":1}') }); } catch (e) { if (e.status !== 409 && e.status !== 422) { conf = null; throw e.status === 404 ? err('rights') : e; } }
    seen = null; spare(conf); await put('base', fresh()); await put('conf', conf);
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  // a phone added from the computer's code opens with the key after the #, which never leaves the device; it is used once
  const KEY = /^(github_pat_|ghp_)\w{20,}$/, came = (location.hash.match(/^#k=(\w+)$/) || [])[1], link = KEY.test(came || '') ? came : null;
  if (link) history.replaceState(null, '', location.pathname);
  const mark = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(x => x.toString(16).padStart(2, '0')).join('');
  async function joinByLink() {
    if (conf || !link) return; const m = await mark(link); if (await get('link') === m) return;
    for (let i = 0; i < 8; i++) {
      show({ s: 'work' });
      try { await connect(link); await put('link', m); await sync(); return; }
      catch (e) { show({ s: e.code || 'http' }); if (/^(key|rights|repo|public)$/.test(e.code)) return; }
      await new Promise(ok => setTimeout(ok, 1500 * (i + 1))); if (conf) return;
    }
  }
  let loading = null;
  const load = () => loading || (loading = (async () => {
    let c = null; try { c = await get('conf'); } catch (e) { console.warn('sync', e); }
    if (conf) return; conf = c || spare() || null; if (c) spare(c); paint();
    if (conf) await sync(); else await joinByLink();
  })().catch(e => console.warn('sync', e)).then(() => { loading = null; }));

  const SAY = { off: '', work: 'מסנכרן…', offline: 'אין אינטרנט. הכול נשמר כאן ויסונכרן כשהחיבור יחזור.', key: 'המפתח לא תקין או שפג תוקפו. צריך לנתק וליצור מפתח חדש.', rights: 'למפתח אין הרשאת כתיבה. ב-GitHub, תחת Contents, צריך לבחור Read and write.',
    repo: 'לא מצאתי את המאגר giborizia-data. צריך ליצור אותו ולסמן אותו במפתח.', public: 'המאגר giborizia-data ציבורי. צריך להפוך אותו לפרטי לפני שמחברים.', busy: 'GitHub עמוס כרגע. ננסה שוב עוד רגע.', http: 'הסנכרון לא הצליח. ננסה שוב עוד רגע.' };
  let paint = () => {};
  document.addEventListener('DOMContentLoaded', () => {
    const $ = id => document.getElementById(id), label = $('bkBtn').querySelector('span'); let sure = false;
    paint = () => {
      $('syOff').hidden = !!conf; $('syLive').hidden = !conf;
      $('syNote').textContent = state.soft && conf ? 'מתחבר שוב…' : state.s === 'ok' ? 'מסונכרן. עודכן ב-' + new Date(state.at).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' }) + '.' : SAY[state.s] ?? SAY.http;
      const wait = state.s === 'work'; document.querySelector('#bkFirst b').textContent = wait ? 'מביא את הנתונים שלך…' : 'הנתונים שלך עוד לא כאן'; $('bkFirstFile').hidden = $('bkFirstSync').hidden = wait;
      label.textContent = wait ? 'מסנכרן…' : !conf ? 'סנכרון וגיבוי' : state.s === 'ok' || (state.soft && state.at) ? 'מסונכרן' : state.soft ? 'מסנכרן…' : state.s === 'offline' ? 'אין אינטרנט' : 'לא מסונכרן';
    };
    $('syForm').addEventListener('submit', async ev => {
      ev.preventDefault();
      const t = $('syKey').value.trim(); if (!KEY.test(t)) { $('syNote').textContent = 'זה לא נראה כמו מפתח. הוא מתחיל ב-github_pat_'; return; }
      $('syOn').disabled = true; $('syNote').textContent = 'מתחבר…';
      try {
        await connect(t);
        // the browser's own password store can keep the key, so another window or a cleared browser fills it in
        if (window.PasswordCredential) navigator.credentials.store(new PasswordCredential({ id: 'giborizia', password: t })).catch(() => {});
        $('syKey').value = ''; await sync();
      } catch (e) { show({ s: e.code || 'http' }); }
      $('syOn').disabled = false;
    });
    // the code a phone scans: it carries the key, so it is drawn here, only on request, and goes away by itself
    let away = null; const qr = $('syQr'), hide = () => { clearTimeout(away); qr.hidden = true; $('syCode').textContent = ''; };
    $('syPhone').addEventListener('click', async () => {
      if (!qr.hidden) { hide(); return; }
      if (!window.qrcode) await new Promise((ok, no) => { const s = document.createElement('script'); s.src = 'qr.js'; s.onload = ok; s.onerror = no; document.head.append(s); });
      const d = Object.fromEntries(await S.docs())[HOME + 'despair'], n = d && d.icon >= 1 && d.icon <= 32 ? d.icon : 15;
      const q = window.qrcode(0, 'M'); q.addData(new URL('art/home/go.html', location.href.split('#')[0]).href + '#k=' + conf.token + '&i=' + n); q.make();
      $('syCode').innerHTML = q.createSvgTag({ scalable: true, margin: 4 }); qr.hidden = false; qr.scrollIntoView({ block: 'nearest' }); away = setTimeout(hide, 180000);
    });
    $('bkClose').addEventListener('click', hide);
    $('syCopy').addEventListener('click', () => navigator.clipboard.writeText(conf.token).then(() => { $('syCopy').textContent = 'הועתק. מדביקים במחשב'; setTimeout(() => { $('syCopy').textContent = 'העתקת המפתח למחשב'; }, 6000); }, () => { $('syCopy').textContent = 'ההעתקה לא הצליחה'; }));
    $('syNow').addEventListener('click', () => { state = { s: 'work' }; paint(); sync(); });
    $('syOut').addEventListener('click', async () => {
      if (!sure) { sure = true; $('syOut').textContent = 'בטוח? הנתונים יישארו כאן'; setTimeout(() => { sure = false; $('syOut').textContent = 'ניתוק המכשיר הזה'; }, 4000); return; }
      if (running) await running; clearTimeout(timer); conf = null; seen = null; spare(null); const used = await get('link'); hide(); await kv('readwrite', s => s.clear()); if (used) await put('link', used); show({ s: 'off' });
    });
    paint(); load();
  });
})();
