/**
 * The Worker's replacement: one Node process serving the built app, the
 * `/api` proxy, the `/s` share head and `/health`, with the room relay
 * mounted beside it by `main.ts`.
 *
 * The Worker's three platform pieces land here as the #11 research decided:
 * the edge cache becomes in-process `lru-cache` instances under the existing
 * synthetic keys and TTLs; the rate-limit binding becomes in-process
 * `rate-limiter-flexible` memory limiters, one atomic `consume` per charge
 * (BUDGETS says which request draws on which); HTMLRewriter becomes string
 * substitution against the built `index.html`, read once at boot with its
 * anchors verified so a drifted document fails the deploy instead of
 * silently un-unfurling shares.
 *
 * Two #7 corrections live in this file rather than in any manifest: the
 * limiter keys on the address `clientIp` trusts rather than on any header a
 * client can write, and `/health` reports the running image tag, which is
 * what the probes and the "which tag is actually live" check both read.
 */
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, normalize, sep } from "node:path";
import { LRUCache } from "lru-cache";
import { RateLimiterMemory, RateLimiterRes } from "rate-limiter-flexible";
import {
  handleApiRequest,
  isochroneCacheKey,
  isochroneQueryCost,
  locateCacheKey,
  routeCacheKey,
  weatherCacheKey,
  LADDER_DROPPED_HEADER,
  WEATHER_REFRESH_SECONDS,
  type ProxyEnv,
} from "./proxy.ts";
import { readJson, type Json } from "../src/lib/json.ts";
import { shareCacheKey, shareMeta } from "./share-meta.ts";
import { injectMeta, missingAnchors } from "./inject-meta.ts";
import { SHARE_PATH } from "../src/app/share.ts";

/**
 * Cache lifetimes, carried over from the Worker verbatim — the reasoning
 * lives with each number in `worker/index.ts` and did not change by moving
 * processes: a ladder outlives a day, a route a week, an anchor a month, a
 * rendered share an hour, and weather exactly its refresh window.
 */
const ISOCHRONE_CACHE_SECONDS = 86_400;
const ROUTE_CACHE_SECONDS = 7 * 86_400;
const LOCATE_CACHE_SECONDS = 30 * 86_400;
const SHARE_HTML_CACHE_SECONDS = 3_600;
const SHARE_CLIENT_CACHE_SECONDS = 300;

/**
 * The isochrone cache is the one that must be byte-bound rather than
 * entry-bound: entries are ~1.7 MB ladders, and an entry count that looked
 * safe would still be a heap number nobody chose. 256 MB holds ~150 origins
 * — every preset and a city of dropped pins — inside the container's memory
 * request with room for the process itself.
 */
const ISOCHRONE_CACHE_BYTES = 256 * 1024 * 1024;

type Budget = { points: number; duration: number };
type Bucket = "general" | "route" | "hits";

/**
 * Per-address budgets, each a fixed 60 s window. A request draws on exactly one.
 * - general: the Worker's policy (#11) — engine work other than routes, weighted
 *   by graph expansions, plus the `/ws` join (#14).
 * - route: route misses. One origin warms 90–210 routes, so 1,200 covers two
 *   room members behind one address each moving origin twice in a minute.
 * - hits: answers from this process's caches. They cost the engine nothing,
 *   but the endpoint is public, so raw request rate stays bounded.
 */
const BUDGETS = {
  general: { points: 240, duration: 60 },
  route: { points: 1_200, duration: 60 },
  hits: { points: 2_400, duration: 60 },
} satisfies Record<Bucket, Budget>;

/**
 * A cached ladder is megabytes where a cached route is bytes. Ten points
 * holds isochrone hits to the 240 a minute they had before hits got a budget.
 */
const ISOCHRONE_HIT_COST = 10;

const CONTENT_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".geojson", "application/geo+json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".ico", "image/x-icon"],
  [".webmanifest", "application/manifest+json; charset=utf-8"],
  [".woff2", "font/woff2"],
  [".txt", "text/plain; charset=utf-8"],
]);

