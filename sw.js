const CACHE='aza-market-v5';
const SHELL=['/','/products','/cart','/manifest.webmanifest','/css/app.css?v=5','/js/store.js','/js/jsqr.js','/icons/aza-market.svg','/images/hero-groceries.jpg'];
self.addEventListener('install',event=>{event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',event=>{event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',event=>{
  const req=event.request;const url=new URL(req.url);
  if(req.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/admin')||url.pathname.startsWith('/account')||url.pathname.startsWith('/api')||url.pathname.startsWith('/uploads'))return;
  if(req.mode==='navigate'){event.respondWith(fetch(req).then(res=>{const copy=res.clone();caches.open(CACHE).then(c=>c.put(req,copy));return res}).catch(()=>caches.match(req).then(r=>r||caches.match('/'))));return}
  if(url.pathname.startsWith('/css/')||url.pathname.startsWith('/js/')){event.respondWith(fetch(req).then(res=>{const copy=res.clone();caches.open(CACHE).then(c=>c.put(req,copy));return res}).catch(()=>caches.match(req)));return}
  if(url.pathname.startsWith('/images/')||url.pathname.startsWith('/fonts/')||url.pathname.startsWith('/icons/')){event.respondWith(caches.match(req).then(cached=>cached||fetch(req).then(res=>{const copy=res.clone();caches.open(CACHE).then(c=>c.put(req,copy));return res})))}
});
