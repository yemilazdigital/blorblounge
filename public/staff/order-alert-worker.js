self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type:'window',includeUncontrolled:true });
    const visible = pages.find(page => page.visibilityState === 'visible' && new URL(page.url).pathname.startsWith('/staff/'));
    if (visible) visible.postMessage({ type:'order-push' });
    await self.registration.showNotification('BiLORB Team Portal',{
      body:'An order needs your attention. Open the Team Portal to view it.',
      icon:'/bilorb-email-mark.png',tag:'bilorb-order-alert',renotify:true,
      vibrate:[200,100,200],data:{ url:'/staff/' }
    });
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({type:'window',includeUncontrolled:true});
    const portal = pages.find(page => new URL(page.url).pathname.startsWith('/staff/'));
    if (portal) {
      await portal.focus();
      portal.postMessage({type:'order-push'});
    } else await self.clients.openWindow('/staff/');
  })());
});