type AppEnv = ProxyEnv & {
  /** The image tag this process was built from; `/health` reports it. */
  WALK_TAG?: string | undefined;
  /**
   * The public origin share heads print in og:url, og:image and the
   * canonical link. Configured rather than read off the request: Host and
   * `X-Forwarded-Host` are whatever the client sent, and a share head is
   * cached for an hour, so one forged request would hand every later
   * crawler a link to somewhere else. Unset means the production site.
   */
  SITE_ORIGIN?: string | undefined;
};

const DEFAULT_SITE_ORIGIN = "https://walk.plvr.net";

export type AppOptions = {
  /** The built site: `dist/` from `npm run build`. */
  distDir: string;
  env: AppEnv;
  /** Test override for the budgets; production always wants BUDGETS. */
  limits?: Partial<Record<Bucket, Budget>>;
};

export type App = {
  handle(request: Request): Promise<Response>;
  /**
   * Charges one point of the general budget and says whether it fit. The `/ws`
   * upgrade path goes through this (#14: the limiter covers the join path)
   * — it cannot go through `handle`, because an upgrade is not a request
   * the fetch model can answer.
   */
  charge(ip: string): Promise<boolean>;
};

/**
 * The client's address, in the order this cluster can vouch for it.
 * `CF-Connecting-IP` first: every public request arrives through the
 * Cloudflare tunnel, and Cloudflare overwrites that header with the address
 * it accepted the connection from. Then the last `X-Forwarded-For` hop,
 * which on the LAN path is the one traefik appended itself; every earlier
 * hop is whatever the client sent, and Cloudflare appends to a forged list
 * rather than replacing it. Then the socket, for a request that reached the
 * pod with no proxy in front. "unknown" collapses the clients of a
 * misconfigured ingress into one shared budget, which fails toward
 * protecting the engine.
 */
export function clientIp(headers: Headers, socket?: string): string {
  const connecting = headers.get("cf-connecting-ip")?.trim() ?? "";
  if (connecting !== "") return connecting;
  const last = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  if (last !== "") return last;
  return socket === undefined || socket === "" ? "unknown" : socket;
}

function jsonResponse(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/** Whole seconds until the window resets; the client adds its own jitter. */
function retryAfterSeconds(msBeforeNext: number): number {
  return Math.max(1, Math.ceil(msBeforeNext / 1_000));
}

function rateLimited(retryAfter: number): Response {
  return new Response(JSON.stringify({ error: "rate-limited" }), {
    status: 429,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "retry-after": String(retryAfter),
    },
  });
}

/**
 * A Node Buffer under fetch types: `new Uint8Array` copies into a fresh
 * ArrayBuffer, which is what the Response constructor's typing wants. The
 * copy is deliberate — a cached buffer must not share bytes with a body a
 * consumer may transfer.
 */
function toBytes(body: Buffer): Uint8Array<ArrayBuffer> {
  return new Uint8Array(body);
}

