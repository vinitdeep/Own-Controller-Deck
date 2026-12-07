// Minimal service worker so Chrome offers "Install app" (fullscreen, home-screen icon).
// Always goes to the network: the deck must reflect the PC live.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
