/* Service worker: la app funciona sin conexión tras la primera visita */
const VERSION = 'slk-v3';
const SHELL = 'shell-' + VERSION;
const PHOTOS = 'photos-v1';      // las fotos no cambian: se conserva entre versiones
const RUNTIME = 'runtime-v1';    // fuentes, librería del QR, tiempo y cambio de moneda
const CORE = ['./', './index.html', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];
const NET_WAIT = 3500;           // con cobertura mala no esperamos más: se abre la guardada

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(SHELL)
      .then(c => Promise.all(CORE.map(u => fetch(u, {cache: 'reload'}).then(r => r.ok ? putClean(c, u, r) : null).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys.filter(k => k.startsWith('shell-') && k !== SHELL).map(k => caches.delete(k))
    )).then(() => self.clients.claim())
  );
});

// Safari no acepta respuestas que vienen de una redirección: se copian limpias
function clean(r){
  if (!r || !r.redirected) return r;
  return r.blob().then(b => new Response(b, {status: r.status, statusText: r.statusText, headers: r.headers}));
}
async function putClean(cache, key, r){ const c = await clean(r); if (c) await cache.put(key, c); }
// fetch con tiempo máximo: si la red tarda, se rinde y se usa lo guardado
function fetchT(req, ms){
  return new Promise((ok, ko) => {
    const t = setTimeout(() => ko(new Error('timeout')), ms);
    fetch(req).then(r => { clearTimeout(t); ok(r); }, err => { clearTimeout(t); ko(err); });
  });
}
async function shell(){
  const c = await caches.open(SHELL);
  return (await c.match('./index.html', {ignoreSearch: true})) || (await c.match('./', {ignoreSearch: true}))
      || (await caches.match('./index.html', {ignoreSearch: true}));
}

const isPhoto = u => u.hostname === 'upload.wikimedia.org' || u.hostname === 'commons.wikimedia.org';
const isFont = u => u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com' || u.hostname === 'cdnjs.cloudflare.com';
const isApi = u => u.hostname === 'api.open-meteo.com' || u.hostname === 'open.er-api.com';

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const inScope = url.origin === location.origin && url.pathname.startsWith(new URL('./', location).pathname);

  // Página: red con tiempo máximo (para recibir novedades); si no llega, la guardada
  if (req.mode === 'navigate' || (inScope && /\/(index\.html)?$/.test(url.pathname))) {
    const net = fetch(req).then(async r => {
      if (r && r.ok) { const c = await caches.open(SHELL); await putClean(c, './index.html', r.clone()); }
      return r;
    });
    e.waitUntil(net.catch(() => null));   // aunque se sirva la guardada, se actualiza en segundo plano
    e.respondWith((async () => {
      try {
        const r = await Promise.race([net, new Promise((_, ko) => setTimeout(() => ko(new Error('timeout')), NET_WAIT))]);
        if (r && r.ok) return clean(r);
        throw new Error('bad');
      } catch (err) {
        const cached = await shell();
        if (cached) return cached;
        return net.then(clean);          // no hay copia: esperamos a la red
      }
    })());
    return;
  }
  // Resto de archivos propios: primero caché
  if (url.origin === location.origin) {
    e.respondWith(caches.match(req, {ignoreSearch: true}).then(r => r || fetch(req)));
    return;
  }
  // Fotos, fuentes y librerías: primero caché; si no, red (con tiempo máximo) y se guarda
  if (isPhoto(url) || isFont(url)) {
    const bucket = isPhoto(url) ? PHOTOS : RUNTIME;
    e.respondWith(
      caches.open(bucket).then(c => c.match(req).then(hit => hit || fetchT(req, 8000).then(r => {
        if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone());
        return r;
      })))
    );
    return;
  }
  // Tiempo y cambio: red con tiempo máximo; si falla, el último dato guardado
  if (isApi(url)) {
    e.respondWith(
      fetchT(req, 5000).then(r => { const copy = r.clone(); caches.open(RUNTIME).then(c => c.put(req, copy)); return r; })
        .catch(() => caches.open(RUNTIME).then(c => c.match(req)).then(r => r || Response.error()))
    );
  }
});

self.addEventListener('message', e => {
  const d = e.data || {};
  const client = e.source;
  // La página pregunta si está guardada de verdad
  if (d.type === 'status') {
    e.waitUntil(shell().then(r => client && client.postMessage({type: 'status', shell: !!r, version: VERSION})));
    return;
  }
  if (d.type !== 'precache-photos') return;
  // La página pide descargar todas las fotos de golpe y recibe el progreso
  e.waitUntil(caches.open(PHOTOS).then(async c => {
    let done = 0, ok = 0;
    const total = d.items.length;
    const step = async it => {
      let got = await c.match(it.primary) || (it.fallback && await c.match(it.fallback));
      if (!got) {
        try {
          const r = await fetchT(new Request(it.primary, {mode: 'cors'}), 15000);
          if (r.ok) { await c.put(it.primary, r); got = true; }
        } catch (err) {}
        if (!got && it.fallback) {
          try {
            const r2 = await fetchT(new Request(it.fallback, {mode: 'no-cors'}), 15000);
            if (r2 && (r2.ok || r2.type === 'opaque')) { await c.put(it.fallback, r2); got = true; }
          } catch (err) {}
        }
      }
      done++; if (got) ok++;
      client && client.postMessage({type: 'precache-progress', done, ok, total});
    };
    // de 4 en 4 para no saturar
    const queue = d.items.slice();
    await Promise.all(Array.from({length: 4}, async () => { while (queue.length) await step(queue.shift()); }));
  }));
});
