/**
 * The Node app server, exercised through `createApp` against a fixture
 * `dist/` on disk — the same seam `worker.test.ts` used, minus the platform
 * fakes it needed: no HTMLRewriter stub, no edge-cache stub, no rate-limit
 * binding. What those proved moves here against the real replacements.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contourResponse, stubConsoleError, stubFetch } from "./test-stubs.ts";
import type { Json } from "../src/lib/json.ts";
import { createApp, clientIp, type AppOptions } from "./app.ts";

/**
 * The head as Vite actually builds it: multi-line tags and all, because the
 * anchor patterns have to survive the real formatting, not a tidied one.
 */
const INDEX_FIXTURE = [
  "<!doctype html><html><head>",
  "<title>Walk Roulette | Richmond</title>",
  '<meta\n  name="description"\n  content="generic"\n/>',
  '<meta property="og:title" content="Walk Roulette | Richmond" />',
  '<meta\n  property="og:description"\n  content="generic"\n/>',
  '<meta property="og:url" content="/" />',
  '<meta property="og:image" content="/og.png" />',
  '<meta property="og:image:width" content="1200" />',
  '<link rel="canonical" />',
  "</head><body></body></html>",
].join("\n");

async function fixtureDist(t: TestContext, indexHtml: string = INDEX_FIXTURE): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "walk-app-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "index.html"), indexHtml);
  await mkdir(join(dir, "assets"));
  await writeFile(join(dir, "assets", "app-abc123.js"), "console.log('app')");
  return dir;
}

const ENV = { VALHALLA_URL: "http://engine.local:8002" };

async function app(t: TestContext, options: Partial<AppOptions> = {}) {
  return createApp({ distDir: await fixtureDist(t), env: ENV, ...options });
}

const get = (path: string, ip = "203.0.113.7"): Request =>
  new Request(`http://app.local${path}`, { headers: { "x-forwarded-for": ip } });

const post = (path: string, body: Json, ip = "203.0.113.7"): Request =>
  new Request(`http://app.local${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify(body),
  });

/** A request naming another host in every header that could carry one. */
const forgedHost = (path: string): Request =>
  new Request(`http://evil.example${path}`, {
    headers: { "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" },
  });

/** Through the tunnel: Cloudflare appends the real address to a forged list. */
const forgedHop = (forged: string): Request =>
  new Request("http://app.local/api/weather/here", {
    method: "POST",
    headers: { "cf-connecting-ip": "198.51.100.1", "x-forwarded-for": `${forged}, 198.51.100.1` },
  });

const MONROE = { latitude: 37.5464, longitude: -77.4517 };
const SPIN = "?o=carytown&b=34&rt=1&p=shiplock";

test("boot refuses a document missing a share anchor, and names it", async (t) => {
  const broken = INDEX_FIXTURE.replace('<meta property="og:url" content="/" />', "");
  const dir = await fixtureDist(t, broken);
  await assert.rejects(
    () => createApp({ distDir: dir, env: ENV }),
    (error: Error) => error.message.includes('meta[property="og:url"]'),
  );
});

test("/health reports the running tag, uncached", async (t) => {
  const dir = await fixtureDist(t);
  const server = await createApp({ distDir: dir, env: { ...ENV, WALK_TAG: "abc123def456" } });
  const response = await server.handle(get("/health"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, tag: "abc123def456" });
});

