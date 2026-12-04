// DIAG DyżurIT – service worker: strona działa bez internetu.
// Pliki strony: najpierw sieć (świeża wersja), awaryjnie kopia. Biblioteki z CDN: z kopii.
// Service worker nie widzi danych użytkownika (IndexedDB) i niczego nie wysyła.
const CACHE_NAME = 'dyzurit-pwa-v5';
const APP_FILES = ['./', './index.html', './app.js', './rules.js', './styles.css', './manifest.json', './icon.svg', './icon-512.png'];
const CDN_FILES = [
    'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
    'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js',
];

self.addEventListener('install', (event) => {
    self.skipWaiting();
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        await cache.addAll(APP_FILES);
        // Biblioteki pobieramy osobno – brak internetu przy instalacji nie blokuje strony
        await Promise.all(CDN_FILES.map((url) => cache.add(new Request(url, { mode: 'cors' })).catch(() => {})));
    })());
});

self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
        await self.clients.claim();
    })());
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.pathname.endsWith('.apk')) return; // duży plik – bez kopii
    if (url.pathname.includes('/instrukcja/')) return; // instrukcja to osobna strona – zawsze prosto z serwera

    if (CDN_FILES.includes(req.url)) {
        event.respondWith(caches.match(req.url).then((hit) => hit || fetch(req).then((res) => {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req.url, copy));
            return res;
        })));
        return;
    }

    if (url.origin !== self.location.origin) return;
    event.respondWith(
        // no-cache: zawsze pytamy serwer o świeżość (304, gdy bez zmian) – po aktualizacji strony nikt nie zostaje na starej wersji
        fetch(req, { cache: 'no-cache' })
            .then((res) => {
                if (res.ok) {
                    const copy = res.clone();
                    caches.open(CACHE_NAME).then((c) => c.put(req, copy));
                }
                return res;
            })
            .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || caches.match('./index.html')))
    );
});
