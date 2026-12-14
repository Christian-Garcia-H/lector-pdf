/**
 * sw.js — Service Worker para funcionamiento completo sin internet (excepto la IA).
 *
 * Estrategia:
 * - Precarga el cascarón de la aplicación y los archivos fijos de PDF.js.
 * - Cache-first para recursos estáticos locales, PDF.js CDN y fuentes de Google.
 * - Nunca cachea llamadas a la API de Google Gemini (generativelanguage.googleapis.com).
 */

const VERSION_CACHE = 'folio-tecnico-v2';

const RECURSOS_LOCALES = [
  './',
  './index.html',
  './manifest.json',
  './app.js',
  './assets/icon.svg',
  './styles/tokens.css',
  './styles/base.css',
  './styles/components.css',
  './styles/biblioteca.css',
  './styles/lector.css',
  './styles/estudio.css',
  './core/bus.js',
  './core/errores.js',
  './core/notificaciones.js',
  './core/iconos.js',
  './core/pdf-servicio.js',
  './core/nucleo.js',
  './modules/almacenamiento/index.js',
  './modules/biblioteca/index.js',
  './modules/lector/index.js',
  './modules/lector/reflow.js',
  './modules/notas/index.js',
  './modules/estudio/index.js',
  './modules/ia/proveedor-gemini.js',
  './modules/ia/index.js',
  './modules/ajustes/index.js'
];

const RECURSOS_PDFJS = [
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs',
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION_CACHE).then(async (cache) => {
      await cache.addAll(RECURSOS_LOCALES);
      // Cachear PDF.js en segundo plano sin bloquear la instalación si falla la red
      for (const url of RECURSOS_PDFJS) {
        try {
          const resp = await fetch(url, { mode: 'cors' });
          if (resp.ok) await cache.put(url, resp);
        } catch {
          // Se cacheará al primer uso con red
        }
      }
      self.skipWaiting();
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((claves) =>
      Promise.all(
        claves
          .filter((k) => k !== VERSION_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Nunca interceptar ni cachear peticiones a la API de IA
  if (url.hostname.includes('generativelanguage.googleapis.com')) {
    return;
  }

  const esLocal = url.origin === self.location.origin;
  const esCdnCacheable =
    url.hostname === 'cdn.jsdelivr.net' ||
    url.hostname === 'fonts.googleapis.com' ||
    url.hostname === 'fonts.gstatic.com';

  if (!esLocal && !esCdnCacheable) return;

  event.respondWith(
    caches.match(req).then((cacheada) => {
      if (cacheada) return cacheada;
      return fetch(req).then((resp) => {
        if (resp && (resp.ok || resp.type === 'opaque')) {
          const copia = resp.clone();
          caches.open(VERSION_CACHE).then((cache) => cache.put(req, copia));
        }
        return resp;
      });
    })
  );
});
