// オフライン対応用 Service Worker
// ・このサイト自身のファイル：ネットワーク優先（更新がすぐ反映される）、オフライン時はキャッシュ
// ・顔認識ライブラリ/モデル（外部 CDN）：キャッシュ優先（URL にバージョンが入っていて中身が変わらないため）
// 素材を差し替えたら VERSION を上げると古いキャッシュが消えます。
const VERSION = "v5";
const CACHE = `face-ar-${VERSION}`;
const SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./items.json",
  "./manifest.webmanifest",
  "./icons/icon-180.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(SHELL);
    // items.json に書かれた素材画像もまとめてキャッシュ
    try {
      const config = await (await fetch("./items.json", { cache: "no-cache" })).json();
      const srcs = new Set();
      if (config.logo) srcs.add(config.logo);
      for (const item of config.items || []) {
        if (item.thumb) srcs.add(item.thumb);
        for (const l of item.layers || []) {
          if (l.src) srcs.add(l.src);
          for (const v of l.variants || []) srcs.add(v.src);
        }
      }
      await cache.addAll([...srcs]);
    } catch (e) {
      console.warn("素材のキャッシュに失敗", e);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith("face-ar-") && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.protocol !== "https:" && url.protocol !== "http:") return;

  if (url.origin === self.location.origin) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch (e) {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        throw e;
      }
    })());
  } else {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    })());
  }
});
