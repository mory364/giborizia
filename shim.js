// Everything is kept on this device: documents and photos live in IndexedDB.
(() => {
  const DB = 'giborizia', ME = 'me';
  let loaded = null;
  try { loaded = sessionStorage.getItem('gib-imported'); if (loaded) { sessionStorage.removeItem('gib-imported'); localStorage.clear(); } } catch (e) {}
  // phones and tablets get still pictures; a computer gets the full look
  window.gibTouch = () => matchMedia('(pointer: coarse)').matches;
  let frozen = false;
  // a phone drops the link to its storage while the app is in the background, so every use can open it again and repeat what did not go through
  const store = (name, make) => {
    let link = null;
    const open = () => link || (link = new Promise((ok, no) => {
      const r = indexedDB.open(name, 1); let late = false; const t = setTimeout(() => { late = true; no(Object.assign(new Error('slow'), { name: 'UnknownError' })); }, 6000);
      r.onupgradeneeded = () => make(r.result);
      r.onsuccess = () => { clearTimeout(t); if (late) { r.result.close(); return; } r.result.onclose = () => { link = null; }; ok(r.result); };
      r.onerror = () => { clearTimeout(t); no(r.error); };
    }));
    const once = (stores, mode, fn) => open().then(d => new Promise((ok, no) => {
      const t = d.transaction(stores, mode); let out;
      t.oncomplete = () => ok(out && 'result' in out ? out.result : undefined);
      t.onabort = t.onerror = e => no((e.target && e.target.error) || t.error || new Error('storage'));
      out = fn(t);
    }));
    return async (stores, mode, fn) => {
      for (let i = 0; ; i++) {
        try { return await once(stores, mode, fn); }
        catch (e) { if (i > 3 || !/^(InvalidStateError|UnknownError|AbortError)$/.test(e && e.name)) throw e; link = null; await new Promise(ok => setTimeout(ok, 120 * (i + 1))); }
      }
    };
  };
  const fail = e => Object.assign(new Error((e && e.message) || 'storage'), { code: e && e.name === 'QuotaExceededError' ? 'quota_exceeded' : 'unavailable' });
  const main = store(DB, d => { d.createObjectStore('docs'); d.createObjectStore('blobs'); });
  const tx = (stores, mode, fn) => main(stores, mode, fn).catch(e => { throw fail(e); });
  const copy = v => JSON.parse(JSON.stringify(v));
  const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const canon = v => v === undefined ? undefined : JSON.stringify(v, (k, x) => plain(x) ? Object.fromEntries(Object.keys(x).sort().map(n => [n, x[n]])) : x);
  // joins two edited copies of one document; `b` is what both started from. Lists of items with ids are joined item by item.
  const listed = a => Array.isArray(a) && a.every(x => plain(x) && typeof x.id === 'string') && new Set(a.map(x => x.id)).size === a.length;
  function merge(b, l, r, win) {
    const L = canon(l), R = canon(r), B = canon(b);
    if (L === R || (b !== undefined && R === B)) return l;
    if (b !== undefined && L === B) return r;
    const join = (bo, lo, ro, keys) => { const out = []; keys.forEach(k => { const x = bo[k], y = lo[k], z = ro[k];
      const v = y === undefined ? (x !== undefined && canon(z) === canon(x) ? undefined : z) : z === undefined ? (x !== undefined && canon(y) === canon(x) ? undefined : y) : merge(x, y, z, win);
      if (v !== undefined) out.push([k, v]); }); return out; };
    if (plain(l) && plain(r)) return Object.fromEntries(join(plain(b) ? b : {}, l, r, [...new Set([...Object.keys(l), ...Object.keys(r)])]));
    if (listed(l) && listed(r)) {
      const by = a => Object.fromEntries((listed(a) ? a : []).map(x => [x.id, x])), ids = a => (listed(a) ? a : []).map(x => x.id);
      const moved = b === undefined ? win === 'local' : canon(ids(l)) !== canon(ids(b));
      return join(by(b), by(l), by(r), [...new Set(moved ? [...ids(l), ...ids(r)] : [...ids(r), ...ids(l)])]).map(x => x[1]);
    }
    return win === 'local' ? l : r;
  }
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
  const tabs = 'BroadcastChannel' in window ? new BroadcastChannel('giborizia') : null;
  if (tabs) tabs.onmessage = e => { if (typeof e.data === 'string') wrote(e.data); };
  const changed = path => { if (tabs) tabs.postMessage(path || ''); window.dispatchEvent(new Event('gib-write')); };
  const write = (path, fn) => frozen ? Promise.reject(fail()) : tx(['docs'], 'readwrite', t => { fn(t.objectStore('docs')); }).then(() => { changed(path); return wrote(path); });
  // a change arriving from another device: written only if nothing was typed here meanwhile, and kept safe from a save that was already on its way
  const arriving = {}, nap = ms => new Promise(ok => setTimeout(ok, ms));
  async function arrive(path, expect, next) {
    if (frozen) return false;
    let hit = false, was;
    const mark = arriving[path] = { get base() { return was; }, next };
    await tx(['docs'], 'readwrite', t => { const s = t.objectStore('docs'), q = s.get(path); q.onsuccess = () => { was = q.result; if (canon(was) !== expect) return; hit = true; next === undefined ? s.delete(path) : s.put(next, path); }; });
    if (hit) { if (tabs) tabs.postMessage(path); await wrote(path); await nap(120); await wrote(path); }
    if (arriving[path] === mark) delete arriving[path];
    return hit;
  }
  const doc = path => ({
    id: path.split('/').pop(), path,
    get: () => readDoc(path),
    set: v => {
      let c = copy(v); const a = arriving[path];
      if (a && a.base !== undefined && a.next !== undefined) { c = merge(a.base, c, a.next, 'local'); setTimeout(() => wrote(path), 200); }
      return write(path, s => s.put(c, path));
    },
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
      changed();
      return { id };
    },
    delete: id => tx(['blobs'], 'readwrite', t => { t.objectStore('blobs').delete(id); }).then(() => changed())
  };
  const parts = { db: { doc, collection: col }, user: { id: async () => ME }, assets };
  window.claude = { use: async n => { if (parts[n]) await tx(['docs'], 'readonly', () => {}); return parts[n] || null; } };
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator) {
    let reg = null, newer = false; const had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then(r => { reg = r; }).catch(e => console.warn('offline', e));
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) newer = true; });
    // a new version comes in when the app is opened again from the background, never in the middle of typing
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return; const a = document.activeElement;
      if (newer && !(a && /^(INPUT|TEXTAREA)$/.test(a.tagName))) { location.reload(); return; }
      if (reg) reg.update().catch(() => {});
    });
  }

  // ---------- backup file: everything out, everything in ----------
  const b64 = buf => { const u = new Uint8Array(buf); let s = ''; for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode.apply(null, u.subarray(i, i + 32768)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer;
  const all = name => tx([name], 'readonly', t => {
    const got = { result: [] };
    t.objectStore(name).openCursor().onsuccess = e => { const c = e.target.result; if (!c) return; got.result.push([c.key, c.value]); c.continue(); };
    return got;
  });
  window.gibStore = { store, canon, merge, arrive, b64, unb64, docs: () => all('docs'), photoIds: () => tx(['blobs'], 'readonly', t => t.objectStore('blobs').getAllKeys()),
    photo: id => tx(['blobs'], 'readonly', t => t.objectStore('blobs').get(id)), keepPhoto: (id, v) => tx(['blobs'], 'readwrite', t => { t.objectStore('blobs').put(v, id); }), dropPhoto: id => tx(['blobs'], 'readwrite', t => { t.objectStore('blobs').delete(id); }) };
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
    return { docs, base: plain(b.base) ? b.base : {}, blobs: b.blobs.map(x => { if (!/^[A-Za-z0-9_-]{8,64}$/.test(x.id) || !/^image\//.test(x.type)) throw new Error('format'); return [x.id, { type: x.type, buf: unb64(x.data) }]; }) };
  }
  const weightsIn = docs => { const d = (docs.find(([k]) => k === 'data/users/me/despair') || [])[1]; return Object.keys((d && d.weights) || {}).length; };
  const tally = (docs, blobs) => weightsIn(docs) + ' משקלים, ' + docs.filter(([k]) => /\/gym\/log\//.test(k)).length + ' אימונים, ' + blobs.length + ' תמונות';
  const holds = async () => { const docs = await all('docs'), blobs = await gibStore.photoIds(); return { text: tally(docs, blobs), few: weightsIn(docs) < 5 && !blobs.length }; };
  async function importAll(b) {
    const { few } = await holds(); frozen = true;
    try {
      await tx(['docs', 'blobs'], 'readwrite', t => {
        // the file joins what is here and never erases it; on a device that barely started, the file's settings count, but not over a weight typed here
        const d = t.objectStore('docs'), p = t.objectStore('blobs');
        b.docs.forEach(([k, v]) => { const q = d.get(k); q.onsuccess = () => {
          const l = q.result; if (l === undefined) { d.put(v, k); return; }
          // a file can say what an earlier one held, so what changed since then is told apart from what is only older here
          const from = few ? undefined : b.base[k];
          const m = merge(from, l, v, few ? 'remote' : 'local');
          if (from === undefined) ['weights', 'cal', 'w'].forEach(n => { if (plain(l[n]) && plain(v[n])) m[n] = merge(undefined, l[n], v[n], 'local'); });
          d.put(m, k);
        }; });
        b.blobs.forEach(([k, v]) => p.put(v, k));
      });
    } catch (e) { frozen = false; throw e; }
    sessionStorage.setItem('gib-imported', (await holds()).text);
    location.replace(location.pathname);
  }

  // a mouse wheel moves a page in jumps, so it is turned into one soft movement; a trackpad is already soft and is left alone
  function glide() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let el = null, to = 0, pos = 0, last = 0, raf = 0, soft = 0;
    const room = (e, d) => d < 0 ? e.scrollTop > 0 : e.scrollTop + e.clientHeight < e.scrollHeight - 1, root = document.scrollingElement;
    const find = (n, d) => {
      for (let e = n.nodeType === 1 ? n : n.parentElement; e && e !== document.body && e !== root; e = e.parentElement) {
        if (e.scrollHeight <= e.clientHeight + 1) continue; const s = getComputedStyle(e); if (!/auto|scroll/.test(s.overflowY)) continue;
        if (room(e, d)) return e; if (/contain|none/.test(s.overscrollBehaviorY)) return null;
      }
      return getComputedStyle(document.body).overflowY !== 'hidden' && getComputedStyle(root).overflowY !== 'hidden' && room(root, d) ? root : null;
    };
    const step = now => {
      const dt = Math.min(now - last, 50); last = now;
      if (Math.abs(el.scrollTop - pos) > 2) { raf = 0; el = null; return; }  // something else moved it
      pos += (to - pos) * (1 - Math.exp(-dt / 90)); if (Math.abs(to - pos) < .5) pos = to;
      el.scrollTop = pos; if (pos === to) { raf = 0; el = null; return; } raf = requestAnimationFrame(step);
    };
    window.addEventListener('wheel', e => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || !e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const w = e.wheelDeltaY || 0, wheel = e.deltaMode === 1 || (w && w % 120 === 0 && w !== -3 * e.deltaY);
      if (!wheel || e.timeStamp - soft < 200) { if (!wheel) soft = e.timeStamp; if (raf) { cancelAnimationFrame(raf); raf = 0; el = null; } return; }
      const d = Math.sign(e.deltaY) * Math.max(Math.abs(e.deltaMode === 1 ? e.deltaY * 34 : e.deltaY), Math.min(Math.abs(w), 480) * .6), t = el && raf && el.contains(e.target) && room(el, d) ? el : find(e.target, d);
      if (!t) return; e.preventDefault();
      if (t !== el || !raf) { el = t; pos = to = t.scrollTop; }
      to = Math.max(0, Math.min(t.scrollHeight - t.clientHeight, (Math.sign(to - pos) === -Math.sign(d) ? pos : to) + d));
      if (!raf) { last = performance.now(); raf = requestAnimationFrame(step); }
    }, { passive: false });
  }
  // on a computer: a real full screen, remembered for the next entrance, and the browser's own bar in the colour of the background
  function desk() {
    const root = document.documentElement, bs = [...document.querySelectorAll('[data-fs]')], inst = document.getElementById('inBtn'), KEY = 'gib-full';
    const isFull = () => !!(document.fullscreenElement || document.webkitFullscreenElement), go = root.requestFullscreen || root.webkitRequestFullscreen, out = document.exitFullscreen || document.webkitExitFullscreen;
    const want = v => { try { if (v === undefined) return localStorage.getItem(KEY) === '1'; localStorage.setItem(KEY, v ? '1' : '0'); } catch (e) {} };
    const enter = () => { const p = go.call(root); if (p && p.catch) p.catch(() => {}); };
    if (go) {
      const label = () => bs.forEach(b => { const t = isFull() ? 'יציאה ממסך מלא' : 'מסך מלא', s = b.querySelector('span'); if (s) s.textContent = t; else { b.title = t; b.setAttribute('aria-label', t); } });
      bs.forEach(b => { b.hidden = false; b.addEventListener('click', () => { if (isFull()) { want(false); out.call(document); } else { want(true); enter(); } }); });
      ['fullscreenchange', 'webkitfullscreenchange'].forEach(n => document.addEventListener(n, label));
      // it holds in every screen: Escape closes the open screen and not the full one, and after a reload the first click brings it back
      const busy = () => [...document.querySelectorAll('#tasksApp,#schedApp,#journalApp,#monthsApp,#gymApp,#foodApp,.overlay')].some(x => !x.hidden);
      let held = false;
      window.addEventListener('keydown', e => { if (e.key !== 'Escape' || !isFull()) return; held = busy(); if (!held && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) { want(false); out.call(document); } }, true);
      ['fullscreenchange', 'webkitfullscreenchange'].forEach(n => document.addEventListener(n, () => { if (isFull()) { if (navigator.keyboard && navigator.keyboard.lock) navigator.keyboard.lock(['Escape']).catch(() => {}); } else if (!document.hidden && !held && !busy()) want(false); held = false; }));
      document.addEventListener('click', e => { if (want() && !isFull() && !e.target.closest('[data-fs]')) enter(); }, true);
    }
    glide();
    let offer = null;
    window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); offer = e; inst.hidden = false; });
    window.addEventListener('appinstalled', () => { inst.hidden = true; });
    inst.addEventListener('click', () => { if (offer) { offer.prompt(); offer = null; inst.hidden = true; } });
    const meta = document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'theme-color', content: '#0f1317' }));
    const tint = () => { const h = window.GIB_HEN && GIB_HEN.list.find(x => x.id === root.dataset.hen); meta.content = (h && ((root.hasAttribute('data-hen-dark') && h.dm && h.dm.bg) || h.bg)) || '#0f1317'; };
    new MutationObserver(tint).observe(root, { attributes: true, attributeFilter: ['data-hen', 'data-hen-dark'] }); tint();
  }

  document.addEventListener('DOMContentLoaded', () => {
    // the screen underneath is not drawn while another one covers it
    const wrap = document.querySelector('.wrap'), splash = document.getElementById('splash'), apps = ['tasksApp', 'schedApp', 'journalApp', 'monthsApp', 'gymApp'].map(i => document.getElementById(i));
    const cover = () => {
      const app = apps.some(a => !a.hidden), first = !splash.hidden && !splash.classList.contains('out');
      wrap.style.opacity = app || first ? '0' : ''; splash.style.opacity = app ? '0' : '';
    };
    const eye = new MutationObserver(cover); [splash, ...apps].forEach(e => eye.observe(e, { attributes: true, attributeFilter: ['hidden', 'class'] })); cover();
    if (!gibTouch()) desk();
    const $ = id => document.getElementById(id), box = $('bkBox'), say = t => { $('bkNote').textContent = t; }, first = $('bkFirst');
    const look = () => holds().then(h => { $('bkHave').textContent = 'במכשיר הזה יש ' + h.text + '.'; first.hidden = !h.few; }, () => {});
    const close = () => { box.hidden = true; $('bkBtn').focus({ preventScroll: true }); };
    $('bkBtn').addEventListener('click', () => {
      say(''); look(); box.hidden = false; $('bkClose').focus({ preventScroll: true });
      // made ahead, because the share sheet only opens straight from a tap
      prepare();
    });
    let ready = null;
    const prepare = () => {
      ready = null; $('bkOut').disabled = true;
      exportAll().then(f => { ready = f; $('bkOut').disabled = false; }, () => say('לא הצלחתי להכין גיבוי. כדאי לסגור ולפתוח שוב.'));
    };
    look();
    if (loaded) { box.hidden = false; say('הנתונים נטענו. עכשיו יש כאן ' + loaded + '.'); prepare(); }
    $('bkFirstFile').addEventListener('click', () => { $('bkBtn').click(); $('bkFile').click(); });
    $('bkFirstSync').addEventListener('click', () => $('bkBtn').click());
    window.addEventListener('gib-synced', look);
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
    $('bkIn').addEventListener('click', () => $('bkFile').click());
    $('bkFile').addEventListener('change', async e => {
      const f = e.target.files[0]; e.target.value = ''; if (!f) return;
      let b; try { b = parse(await f.text()); } catch (x) { say('זה לא קובץ גיבוי של גיבורציה.'); return; }
      say('טוען…'); importAll(b).catch(() => say('הטעינה לא הצליחה. מה שהיה כאן נשאר.'));
    });
  });
})();
