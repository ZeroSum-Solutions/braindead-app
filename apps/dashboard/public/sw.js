/* App-shell service worker: caches same-origin HTML/JS/CSS only; never caches /api/, /v1/, auth, or non-GET. */
const VERSION = `zs-shell-${new URL(self.location.href).searchParams.get("v") || "dev"}`;
const PAGES = ["/", "/inbox", "/calendar", "/customers", "/site", "/agents", "/account/settings", "/account/connections", "/account/plan"];
const ASSET = /(?:\/_next\/)?static\/[A-Za-z0-9_\-./~%@]+?\.(?:js|css)(?![A-Za-z0-9])/g;
const SHELL_TYPE = /^(?:text\/html|text\/css|(?:text|application)\/javascript)(?:;|$)/;

const isPrivateRequest = (req, url) =>
  req.method !== "GET" || url.origin !== self.location.origin
  || url.pathname.startsWith("/api/") || url.pathname.startsWith("/v1/") || Boolean(req.headers.get("authorization"));

function isStorable(response) {
  if (!response.ok || response.type !== "basic") return false;
  if (!SHELL_TYPE.test((response.headers.get("content-type") || "").toLowerCase().trim())) return false;
  const control = (response.headers.get("cache-control") || "").toLowerCase();
  return !control.includes("no-store") && !control.includes("private");
}

const assetsIn = (text) => [...new Set([...text.matchAll(ASSET)].map((m) => (m[0].startsWith("/_next/") ? m[0] : `/_next/${m[0]}`)))];

async function put(cache, url) {
  const response = await fetch(url, { cache: "reload", credentials: "same-origin" });
  if (!isStorable(response)) return null;
  await cache.put(url, response.clone());
  return response;
}

async function precache() {
  const cache = await caches.open(VERSION);
  const pages = await Promise.all(PAGES.map((url) => put(cache, url).catch(() => null)));
  if (!pages[0]) throw new Error("The home page could not be cached");
  const assets = new Set((await Promise.all(pages.filter(Boolean).map((r) => r.text()))).flatMap(assetsIn));
  const fetched = await Promise.all([...assets].map((url) => put(cache, url).catch(() => null)));
  const css = await Promise.all(fetched.filter((r) => r && r.url.endsWith(".css")).map((r) => r.text()));
  await Promise.all(css.flatMap(assetsIn).filter((u) => !assets.has(u)).map((u) => put(cache, u).catch(() => null)));
}

const storeCopy = (req, res) => {
  if (!isStorable(res)) return;
  const copy = res.clone();
  caches.open(VERSION).then((cache) => cache.put(req, copy));
};

self.addEventListener("install", (e) => e.waitUntil(precache().then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((names) => Promise.all(names.filter((n) => n.startsWith("zs-shell-") && n !== VERSION).map((n) => caches.delete(n))))
    .then(() => self.clients.claim()),
));
self.addEventListener("fetch", (e) => {
  const { request } = e;
  const url = new URL(request.url);
  if (isPrivateRequest(request, url)) return;
  if (url.pathname.startsWith("/_next/static/")) {
    e.respondWith(caches.open(VERSION).then((c) => c.match(request)).then((hit) => hit || fetch(request).then((res) => {
      storeCopy(request, res);
      return res;
    })));
    return;
  }
  if (request.mode === "navigate") {
    e.respondWith(
      fetch(request).then((res) => { storeCopy(request, res); return res; }).catch(() => caches.open(VERSION)
        .then((c) => c.match(request, { ignoreVary: true }).then((h) => h || c.match("/", { ignoreVary: true })))),
    );
  }
});
