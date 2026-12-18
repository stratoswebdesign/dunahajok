/**
 * THE SITE'S SERVICE WORKER — 2026-12-14.
 *
 * WHY THERE IS ONE. GitHub Pages sends every file with `cache-control: max-age=600` and the headers cannot be set.
 * Ten minutes after a visit the browser asks again for every script, style, font and picture, and may by then have
 * dropped the 6.8 MB of boat models from its own cache. This worker keeps its own copy of what does not change, so a
 * return visit starts from the disk. On a host with proper headers it is harmless: it only holds what that host
 * would let the browser hold anyway.
 *
 * WHAT IT MUST NEVER DO is show an old or a broken site. So the rules are narrow, and everything not named below
 * goes to the network exactly as if this file did not exist (the handler returns without answering):
 *
 *   never touched   page navigations and every HTML document; the router's payloads (`?_rsc=`, `.txt`); anything
 *                   that is not a GET; another origin; a Range request (video); a request the page itself marked
 *                   no-store / reload / no-cache; `/_next/image`; everything outside the folders below.
 *                   A new deploy's pages are therefore seen at once, always.
 *
 *   /_next/static/  CACHE FIRST. Next names these files by a hash of their content (and its manifests by the build's
 *                   id): a name never gets new bytes, so the copy cannot be stale.
 *
 *   /models/        FRESH IF THE SERVER ANSWERS, ELSE THE COPY. The models' names do NOT change when their bytes do,
 *                   and the scripts are written for one particular model: new scripts over an old model is a boat
 *                   with the wrong materials. So the copy is used only after the server has confirmed it — one
 *                   conditional request per file, answered `304` with no body (one round trip, about 0.1 kB) — and a
 *                   changed file is read from the network and replaces the copy. If the server has not answered
 *                   within MODEL_PATIENCE_MS, or the line is down, the copy is shown and the answer, when it comes,
 *                   replaces it for the next visit (stale-while-revalidate). MODEL_PATIENCE_MS = 0 is plain
 *                   stale-while-revalidate.
 *
 *   /media/ /brand/ and fonts outside /_next/static/
 *                   STALE WHILE REVALIDATE. The copy at once; a conditional request behind it; a changed file
 *                   replaces the copy and is seen on the next visit. A photograph one visit late harms nothing.
 *
 * Only a complete `200` from this origin that is not HTML is ever stored (so never an error page, a redirect, a
 * partial answer or an opaque one). Both caches are bounded by count and by age. Any failure inside the handler ends
 * in a plain `fetch(event.request)`.
 *
 * WHERE IT LIVES. The same file works at `/dunahajok/sw.js` and, when the site moves to its own domain, at `/sw.js`:
 * it reads its mount from its own registration and names its caches after it (Cache Storage is per origin, and
 * `stratoswebdesign.github.io` is shared with other sites).
 *
 * THE FIRST VISIT. A page that loaded before this worker existed made its requests without it. The page then names
 * what it loaded, and goes on naming files as they arrive (`warm`, from `src/components/perf/ServiceWorker.tsx`),
 * and the worker copies those files out of the browser's HTTP cache (`only-if-cached`: never a second download),
 * so the first return visit is already served from here.
 *
 * A FIXED WORKER TAKES OVER AT ONCE: `skipWaiting` on install, `clients.claim` on activate, older versions' caches
 * deleted. TO SWITCH IT OFF EVERYWHERE, see `sw-off.js.txt` beside this file.
 */

/** Raise to throw away every cache this worker has made (a changed rule that makes old entries wrong). */
const VERSION = "1";

/** How long a visitor may wait for the server to confirm a model before the stored copy is shown, ms. */
const MODEL_PATIENCE_MS = 1500;

/** "/dunahajok/" on GitHub Pages, "/" on the site's own domain. */
const SCOPE = new URL(self.registration.scope).pathname;
const PREFIX = `duna-hajok|${SCOPE}|`;
const STATIC = `${PREFIX}v${VERSION}|static`;
const ASSETS = `${PREFIX}v${VERSION}|assets`;

/* One build's /_next/static is about 120 files and the site has about 180 photographs: room for three builds and
   for the photographs twice over. Whatever the count, nothing is kept longer than `days`. */
const LIMITS = {
  [STATIC]: { entries: 400, days: 60 },
  [ASSETS]: { entries: 500, days: 60 },
};

/** A photograph already asked about this recently is not asked about again, ms. */
const ASK_AGAIN_MS = 5000;

const DAY = 864e5;
/* the key is the URL alone: the host's `Vary: Accept-Encoding` says nothing a script can see */
const MATCH = { ignoreVary: true };
const FONT = /\.(?:woff2?|ttf|otf)$/i;
/* never a document or the router's data, whatever folder it is in */
const NEVER = /\.(?:html?|txt|json|xml|webmanifest|map)$/i;

