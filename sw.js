// Offline shell for Por comer. The restaurant data itself is cached by the page in localStorage.
const C = "porcomer-v4";
const SHELL = ["/", "/maplibre-gl.js", "/maplibre-gl.css", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(C).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET") return;
  if (url.origin === location.origin) {
    if (req.mode === "navigate") {
      e.respondWith(fetch(req).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put("/", cp)); return r; }).catch(() => caches.match("/")));
      return;
    }
    if (url.pathname.startsWith("/api/")) return;
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put(req, cp)); return r; })));
    return;
  }
  if (/^tiles\.openfreemap\.org$/.test(url.hostname)) {
    e.respondWith(caches.open("porcomer-tiles").then(c => c.match(req).then(hit => hit || fetch(req).then(r => { if (r.ok || r.type === "opaque") c.put(req, r.clone()); return r; }))));
  }
});
