// Minimal service worker (registered by src/notify.ts). It exists for two things only:
//  - phones (Android Chrome, iOS home-screen app) can show notifications only through a service worker;
//  - a tap on a notification focuses the app and opens that chat.
// It deliberately has NO fetch handler: nothing is cached, every request (above all /api) goes to the network as usual.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find(w => 'focus' in w);
    if (win) {
      await win.focus();
      if (url) win.postMessage({ type: 'open', url });
      return;
    }
    if (self.clients.openWindow) await self.clients.openWindow(url || '/');
  })());
});