/**
 * Which rule a request falls under: "static", "model", "asset", or null for "not ours".
 * Everything is decided from the request alone, so the same function sorts the page's `warm` list.
 */
function ruleFor(request) {
  if (request.method !== "GET") return null;
  if (request.mode === "navigate") return null;
  if (request.destination === "document" || request.destination === "iframe" || request.destination === "frame") return null;
  if (request.destination === "video" || request.destination === "audio" || request.destination === "track") return null;
  if (request.headers.has("range")) return null;
  if (request.headers.has("rsc") || request.headers.has("next-router-prefetch")) return null;
  /* the page asked for the network itself (a Firefox reload does this for every file) */
  if (request.cache !== "default" && request.cache !== "force-cache") return null;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (!url.pathname.startsWith(SCOPE)) return null;
  if (url.searchParams.has("_rsc")) return null;

  const path = url.pathname.slice(SCOPE.length);
  if (NEVER.test(path)) return null;
  /* a query on a static file is a development server's cache-buster, or a host's own versioning: leave it alone */
  if (path.startsWith("_next/static/")) return url.search ? null : "static";
  if (path.startsWith("_next/")) return null;
  if (path.startsWith("models/")) return "model";
  if (path.startsWith("media/") || path.startsWith("brand/") || FONT.test(path)) return "asset";
  return null;
}

/** Only a whole, same-origin, non-HTML 200 is worth keeping. */
function keepable(response) {
  if (!response || response.status !== 200 || response.type !== "basic" || response.redirected) return false;
  if (/text\/html/i.test(response.headers.get("content-type") || "")) return false;
  if (/no-store/i.test(response.headers.get("cache-control") || "")) return false;
  return true;
}

/** stores per cache in this worker's life: the bounds are re-applied on the first and on every fiftieth */
const stores = {};

/** Oldest out: first whatever is past its age, then whatever is over the count (keys come oldest first). */
async function trim(name) {
  const limit = LIMITS[name];
  const cache = await caches.open(name);
  const keys = await cache.keys();
  const now = Date.now();
  const live = [];
  for (const key of keys) {
    const held = await cache.match(key, MATCH);
    const at = held ? Date.parse(held.headers.get("date") || "") : NaN;
    if (!held || (at && now - at > limit.days * DAY)) await cache.delete(key);
    else live.push(key);
  }
  for (const key of live.slice(0, Math.max(0, live.length - limit.entries))) await cache.delete(key);
}

/** Put a copy away. A full disk or a broken body only means the next visit asks the network again. */
async function store(name, url, response) {
  try {
    const cache = await caches.open(name);
    await cache.put(url, response);
    stores[name] = (stores[name] || 0) + 1;
    if (stores[name] % 50 === 1) await trim(name);
  } catch {
    /* nothing kept */
  }
}

function drop(response) {
  try {
    if (response && response.body) response.body.cancel();
  } catch {
    /* already read */
  }
}

/** The network's answer for a file that is not held yet, kept on its way to the page. */
async function fetchAndKeep(event, name) {
  const response = await fetch(event.request);
  if (keepable(response)) event.waitUntil(store(name, event.request.url, response.clone()));
  return response;
}

/** /_next/static/: the copy if there is one. */
async function fromStatic(event) {
  const cache = await caches.open(STATIC);
  const held = await cache.match(event.request.url, MATCH);
  return held || fetchAndKeep(event, STATIC);
}

/**
 * Ask the server whether `held` is still what it has. Answers 304 (it is), 200 (here is the new one), or whatever
 * else the server says. The validators are our own, so the browser's HTTP cache is not in between (`no-store`).
 * A copy with no validator is only re-read once a day: without one the question costs the whole file.
 */
function ask(url, held) {
  const etag = held.headers.get("etag");
  const modified = held.headers.get("last-modified");
  if (!etag && !modified) {
    const at = Date.parse(held.headers.get("date") || "");
    if (at && Date.now() - at < DAY) return Promise.resolve(new Response(null, { status: 304 }));
  }
  const headers = {};
  if (etag) headers["If-None-Match"] = etag;
  else if (modified) headers["If-Modified-Since"] = modified;
  return fetch(url, { headers, cache: "no-store", credentials: "same-origin" });
}

/** The same file under the same tag: a server that ignored the condition and sent it all again. */
function unchanged(answer, held) {
  if (answer.status === 304) return true;
  const etag = held.headers.get("etag");
  return answer.status === 200 && !!etag && answer.headers.get("etag") === etag;
}

