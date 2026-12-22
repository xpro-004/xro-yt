/**
 * Vercel serverless adapter tests (offline). Verifies that `dist/index.js` can
 * be imported as a request listener without binding a port, that `api/index.js`
 * works as a Vercel function handler, and that subsystem pinning + failover
 * work on the stateless path.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { pathToFileURL } from "node:url";

let origin;
let originPort;
let handlerServer;
let base;
let failSandbox = null;
const seen = [];

const PLAYER = {
  playabilityStatus: { status: "OK" },
  videoDetails: { videoId: "dQw4w9WgXcQ", title: "Vercel Test", author: "Tester", lengthSeconds: "60", viewCount: "5" },
  streamingData: {
    expiresInSeconds: "3600",
    formats: [{ itag: 140, url: "http://127.0.0.1:9/vp", mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, contentLength: "1000", audioQuality: "AUDIO_QUALITY_MEDIUM" }],
  },
};

before(async () => {
  process.env.VERCEL = "1";
  origin = http.createServer((req, res) => {
    const sb = req.headers["x-sandbox"] ?? "none";
    seen.push({ url: req.url, sb });
    if (failSandbox && sb === failSandbox) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "egress blocked" } }));
      return;
    }
    let body;
    if (req.url.startsWith("/youtubei/v1/visitor_id")) {
      body = { responseContext: { visitorData: `VD-${sb}` } };
    } else if (req.url.startsWith("/youtubei/v1/player")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const videoId = JSON.parse(raw || "{}").videoId ?? "dQw4w9WgXcQ";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...PLAYER, videoDetails: { ...PLAYER.videoDetails, videoId } }));
      });
      return;
    } else body = {};
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  originPort = origin.address().port;

  process.env.UPSTREAM_HOSTS = `http://127.0.0.1:${originPort}`;
  process.env.PROXY = "";
  process.env.SANDBOX_COUNT = "4";
  process.env.SANDBOX_FAILURE_THRESHOLD = "2";

  // Importing dist/index.js must NOT call app.listen() (serverless safety).
  const api = await import(pathToFileURL(new URL("../api/index.js", import.meta.url).pathname).href);
  handlerServer = http.createServer(api.default);
  handlerServer.listen(0, "127.0.0.1");
  await once(handlerServer, "listening");
  base = `http://127.0.0.1:${handlerServer.address().port}`;
});

after(() => {
  handlerServer?.close();
  origin?.close();
});

test("api/index.js serves /health with platform=vercel and four subsystems", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.platform, "vercel");
  assert.equal(body.sandboxes.count, 4);
  assert.equal(body.sandboxes.healthy, 4);
});

test("proxyUrl pins the download to the subsystem that minted the URL", async () => {
  const res = await fetch(`${base}/api/info?v=vercelVid01`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const sb = res.headers.get("x-sandbox");
  assert.match(sb, /^sandbox-[0-3]$/);
  assert.ok(body.formats.length > 0);
  assert.ok(body.formats[0].proxyUrl.includes(`&sandbox=${sb}`), "download is pinned to the minting subsystem");
});

test("?sandbox= pins a request to a chosen subsystem", async () => {
  const res = await fetch(`${base}/api/info?v=vercelVid02&sandbox=sandbox-2`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-sandbox"), "sandbox-2");
  const body = await res.json();
  assert.ok(body.formats[0].proxyUrl.includes("&sandbox=sandbox-2"));
});

test("a failed subsystem fails over to another on the Vercel handler", async () => {
  failSandbox = "sandbox-2";
  let switched = false;
  for (let i = 0; i < 4; i++) {
    const res = await fetch(`${base}/api/info?v=vercelVid1${i}&sandbox=sandbox-2`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.notEqual(res.headers.get("x-sandbox"), "sandbox-2");
    if (res.headers.get("x-sandbox-failover") === "1") switched = true;
  }
  assert.equal(switched, true);
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.sandboxes.sandboxes[2].state, "down");
});
