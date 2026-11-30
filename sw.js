// 學習遊戲屋的離線功能：網頁本身「先上網拿最新版，沒網路就用上次存的」；
// 字型、描字資料、Firebase 程式「先用存好的，背景再更新」。雲端資料庫的連線不經過這裡。
const VER = 'gh-v3';
const CORE = ['./', 'index.html', 'cloud.js', 'firebase-config.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png', 'icons/favicon-32.png', 'lib/qrcode.js'];
const STATIC_HOSTS = ['www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com', 'cdnjs.cloudflare.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VER).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== VER).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

async function networkFirst(req){
  const c = await caches.open(VER);
  try{
    const res = await fetch(req);
    if(res && res.ok) c.put(req, res.clone());
    return res;
  }catch(err){
    const hit = await c.match(req, {ignoreSearch: true}) || (req.mode === 'navigate' ? await c.match('index.html') : null);
    if(hit) return hit;
    throw err;
  }
}
async function cacheFirst(req, refresh){
  const c = await caches.open(VER);
  const hit = await c.match(req);
  const net = fetch(req).then(res => { if(res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()); return res; }).catch(() => null);
  if(hit){ if(refresh) net; return hit; }
  const res = await net;
  if(res) return res;
  return new Response('', {status: 504});
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if(req.method !== 'GET') return;
  const url = new URL(req.url);
  if(url.origin === self.location.origin){
    if(url.pathname.includes('/hz/')) return e.respondWith(cacheFirst(req, false));   // 描字資料不會變
    return e.respondWith(networkFirst(req));
  }
  if(STATIC_HOSTS.includes(url.hostname)) return e.respondWith(cacheFirst(req, true));
});