/** Take an answer that came too late for the page: a changed file replaces the copy. */
async function settle(url, held, answer) {
  if (unchanged(answer, held) || !keepable(answer)) return drop(answer);
  await store(ASSETS, url, answer);
}

/* A page often asks for one picture twice in the same moment (a preload and its <img>, a list and its preview): the
   server is asked once. Memory only: a worker that has been stopped and started again asks again. */
const asked = new Map();
function askedJustNow(url) {
  const now = Date.now();
  const at = asked.get(url);
  if (at && now - at < ASK_AGAIN_MS) return true;
  if (asked.size > 1000) asked.clear();
  asked.set(url, now);
  return false;
}

/** /media/, /brand/, fonts: the copy now, the server's word for next time. */
async function staleWhileRevalidate(event) {
  const url = event.request.url;
  const cache = await caches.open(ASSETS);
  const held = await cache.match(url, MATCH);
  if (!held) return fetchAndKeep(event, ASSETS);
  if (!askedJustNow(url)) event.waitUntil(ask(url, held).then((answer) => settle(url, held, answer)).catch(() => {}));
  return held;
}

/** /models/: the copy once the server has confirmed it; the new file if it has changed; the copy if nobody answers. */
async function freshOrStale(event) {
  const url = event.request.url;
  const cache = await caches.open(ASSETS);
  const held = await cache.match(url, MATCH);
  if (!held) return fetchAndKeep(event, ASSETS);

  const question = ask(url, held);
  const first = await Promise.race([
    question.then((answer) => ({ answer }), () => ({ down: true })),
    new Promise((resolve) => setTimeout(() => resolve({ late: true }), MODEL_PATIENCE_MS)),
  ]);
  if (first.late) {
    event.waitUntil(question.then((answer) => settle(url, held, answer)).catch(() => {}));
    return held;
  }
  if (first.down) return held;
  const answer = first.answer;
  if (unchanged(answer, held)) {
    drop(answer);
    return held;
  }
  if (keepable(answer)) {
    event.waitUntil(store(ASSETS, url, answer.clone()));
    return answer;
  }
  /* a 404 or a 5xx for a file we hold (a deploy half way): the copy is the better answer */
  drop(answer);
  return held;
}

const HANDLERS = { static: fromStatic, model: freshOrStale, asset: staleWhileRevalidate };

/**
 * Caches made by any other version of this worker: deleted. When a version activates, and once more in each life
 * of the worker: the version being replaced may still be finishing a request, and re-opens its own cache after the
 * new one has cleared up.
 */
async function sweep() {
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => n.startsWith(PREFIX) && n !== STATIC && n !== ASSETS).map((n) => caches.delete(n)));
  } catch {
    /* they are never read; the next life tries again */
  }
}
let swept = false;

self.addEventListener("install", (event) => {
  /* Chrome: page navigations do not even wake this worker (the others reach the same end through `ruleFor`). */
  try {
    const routed = event.addRoutes && event.addRoutes([{ condition: { requestMode: "navigate" }, source: "network" }]);
    if (routed && routed.catch) routed.catch(() => {});
  } catch {
    /* no static routing here */
  }
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await sweep();
      try {
        await self.clients.claim();
      } catch {
        /* the next navigation is controlled anyway */
      }
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  let rule = null;
  try {
    rule = ruleFor(event.request);
  } catch {
    rule = null;
  }
  if (!rule) return;
  if (!swept) {
    swept = true;
    event.waitUntil(sweep());
  }
  event.respondWith(
    (async () => {
      try {
        return await HANDLERS[rule](event);
      } catch {
        return fetch(event.request);
      }
    })(),
  );
});

/**
 * `{ type: "warm", urls }` from a page that loaded before this worker controlled it: copy what it loaded out of the
 * browser's HTTP cache. `only-if-cached` never goes to the network, so a file the browser no longer has is simply
 * skipped. The list is not trusted: each URL is sorted by the same `ruleFor`, and only those rules' files are read.
 */
async function warm(urls) {
  for (const raw of urls) {
    try {
      if (typeof raw !== "string") continue;
      const rule = ruleFor(new Request(raw));
      if (!rule) continue;
      const name = rule === "static" ? STATIC : ASSETS;
      const cache = await caches.open(name);
      if (await cache.match(raw, MATCH)) continue;
      const response = await fetch(raw, { mode: "same-origin", cache: "only-if-cached" });
      if (keepable(response)) await cache.put(raw, response);
      else drop(response);
    } catch {
      /* not in the HTTP cache any more: a later visit brings it */
    }
  }
  for (const name of [STATIC, ASSETS]) {
    try {
      await trim(name);
    } catch {
      /* next time */
    }
  }
}

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "warm" || !Array.isArray(data.urls)) return;
  event.waitUntil(warm(data.urls.slice(0, 400)));
});
