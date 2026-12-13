self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; }
  catch { data = { body: event.data ? event.data.text() : 'A game has entered the RedZone.' }; }
  const title = data.title || 'NFL RED ZONE';
  const options = {
    body: data.body || 'A game has entered the RedZone.',
    icon: 'https://a.espncdn.com/i/teamlogos/nfl/500/sea.png',
    badge: 'https://a.espncdn.com/i/teamlogos/nfl/500/sea.png',
    tag: data.tag || 'nfl-redzone',
    renotify: true,
    data: { url: data.url || '/' }
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || '/', self.location.origin).href;
  event.waitUntil((async () => {
    const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientsList) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        await client.focus();
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(target);
  })());
});