/** What the browser gets: a POST answer no browser cache can key. */
function cachedJson(body: Buffer): Response {
  return new Response(toBytes(body), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * One structured line per non-2xx `/api/*` answer, same shape as the
 * Worker's so the reading habit transfers; `kubectl logs` is the new
 * `wrangler tail`. No country field: nothing upstream attaches one.
 */
function logApiFailure(method: string, path: string, status: number, ms: number): void {
  console.error(JSON.stringify({ at: "api", method, path, status, ms }));
}

/**
 * Keyed per process so a 429 line can be matched to its neighbours without
 * printing the address: an unkeyed hash of an IPv4 address reverses by
 * enumeration.
 */
const CLIENT_TAG_KEY = randomBytes(32);

function logRateLimited(fields: Record<string, string | number>, ip: string): void {
  const client = createHmac("sha256", CLIENT_TAG_KEY).update(ip).digest("hex").slice(0, 12);
  console.error(JSON.stringify({ ...fields, status: 429, client }));
}

type NamedCache = LRUCache<string, Buffer>;

/** The Worker's `EdgeEntry`, re-homed onto an LRU. */
type CacheEntry = {
  hit: Buffer | null;
  fill(response: Response): Promise<Response>;
};

function cacheEntry(
  cache: NamedCache,
  request: Request,
  payload: Json,
  keyFor: (payload: Json, request: Request) => string | null,
): CacheEntry {
  const key = keyFor(payload, request);
  const hit = key === null ? null : (cache.get(key) ?? null);
  return {
    hit,
    async fill(response) {
      if (response.status !== 200) return response;
      // A ladder the engine only partly answered is a truncation, not a
      // cheaper answer; storing it would serve one blip for a day.
      if (response.headers.has(LADDER_DROPPED_HEADER)) return response;
      const body = Buffer.from(await response.arrayBuffer());
      if (key !== null && body.byteLength > 0) cache.set(key, body);
      return cachedJson(body);
    },
  };
}

/**
 * Resolves a URL path inside `distDir`, or null for anything that walks out
 * of it. Decoding happens before normalising, so an encoded `..` is caught
 * by the same containment check as a literal one.
 */
function assetPath(distDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const resolved = normalize(join(distDir, decoded));
  if (resolved !== distDir && !resolved.startsWith(distDir + sep)) return null;
  return resolved;
}

/**
 * The static cache policy `dist/_headers` used to hand Workers Assets, now
 * applied by the process itself: reach snapshots and Vite's hashed assets
 * are immutable because their URLs change when their content does; the
 * document revalidates every visit so a tag bump shows up on reload.
 */
function staticCacheControl(pathname: string): string | null {
  if (pathname.startsWith("/reach/") || pathname.startsWith("/assets/")) {
    return "public, max-age=31536000, immutable";
  }
  return null;
}

export async function createApp(options: AppOptions): Promise<App> {
  const distDir = normalize(options.distDir);
  const env = options.env;
  const tag = env.WALK_TAG ?? "dev";
  // `||` for the same reason as WEATHER_URL: a present-but-blank key is "".
  const siteOrigin = env.SITE_ORIGIN || DEFAULT_SITE_ORIGIN;

  const indexHtml = await readFile(join(distDir, "index.html"), "utf8");
  const missing = missingAnchors(indexHtml);
  if (missing.length > 0) {
    // Refusing to boot is the point: a share head that cannot be written is
    // a build problem, and the deploy should fail where somebody is looking.
    throw new Error(`dist/index.html is missing share anchors: ${missing.join(", ")}`);
  }

  const budgets = { ...BUDGETS, ...options.limits };
  const limiters = {
    general: new RateLimiterMemory(budgets.general),
    route: new RateLimiterMemory(budgets.route),
    hits: new RateLimiterMemory(budgets.hits),
  };

  /** Null when the charge fit, otherwise the Retry-After in seconds. */
  async function consume(bucket: Bucket, ip: string, cost: number): Promise<number | null> {
    try {
      await limiters[bucket].consume(ip, cost);
      return null;
    } catch (rejection) {
      // A memory store only rejects with its result; anything else gets the full window.
      const ms =
        rejection instanceof RateLimiterRes ? rejection.msBeforeNext : budgets[bucket].duration * 1_000;
      return retryAfterSeconds(ms);
    }
  }

  const isochroneCache: NamedCache = new LRUCache({
    maxSize: ISOCHRONE_CACHE_BYTES,
    sizeCalculation: (body) => Math.max(1, body.byteLength),
    ttl: ISOCHRONE_CACHE_SECONDS * 1_000,
  });
  const routeCache: NamedCache = new LRUCache({ max: 10_000, ttl: ROUTE_CACHE_SECONDS * 1_000 });
  const locateCache: NamedCache = new LRUCache({ max: 10_000, ttl: LOCATE_CACHE_SECONDS * 1_000 });
  const weatherCache: NamedCache = new LRUCache({ max: 64, ttl: WEATHER_REFRESH_SECONDS * 1_000 });
  const shareCache = new LRUCache<string, string>({ max: 512, ttl: SHARE_HTML_CACHE_SECONDS * 1_000 });

  function shareResponse(request: Request): Response {
    const url = new URL(request.url);
    const meta = shareMeta(url.search, siteOrigin);
    const headers = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": `public, max-age=${SHARE_CLIENT_CACHE_SECONDS}`,
    };
    // Null is not a failure: the document goes out untouched and the unfurl
    // is the site's own generic card.
    if (meta === null) return new Response(indexHtml, { status: 200, headers });

    const key = shareCacheKey(url.search);
    const cached = key === null ? null : (shareCache.get(key) ?? null);
    if (cached !== null) return new Response(cached, { status: 200, headers });

    const html = injectMeta(indexHtml, meta);
    // GET only, same reason the Worker had: the key is derived from the
    // query, not the method — though here a HEAD renders the same string,
    // so what is being kept out of the cache is only the eviction churn.
    if (key !== null && request.method === "GET") shareCache.set(key, html);
    return new Response(html, { status: 200, headers });
  }

  async function staticResponse(request: Request, pathname: string): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse(405, JSON.stringify({ error: "method not allowed" }));
    }
    const target = pathname === "/" ? "/index.html" : pathname;
    const resolved = assetPath(distDir, target);
    if (resolved === null) return jsonResponse(404, JSON.stringify({ error: "not found" }));
    let body: Buffer;
    try {
      body = await readFile(resolved);
    } catch {
      return jsonResponse(404, JSON.stringify({ error: "not found" }));
    }
    const dot = target.lastIndexOf(".");
    const extension = dot === -1 ? "" : target.slice(dot);
    const headers = new Headers({
      "content-type": CONTENT_TYPES.get(extension) ?? "application/octet-stream",
    });
    const cacheControl = target === "/index.html" ? "no-cache" : staticCacheControl(target);
    if (cacheControl !== null) headers.set("cache-control", cacheControl);
    return new Response(toBytes(body), { status: 200, headers });
  }

  async function apiResponse(request: Request, url: URL): Promise<Response> {
    const started = Date.now();
    const isIsochrone = url.pathname === "/api/isochrone";
    const isRoute = url.pathname === "/api/route";
    const isWeather = url.pathname === "/api/weather";
    const isLocate = url.pathname === "/api/locate";

    // Read once and use twice: the ladder's size decides what the request
    // costs the limiter, and its contents decide what it is cached under.
    let payload: Json = null;
    if ((isIsochrone || isRoute || isLocate) && request.method === "POST") {
      payload = await readJson(request.clone()).catch(() => null);
    }

    // Consulted first: a hit costs the engine nothing, so it draws on the hits budget.
    let cache: CacheEntry | null = null;
    if (isIsochrone) {
      cache = cacheEntry(isochroneCache, request, payload, isochroneCacheKey);
    } else if (isRoute) {
      cache = cacheEntry(routeCache, request, payload, routeCacheKey);
    } else if (isLocate) {
      cache = cacheEntry(locateCache, request, payload, locateCacheKey);
    } else if (isWeather) {
      cache = cacheEntry(weatherCache, request, null, weatherCacheKey);
    }

    const bucket: Bucket = cache?.hit ? "hits" : isRoute ? "route" : "general";
    const cost = !isIsochrone
      ? 1
      : bucket === "hits"
        ? ISOCHRONE_HIT_COST
        : isochroneQueryCost(payload, env);
    const ip = clientIp(request.headers);
    const retryAfter = await consume(bucket, ip, cost);
    if (retryAfter !== null) {
      const ms = Date.now() - started;
      const fields = { at: "api", method: request.method, path: url.pathname, bucket, retryAfter, ms };
      logRateLimited(fields, ip);
      return rateLimited(retryAfter);
    }

    if (cache?.hit) return cachedJson(cache.hit);

    const upstream = await handleApiRequest(request, env);
    if (!upstream) return jsonResponse(404, JSON.stringify({ error: "not found" }));
    const response = cache ? await cache.fill(upstream) : upstream;

    if (response.status >= 300) {
      logApiFailure(request.method, url.pathname, response.status, Date.now() - started);
    }
    return response;
  }

  return {
    async handle(request) {
      const url = new URL(request.url);

      if (url.pathname === "/health") {
        return jsonResponse(200, JSON.stringify({ ok: true, tag }));
      }

      // Before the /api/ check, and never through it: /s produces HTML,
      // costs the engine nothing, and is not charged against the limiter.
      if (url.pathname === SHARE_PATH) {
        if (request.method === "GET" || request.method === "HEAD") return shareResponse(request);
        return jsonResponse(405, JSON.stringify({ error: "method not allowed" }));
      }

      if (url.pathname.startsWith("/api/")) return apiResponse(request, url);

      return staticResponse(request, url.pathname);
    },

    async charge(ip) {
      const retryAfter = await consume("general", ip, 1);
      if (retryAfter === null) return true;
      logRateLimited({ at: "ws", bucket: "general", retryAfter }, ip);
      return false;
    },
  };
}
