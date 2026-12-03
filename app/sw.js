// OBILI – service worker להתראות בלבד (בלי שמירת קבצים במטמון, כדי שעדכונים יגיעו מיד)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (er) { d = { title: 'OBILI', body: e.data ? e.data.text() : '' }; }
  const jobs = [self.registration.showNotification(d.title || 'OBILI', {
    body: d.body || '', icon: './icon-192.png', badge: './icon-192.png', tag: d.tag, data: { url: d.url || './' }, dir: 'rtl', lang: 'he'
  })];
  // תג אדום על האייקון: מספר השוברים שפגים בתוך שבועיים
  if ('setAppBadge' in self.navigator) jobs.push(d.badge > 0 ? self.navigator.setAppBadge(d.badge) : self.navigator.clearAppBadge());
  e.waitUntil(Promise.all(jobs).catch(() => {}));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
