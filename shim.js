// Everything is kept on this device: documents and photos live in IndexedDB.
(() => {
  const DB = 'giborizia', ME = 'me';
  let loaded = null;
  try { loaded = sessionStorage.getItem('gib-imported'); if (loaded) { sessionStorage.removeItem('gib-imported'); localStorage.clear(); } } catch (e) {}
  let frozen = false;
  const opened = new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('docs'); r.result.createObjectStore('blobs'); };
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  });
  opened.catch(() => {});
  const fail = e => Object.assign(new Error((e && e.message) || 'storage'), { code: e && e.name === 'QuotaExceededError' ? 'quota_exceeded' : 'unavailable' });
  const tx = (stores, mode, fn) => opened.then(d => new Promise((ok, no) => {
    const t = d.transaction(stores, mode); let out;
    t.oncomplete = () => ok(out && 'result' in out ? out.result : undefined);
    t.onabort = t.onerror = () => no(fail(t.error));
    out = fn(t);
  }));
  const copy = v => JSON.parse(JSON.stringify(v));
  const META = { fromCache: false, hasPendingWrites: false };
  const subs = new Set();
  const under = p => IDBKeyRange.bound(p + '/', p + '/\uffff');
  const docSnap = (path, v) => ({ id: path.split('/').pop(), exists: v !== undefined, data: () => v === undefined ? undefined : copy(v), metadata: META });
  const readDoc = p => tx(['docs'], 'readonly', t => t.objectStore('docs').get(p)).then(v => docSnap(p, v));
  const readCol = p => tx(['docs'], 'readonly', t => {
    const got = { result: [] };
    t.objectStore('docs').openCursor(under(p)).onsuccess = e => { const c = e.target.result; if (!c) return; if (!c.key.slice(p.length + 1).includes('/')) got.result.push(docSnap(c.key, c.value)); c.continue(); };
    return got;
  }).then(docs => ({ docs, size: docs.length, empty: !docs.length, metadata: META }));
  const listen = (hit, read) => (cb, err) => {
    let live = true;
    const s = { hit, fire: () => read().then(v => { if (live) cb(v); }, e => { if (live && err) err(e); }) };
    subs.add(s); s.fire();
    return () => { live = false; subs.delete(s); };
  };
  const wrote = path => Promise.all([...subs].filter(s => s.hit(path)).map(s => s.fire())).then(() => {});
  const write = (path, fn) => frozen ? Promise.reject(fail()) : tx(['docs'], 'readwrite', t => { fn(t.objectStore('docs')); }).then(() => wrote(path));
  const doc = path => ({
    id: path.split('/').pop(), path,
    get: () => readDoc(path),
    set: v => { const c = copy(v); return write(path, s => s.put(c, path)); },
    delete: () => write(path, s => s.delete(path)),
    onSnapshot: listen(p => p === path, () => readDoc(path)),
    collection: n => col(path + '/' + n)
  });
  const col = path => ({
    doc: k => doc(path + '/' + k), get: () => readCol(path),
    onSnapshot: listen(p => p.startsWith(path + '/') && !p.slice(path.length + 1).includes('/'), () => readCol(path))
  });
  const assets = {
    upload: async (blob, o) => {
      const id = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
      const buf = await blob.arrayBuffer();
      await tx(['blobs'], 'readwrite', t => { t.objectStore('blobs').put({ type: (o && o.type) || blob.type || 'image/jpeg', buf }, id); })
        .catch(e => { throw Object.assign(e, { code: e.code === 'quota_exceeded' ? 'quota_or_state' : e.code }); });
      return { id };
    },
    delete: id => tx(['blobs'], 'readwrite', t => { t.objectStore('blobs').delete(id); })
  };
  const parts = { db: { doc, collection: col }, user: { id: async () => ME }, assets };
  window.claude = { use: async n => { if (parts[n]) await opened; return parts[n] || null; } };
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(e => console.warn('offline', e));

  // ---------- backup file: everything out, everything in ----------
  const b64 = buf => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer;
  const all = name => tx([name], 'readonly', t => {
    const got = { result: [] };
    t.objectStore(name).openCursor().onsuccess = e => { const c = e.target.result; if (!c) return; got.result.push([c.key, c.value]); c.continue(); };
    return got;
  });
  async function exportAll() {
    const docs = Object.fromEntries(await all('docs'));
    const blobs = (await all('blobs')).map(([id, v]) => ({ id, type: v.type, data: b64(v.buf) }));
    return new File([JSON.stringify({ app: 'giborizia', v: 1, at: Date.now(), docs, blobs })], 'giborizia-backup.json', { type: 'application/json' });
  }
  function parse(text) {
    const b = JSON.parse(text);
    if (!b || b.app !== 'giborizia' || b.v !== 1 || !b.docs || typeof b.docs !== 'object' || !Array.isArray(b.blobs)) throw new Error('format');
    const docs = Object.entries(b.docs).filter(([k, v]) => /^(data\/users\/me|owner)\//.test(k) && v && typeof v === 'object');
    if (!docs.length) throw new Error('empty');
    return { docs, blobs: b.blobs.map(x => { if (!/^[A-Za-z0-9_-]{8,64}$/.test(x.id) || !/^image\//.test(x.type)) throw new Error('format'); return [x.id, { type: x.type, buf: unb64(x.data) }]; }) };
  }
  const weightsIn = docs => { const d = (docs.find(([k]) => k === 'data/users/me/despair') || [])[1]; return Object.keys((d && d.weights) || {}).length; };
  const tally = (docs, blobs) => weightsIn(docs) + ' משקלים, ' + blobs.length + ' תמונות';
  // nothing worth keeping here yet: no weights, photos, journal pages or workouts
  const isEmpty = async () => {
    const docs = await all('docs'), blobs = await tx(['blobs'], 'readonly', t => t.objectStore('blobs').count());
    return !blobs && !weightsIn(docs) && !docs.some(([k]) => /\/(days|log)\//.test(k));
  };
  async function importAll(b) {
    frozen = true;
    try {
      await tx(['docs', 'blobs'], 'readwrite', t => {
        const d = t.objectStore('docs'), p = t.objectStore('blobs'); d.clear(); p.clear();
        b.docs.forEach(([k, v]) => d.put(v, k)); b.blobs.forEach(([k, v]) => p.put(v, k));
      });
    } catch (e) { frozen = false; throw e; }
    sessionStorage.setItem('gib-imported', tally(b.docs, b.blobs));
    location.replace(location.pathname);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const $ = id => document.getElementById(id), box = $('bkBox'), say = t => { $('bkNote').textContent = t; };
    const inBtn = $('bkIn'), IN = inBtn.textContent; let waiting = null, ready = null;
    const calm = () => { waiting = null; inBtn.textContent = IN; };
    const close = () => { box.hidden = true; calm(); $('bkBtn').focus({ preventScroll: true }); };
    $('bkBtn').addEventListener('click', () => {
      calm(); say(''); box.hidden = false; $('bkClose').focus({ preventScroll: true });
      // made ahead, because the share sheet only opens straight from a tap
      prepare();
    });
    const prepare = () => {
      ready = null; $('bkOut').disabled = true;
      exportAll().then(f => { ready = f; $('bkOut').disabled = false; }, () => say('לא הצלחתי להכין גיבוי. כדאי לסגור ולפתוח שוב.'));
    };
    const first = $('bkFirst'); let empty = false;
    isEmpty().then(v => { empty = v; first.hidden = !v; }, () => {});
    if (loaded) { box.hidden = false; say('הנתונים נטענו: ' + loaded + '.'); prepare(); }
    first.addEventListener('click', () => { $('bkBtn').click(); $('bkFile').click(); });
    $('bkClose').addEventListener('click', close);
    box.addEventListener('mousedown', e => { if (e.target === box) close(); });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && !box.hidden) { e.stopImmediatePropagation(); close(); } }, true);
    $('bkOut').addEventListener('click', async () => {
      if (!ready) return;
      if (navigator.canShare && navigator.canShare({ files: [ready] })) {
        try { await navigator.share({ files: [ready] }); say('הגיבוי מוכן.'); } catch (e) { if (e.name !== 'AbortError') say('השיתוף לא נפתח. כדאי לנסות שוב.'); }
        return;
      }
      const a = document.createElement('a'), u = URL.createObjectURL(ready); a.href = u; a.download = ready.name; a.click();
      setTimeout(() => URL.revokeObjectURL(u), 60000); say('קובץ הגיבוי ירד.');
    });
    const go = b => { say('טוען…'); importAll(b).catch(() => { calm(); say('הטעינה לא הצליחה. מה שהיה כאן נשאר.'); }); };
    inBtn.addEventListener('click', () => { if (waiting) go(waiting); else $('bkFile').click(); });
    $('bkFile').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      try { waiting = parse(await f.text()); } catch (x) { calm(); say('זה לא קובץ גיבוי של גיבורציה.'); return; }
      if (empty && await isEmpty().catch(() => false)) { go(waiting); return; }
      inBtn.textContent = 'בטוח? להחליף הכול';
      say('הטעינה תחליף את כל מה ששמור כאן במה שבקובץ.');
    });
  });
})();