test("a share link is rewritten with a place-specific head", async (t) => {
  const server = await app(t);
  const response = await server.handle(get(`/s${SPIN}`));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");

  const html = await response.text();
  assert.match(html, /<title>Great Shiplock Park — inside 34 min<\/title>/);
  assert.match(html, /og:title" content="Great Shiplock Park — inside 34 min"/);
  assert.match(html, /og:description" content="[^"]*Carytown/);
  // The multi-line description tag was replaced, not left beside a new one.
  assert.doesNotMatch(html, /content="generic"/);
  // Absolute, both of them, because a crawler has no base to resolve against.
  assert.match(html, /og:url" content="https:\/\/walk\.plvr\.net\/s\?o=carytown/);
  assert.match(html, /rel="canonical" href="https:\/\/walk\.plvr\.net\/s\?o=carytown/);
  // The neighbours the anchors must not swallow are untouched.
  assert.match(html, /og:image:width" content="1200"/);
});

test("a share head prints the configured origin, whatever host the request names", async (t) => {
  const production = await app(t);
  const html = await (await production.handle(forgedHost(`/s${SPIN}`))).text();
  assert.doesNotMatch(html, /evil\.example/);
  assert.match(html, /og:image" content="https:\/\/walk\.plvr\.net\/og\.png"/);

  const configured = await app(t, { env: { ...ENV, SITE_ORIGIN: "http://walk.test" } });
  const local = await (await configured.handle(forgedHost(`/s${SPIN}`))).text();
  assert.match(local, /og:url" content="http:\/\/walk\.test\/s\?o=carytown/);
});

test("a share link that names nothing serves the document untouched", async (t) => {
  const server = await app(t);
  const response = await server.handle(get("/s?o=carytown&b=34&rt=1&p=gone"));
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>Walk Roulette \| Richmond<\/title>/);
});

test("the document and hashed assets carry their own cache policies", async (t) => {
  const server = await app(t);

  const document = await server.handle(get("/"));
  assert.equal(document.status, 200);
  assert.equal(document.headers.get("cache-control"), "no-cache");
  assert.match(await document.text(), /<title>Walk Roulette/);

  const asset = await server.handle(get("/assets/app-abc123.js"));
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(asset.headers.get("content-type"), "text/javascript; charset=utf-8");
});

test("a path that walks out of dist is a 404, encoded or not", async (t) => {
  const server = await app(t);
  for (const path of ["/%2e%2e%2fpackage.json", "/assets/%2e%2e/%2e%2e/package.json"]) {
    const response = await server.handle(get(path));
    assert.equal(response.status, 404, path);
  }
});

test("a missing asset is a 404, not the document", async (t) => {
  const server = await app(t);
  const response = await server.handle(get("/assets/gone.js"));
  assert.equal(response.status, 404);
});

test("an isochrone is served from cache on the second ask, one upstream call total", async (t) => {
  stubConsoleError(t);
  const calls = stubFetch(t, (call) => contourResponse(call.body));
  const server = await app(t);
  const body = { location: MONROE, minutes: [5, 10, 15, 20] };

  const first = await server.handle(post("/api/isochrone", body));
  assert.equal(first.status, 200);
  const second = await server.handle(post("/api/isochrone", body));
  assert.equal(second.status, 200);

  assert.equal(calls.length, 1, "the second answer came from the LRU");
  assert.deepEqual(await second.json(), await first.json());
  assert.equal(second.headers.get("cache-control"), "no-store");
});

test("the limiter charges isochrones per graph expansion and answers 429", async (t) => {
  const logs = stubConsoleError(t);
  const calls = stubFetch(t, (call) => contourResponse(call.body));
  // Eight minutes against the stock contour limit of 4 costs 2 expansions;
  // a budget of 3 fits one cold ladder, and a hit of it, but not a second ladder.
  const server = await app(t, { limits: { general: { points: 3, duration: 60 } } });
  const body = { location: MONROE, minutes: [5, 10, 15, 20, 25, 30, 35, 40] };

  assert.equal((await server.handle(post("/api/isochrone", body))).status, 200);
  assert.equal((await server.handle(post("/api/isochrone", body))).status, 200);

  const other = { location: MONROE, minutes: [45, 50, 55, 60, 65, 70, 75, 80] };
  const limited = await server.handle(post("/api/isochrone", other));
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: "rate-limited" });
  const retryAfter = Number(limited.headers.get("retry-after"));
  assert.ok(retryAfter >= 1 && retryAfter <= 60, `retry-after ${retryAfter}`);
  assert.equal(calls.length, 2, "chunked once upstream, then never again");

  const line = logs.find((entry) => entry.includes('"status":429'));
  assert.ok(line, "a 429 leaves one log line");
  assert.match(line, /"path":"\/api\/isochrone".*"bucket":"general"/);
  assert.match(line, /"client":"[0-9a-f]{12}"/);
  assert.doesNotMatch(line, /203\.0\.113\.7/, "the address itself is not logged");
});

test("Retry-After is the time left in the window, rounded up, never zero", async (t) => {
  stubConsoleError(t);
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const server = await app(t, { limits: { general: { points: 1, duration: 60 } } });
  // An unknown /api path is charged to the general budget and answered 404.
  const ask = () => server.handle(post("/api/nothing", null));

  assert.equal((await ask()).status, 404);
  t.mock.timers.tick(40_000);
  const early = await ask();
  assert.equal(early.status, 429);
  assert.equal(early.headers.get("retry-after"), "20");

  t.mock.timers.tick(19_500);
  assert.equal((await ask()).headers.get("retry-after"), "1");

  t.mock.timers.tick(500);
  assert.equal((await ask()).status, 404, "the hint was enough: the window has reset");
});

const ROUTE_REPLY = { trip: { legs: [{ "shape": "abc" }], summary: { length: 1.2, time: 900 } } };
const routeTo = (index: number, ip?: string): Request =>
  post(
    "/api/route",
    { origin: MONROE, destination: { latitude: 37.5, longitude: -77.4 - index * 0.0001 } },
    ip,
  );

test("a cache hit spends no route budget, and hits have a ceiling of their own", async (t) => {
  stubConsoleError(t);
  const calls = stubFetch(t, () => Response.json(ROUTE_REPLY));
  const server = await app(t, {
    limits: { route: { points: 2, duration: 60 }, hits: { points: 3, duration: 60 } },
  });

  assert.equal((await server.handle(routeTo(0))).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await server.handle(routeTo(0))).status, 200);
  assert.equal((await server.handle(routeTo(1))).status, 200, "the hits left room for a miss");
  assert.equal(calls.length, 2);

  assert.equal((await server.handle(routeTo(0))).status, 429, "the fourth hit is refused");
  assert.equal((await server.handle(routeTo(2))).status, 429, "the third miss is refused");
});

test("a cached isochrone costs ten hits, so its megabytes stay bounded", async (t) => {
  stubConsoleError(t);
  stubFetch(t, (call) => contourResponse(call.body));
  const server = await app(t, { limits: { hits: { points: 20, duration: 60 } } });
  const ask = () => server.handle(post("/api/isochrone", { location: MONROE, minutes: [5, 10] }));

  assert.equal((await ask()).status, 200, "the miss");
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429, "the third hit is refused");
});

test("routes draw on their own budget, not the general one", async (t) => {
  stubConsoleError(t);
  stubFetch(t, () => Response.json(ROUTE_REPLY));
  const server = await app(t, {
    limits: { general: { points: 1, duration: 60 }, route: { points: 3, duration: 60 } },
  });

  for (let i = 0; i < 3; i++) assert.equal((await server.handle(routeTo(i))).status, 200);
  assert.equal((await server.handle(routeTo(3))).status, 429);

  assert.equal((await server.handle(post("/api/nothing", null))).status, 404, "general untouched");
  assert.equal((await server.handle(post("/api/nothing", null))).status, 429);
});

test("default budgets fit four large warm-ups a minute and keep the general limit", async (t) => {
  stubConsoleError(t);
  stubFetch(t, () => Response.json(ROUTE_REPLY));
  const server = await app(t);

  // Two members behind one address, each warming 210 routes from two origins.
  for (let i = 0; i < 4 * 210; i++) {
    const response = await server.handle(routeTo(i));
    assert.equal(response.status, 200, `route ${i}`);
  }

  for (let i = 0; i < 240; i++) {
    assert.equal((await server.handle(post("/api/nothing", null))).status, 404, `ask ${i}`);
  }
  assert.equal((await server.handle(post("/api/nothing", null))).status, 429);
});

test("the budget is per forwarded client, not per process", async (t) => {
  stubConsoleError(t);
  stubFetch(t, (call) => contourResponse(call.body));
  const server = await app(t, { limits: { general: { points: 1, duration: 60 } } });

  const first = await server.handle(post("/api/weather/here", null, "198.51.100.1"));
  const second = await server.handle(post("/api/weather/here", null, "198.51.100.2"));
  const exhausted = await server.handle(post("/api/weather/here", null, "198.51.100.1"));
  // Distinct clients each got their point; the repeat client is refused.
  assert.notEqual(first.status, 429);
  assert.notEqual(second.status, 429);
  assert.equal(exhausted.status, 429);
});

test("the ws join path draws from the general budget", async (t) => {
  stubConsoleError(t);
  const server = await app(t, { limits: { general: { points: 2, duration: 60 } } });
  assert.equal(await server.charge("198.51.100.9"), true);
  assert.equal(await server.charge("198.51.100.9"), true);
  assert.equal(await server.charge("198.51.100.9"), false);
  assert.equal(await server.charge("198.51.100.10"), true, "a different client is not caught");
});

test("a forged X-Forwarded-For hop does not buy a fresh budget", async (t) => {
  stubConsoleError(t);
  stubFetch(t, (call) => contourResponse(call.body));
  const server = await app(t, { limits: { general: { points: 1, duration: 60 } } });
  assert.notEqual((await server.handle(forgedHop("192.0.2.1"))).status, 429);
  assert.equal((await server.handle(forgedHop("192.0.2.2"))).status, 429);
});

test("clientIp trusts Cloudflare, then traefik's own hop, then the socket", () => {
  const tunnel = { "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": "192.0.2.9, 10.42.0.5" };
  assert.equal(clientIp(new Headers(tunnel)), "198.51.100.7");
  const lan = { "x-forwarded-for": "192.0.2.9, 192.168.8.20" };
  assert.equal(clientIp(new Headers(lan)), "192.168.8.20");
  assert.equal(clientIp(new Headers({ "x-forwarded-for": "192.168.8.20" })), "192.168.8.20");
  assert.equal(clientIp(new Headers({ "cf-connecting-ip": " " }), "10.42.1.4"), "10.42.1.4");
  assert.equal(clientIp(new Headers({})), "unknown");
  assert.equal(clientIp(new Headers({ "x-forwarded-for": "  " })), "unknown");
});
