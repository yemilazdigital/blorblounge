const OFFLINE_CACHE = 'bilorb-staff-shell-20261220-compact-dashboard';
const SHELL = [
  '/staff/','/app.js?v=20261220-compact-dashboard','/config.js','/staff/offline-sales.js',
  '/style.css?v=20261211-pos-laptop','/staff.css?v=20261220-compact-dashboard',
  '/bilorb-mark.svg','/bilorb-wordmark.svg','/bilorb-email-mark.png','/staff/manifest.webmanifest'
];
const shellPaths = new Set(SHELL.map(path => new URL(path,self.location.origin).pathname));
self.addEventListener('install',event=>{
  event.waitUntil(caches.open(OFFLINE_CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    for(const key of await caches.keys()) {
      if(key.startsWith('bilorb-staff-shell-')&&key!==OFFLINE_CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch',event=>{
  const url=new URL(event.request.url);
  if(event.request.method!=='GET'||url.origin!==self.location.origin) return;
  const staffNavigation=event.request.mode==='navigate'&&url.pathname==='/staff/';
  if(!staffNavigation&&!shellPaths.has(url.pathname)) return;
  event.respondWith((async()=>{
    const cache=await caches.open(OFFLINE_CACHE);
    const key=staffNavigation?'/staff/':event.request;
    try {
      const response=await fetch(event.request);
      if(response.ok) { await cache.put(key,response.clone()).catch(()=>{}); return response; }
      return response.status>=500 ? (await cache.match(key))||response : response;
    } catch(error) {
      const saved=await cache.match(key);
      if(saved) return saved;
      throw error;
    }
  })());
});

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
