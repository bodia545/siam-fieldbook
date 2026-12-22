/* Field Book service worker: keeps the app AND downloaded multi-GB job files
   working seamlessly with no signal via OPFS + IndexedDB chunks (206 Range). */
const V = 'fb-shell-v21';
const SHELL = ['./', 'index.html', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'favicon-32.png', 'icons3d.webp', 'parts3d.webp'];
const LIB = ['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js',
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js'];
const RUNTIME = 'fb-runtime-v1';

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(V);
    await c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })));
    for (const u of LIB) { try { await c.add(u); } catch (_) {} }
  })());
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('fb-') && k !== V && k !== RUNTIME) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

const wait = ms => new Promise(r => setTimeout(r, ms));

function openFbDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('fieldbook', 2);
    r.onupgradeneeded = () => {
      const d = r.result;
      ['kv', 'photos', 'files', 'file_chunks'].forEach(s => { if (!d.objectStoreNames.contains(s)) d.createObjectStore(s); });
      if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id', autoIncrement: true });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function idbGet(s, k) {
  const d = await openFbDb();
  return new Promise((res, rej) => {
    const t = d.transaction(s, 'readonly'), q = t.objectStore(s).get(k);
    t.oncomplete = () => res(q.result);
    t.onerror = t.onabort = () => rej(t.error);
  });
}

async function readChunkRange(meta, start, end) {
  const csz = meta.chunkSize || 4194304, c0 = Math.floor(start / csz), c1 = Math.floor(end / csz), slices = [];
  for (let i = c0; i <= c1; i++) {
    const raw = await idbGet('file_chunks', `${meta.key}#${i}`);
    if (!raw) throw new Error('Missing chunk ' + i);
    const b = raw instanceof Uint8Array ? raw : new Uint8Array(raw), cs = i * csz;
    slices.push(b.subarray(Math.max(0, start - cs), Math.min(b.byteLength, end - cs + 1)));
  }
  return new Blob(slices, { type: meta.mime || 'application/octet-stream' });
}

async function serveOfflineFile(req, fileKey) {
  let meta;
  try { meta = await idbGet('files', fileKey); } catch (_) {}
  if (!meta) return new Response('<h1>Offline file not saved on phone</h1><p>Open Field Book with signal and tap <b>Download job to phone</b>.</p>', { status: 404, headers: { 'Content-Type': 'text/html' } });
  const mime = meta.mime || 'application/octet-stream', total = meta.size || 0, rng = req.headers.get('Range');
  let opfsFile = null;
  if (meta.storage === 'opfs' && navigator.storage && navigator.storage.getDirectory) {
    try { opfsFile = await (await (await navigator.storage.getDirectory()).getFileHandle(meta.opfsName)).getFile(); } catch (_) {}
  }
  const realSize = opfsFile ? opfsFile.size : total;
  if (rng && realSize > 0) {
    const m = /bytes=(\d*)-(\d*)/.exec(rng);
    if (m) {
      const start = m[1] === '' ? Math.max(0, realSize - Number(m[2])) : Number(m[1]);
      const end = m[2] === '' ? realSize - 1 : Math.min(Number(m[2]), realSize - 1);
      if (start > end || start >= realSize) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${realSize}` } });
      const body = opfsFile ? opfsFile.slice(start, end + 1, mime) : await readChunkRange(meta, start, end);
      return new Response(body, { status: 206, headers: { 'Content-Type': mime, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${realSize}`, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' } });
    }
  }
  if (opfsFile) return new Response(opfsFile, { status: 200, headers: { 'Content-Type': mime, 'Content-Length': String(opfsFile.size), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' } });
  let cur = 0; const count = meta.chunkCount || 0;
  const stream = new ReadableStream({
    async pull(ctrl) {
      if (cur >= count) { ctrl.close(); return; }
      try {
        const raw = await idbGet('file_chunks', `${meta.key}#${cur++}`);
        if (!raw) { ctrl.error(new Error('Missing offline chunk')); return; }
        ctrl.enqueue(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
      } catch (err) { ctrl.error(err); }
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': mime, ...(realSize ? { 'Content-Length': String(realSize) } : {}), 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' } });
}

async function networkFirst(req, key) {
  const c = await caches.open(V);
  const net = fetch(key === 'index.html' ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin' }) : new Request(req, { cache: 'no-cache' }))
    .then(res => { if (res && res.ok) c.put(key, res.clone()); return res; });
  const saved = c.match(key, { ignoreSearch: true }).then(m => m || (key === 'index.html' ? c.match('./') : undefined));
  try {
    const first = await Promise.race([net, wait(4000).then(() => 'slow')]);
    if (first !== 'slow') return first;
    return (await saved) || (await net);
  } catch (_) {
    const m = await saved;
    if (m) return m;
    return new Response('<h1>No signal</h1><p>Open Field Book once with signal so it can save itself on this phone.</p>', { status: 503, headers: { 'Content-Type': 'text/html' } });
  }
}

async function cacheFirst(req) {
  const hit = await caches.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) (await caches.open(RUNTIME)).put(req, res.clone());
    return res;
  } catch (_) { return Response.error(); }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.hostname.endsWith('supabase.co')) return;
  if (u.origin === location.origin) {
    const scope = new URL(self.registration.scope).pathname;
    const rel = (u.pathname.startsWith(scope) ? u.pathname.slice(scope.length) : u.pathname) || './';
    if (rel.startsWith('offline-file/')) {
      const fk = decodeURIComponent(rel.slice('offline-file/'.length).split('/')[0]);
      e.respondWith(serveOfflineFile(req, fk));
      return;
    }
    if (req.mode === 'navigate') { e.respondWith(networkFirst(req, 'index.html')); return; }
    e.respondWith(networkFirst(req, rel === 'index.html' || rel === './' ? 'index.html' : rel));
    return;
  }
  if (/(^|\.)cdn\.jsdelivr\.net$|(^|\.)cdnjs\.cloudflare\.com$|^fonts\.googleapis\.com$|^fonts\.gstatic\.com$|^i\.ytimg\.com$/.test(u.hostname)) {
    e.respondWith(cacheFirst(req));
  }
});
