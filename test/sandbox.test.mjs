/**
 * Four-sandbox architecture tests. Fully offline: the pool is exercised
 * directly, and the HTTP failover path runs against a local fake InnerTube
 * origin (no YouTube / WARP needed).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const tmp = mkdtempSync(path.join(tmpdir(), "xro-sandbox-"));
process.env.PROXY = "socks5://127.0.0.1:40000";
process.env.HTTPS_PROXY = "";
process.env.SANDBOX_COUNT = "4";
process.env.SANDBOX_PROXY_BASE = "40000";
process.env.SANDBOX_FAILURE_THRESHOLD = "2";
process.env.SANDBOX_COOLDOWN_MS = "3000";
process.env.WARP_ROTATE_REQUEST_FILE = path.join(tmp, "warp-rotate-request");

const { pool, SandboxPool } = await import("../dist/sandbox.js");
const { requestRotation, mediaState } = await import("../dist/warp.js");

test("four sandboxes are created with fully distinct identities", () => {
  assert.equal(pool.size, 4);
  assert.deepEqual(
    pool.sandboxes.map((s) => s.id),
    ["sandbox-0", "sandbox-1", "sandbox-2", "sandbox-3"],
  );
  assert.deepEqual(
    pool.sandboxes.map((s) => s.proxy),
    [
      "socks5://127.0.0.1:40000",
      "socks5://127.0.0.1:40001",
      "socks5://127.0.0.1:40002",
      "socks5://127.0.0.1:40003",
    ],
  );
  assert.equal(new Set(pool.sandboxes.map((s) => s.configPath)).size, 4);
  assert.equal(new Set(pool.sandboxes.map((s) => s.rotateRequestFile)).size, 4);
  assert.match(pool.sandboxes[2].configPath, /warp-2\.json$/);
  assert.match(pool.sandboxes[2].rotateRequestFile, /warp-rotate-request-2$/);
});

test("round-robin distributes work equally across all four sandboxes", async () => {
  const fresh = new SandboxPool(pool.sandboxes.map((s) => s.proxy));
  const counts = new Map();
  for (let i = 0; i < 12; i++) {
    const r = await fresh.run(async (sb) => sb.id);
    assert.equal(r.attempts, 1);
    assert.equal(r.switched, false);
    counts.set(r.sandbox.id, (counts.get(r.sandbox.id) ?? 0) + 1);
  }
  assert.deepEqual([...counts.values()], [3, 3, 3, 3]);
});

test("a down sandbox is skipped and the next one takes over immediately", async () => {
  const fresh = new SandboxPool(pool.sandboxes.map((s) => s.proxy));
  fresh.byIndex(1).noteFailure("egress blocked");
  fresh.byIndex(1).noteFailure("egress blocked");
  assert.equal(fresh.byIndex(1).state, "down");

  const counts = new Map();
  for (let i = 0; i < 8; i++) {
    const r = await fresh.run(async (sb) => {
      if (sb.id === "sandbox-1") throw new Error("must not be picked while down");
      return sb.id;
    });
    counts.set(r.sandbox.id, (counts.get(r.sandbox.id) ?? 0) + 1);
  }
  assert.equal(counts.get("sandbox-1"), undefined);
  assert.equal(counts.size, 3);
  for (const n of counts.values()) assert.ok(n >= 2 && n <= 3);

  fresh.flushOne("sandbox-1");
  assert.equal(fresh.byIndex(1).state, "healthy");
});

test("failover retries on the next sandbox before surfacing an error", async () => {
  const fresh = new SandboxPool(pool.sandboxes.map((s) => s.proxy));
  const seen = [];
  const r = await fresh.run(async (sb) => {
    seen.push(sb.id);
    if (sb.id === "sandbox-0") throw new Error("blocked egress");
    return "ok";
  });
  assert.equal(r.value, "ok");
  assert.equal(r.attempts, 2);
  assert.equal(r.switched, true);
  assert.equal(r.sandbox.id, "sandbox-1");
  assert.deepEqual(seen, ["sandbox-0", "sandbox-1"]);
  assert.equal(fresh.byIndex(0).state, "healthy", "one failure does not trip the circuit");
});

test("visitor tokens and player caches are isolated per sandbox", () => {
  const fresh = new SandboxPool(pool.sandboxes.map((s) => s.proxy));
  const a = fresh.byIndex(0);
  const b = fresh.byIndex(1);
  a.visitorCache = { value: "VD-A", at: Date.now() };
  a.infoCache.set("video123", { at: Date.now(), value: { videoId: "video123", formats: [] } });

  assert.equal(fresh.byIndex(2).visitorCache, undefined);
  assert.equal(b.infoCache.size, 0);
  assert.equal(b.visitorCache, undefined);

  fresh.flushOne("sandbox-0");
  assert.equal(a.visitorCache, undefined);
  assert.equal(a.infoCache.size, 0);
  assert.equal(b.infoCache.size, 0);
});

test("rotation requests are written to the sandbox-specific file with a cooldown", () => {
  const sb = pool.byIndex(2);
  const before = mediaState().rotations;
  assert.equal(requestRotation("itag 140 blocked", sb), true);
  assert.match(
    readFileSync(sb.rotateRequestFile, "utf8"),
    /^(\d{4}-\d\d-\d\dT[\d:.]+Z) itag 140 blocked\n$/,
  );
  assert.equal(mediaState().rotations, before + 1);
  assert.equal(requestRotation("again", sb), false, "one rotation per cooldown");
});

// ---------------------------------------------------------------------------
// Real HTTP: equal distribution, X-Sandbox headers and live failover
// ---------------------------------------------------------------------------

let origin;
let child;
let base;
let adminBase;
let failSandbox = null;
const originRequests = [];

const PLAYER_RESPONSE = {
  playabilityStatus: { status: "OK" },
  videoDetails: {
    videoId: "dQw4w9WgXcQ",
    title: "Test Video",
    author: "Tester",
    lengthSeconds: "100",
    viewCount: "1000",
  },
  streamingData: {
    expiresInSeconds: "3600",
    formats: [
      {
        itag: 140,
        url: "http://127.0.0.1:9/videoplayback",
        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
        bitrate: 128000,
        contentLength: "1000",
        audioQuality: "AUDIO_QUALITY_MEDIUM",
      },
    ],
    adaptiveFormats: [],
  },
};

function startOrigin() {
  origin = http.createServer((req, res) => {
    const sb = req.headers["x-sandbox"] ?? "none";
    originRequests.push({ url: req.url, sb });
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
        res.end(JSON.stringify({ ...PLAYER_RESPONSE, videoDetails: { ...PLAYER_RESPONSE.videoDetails, videoId } }));
      });
      return;
    } else {
      body = {};
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  origin.listen(0, "127.0.0.1");
  return once(origin, "listening");
}

before(async () => {
  await startOrigin();
  const port = 8910 + Math.floor(Math.random() * 40);
  const adminPort = port + 1;
  base = `http://127.0.0.1:${port}`;
  adminBase = `http://127.0.0.1:${adminPort}`;
  child = spawn(process.execPath, ["dist/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      ADMIN_HOST: "127.0.0.1",
      ADMIN_PORT: String(adminPort),
      PROXY: "",
      HTTPS_PROXY: "",
      UPSTREAM_HOSTS: `http://127.0.0.1:${origin.address().port}`,
      SANDBOX_COUNT: "4",
      SANDBOX_PROXY_BASE: "40000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(100);
  }
  throw new Error(`server did not start: ${stderr}`);
});

after(() => {
  child?.kill("SIGTERM");
  origin?.close();
  rmSync(tmp, { recursive: true, force: true });
});

const info = (v = "dQw4w9WgXcQ") => fetch(`${base}/api/info?v=${v}`);

test("GET /health reports all four sandboxes and their states", async () => {
  const body = await (await fetch(`${base}/health`)).json();
  assert.equal(body.sandboxes.count, 4);
  assert.equal(body.sandboxes.healthy, 4);
  assert.equal(body.sandboxes.sandboxes.length, 4);
  for (const sb of body.sandboxes.sandboxes) {
    assert.match(sb.id, /^sandbox-[0-3]$/);
    assert.equal(sb.state, "healthy");
    assert.equal(typeof sb.stats.requests, "number");
  }
});

test("HTTP requests are distributed equally with X-Sandbox response headers", async () => {
  const seen = [];
  for (let i = 0; i < 8; i++) {
    const res = await info();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    seen.push(res.headers.get("x-sandbox"));
  }
  assert.deepEqual(seen, [
    "sandbox-0", "sandbox-1", "sandbox-2", "sandbox-3",
    "sandbox-0", "sandbox-1", "sandbox-2", "sandbox-3",
  ]);
  // Each sandbox fetched its own visitorData through its own identity.
  const bySb = new Map();
  for (const r of originRequests) {
    if (r.url.startsWith("/youtubei/v1/visitor_id")) bySb.set(r.sb, 1);
  }
  assert.equal(bySb.size, 4, "every sandbox has its own visitor token");
});

test("a failing sandbox fails over instantly to a healthy one", async () => {
  failSandbox = "sandbox-1";
  let switched = 0;
  let healthy = 0;
  for (let i = 0; i < 6; i++) {
    // A fresh id each time so no sandbox can answer from its player cache.
    const res = await info(`failVid_${String(i).padStart(3, "0")}`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
    assert.notEqual(res.headers.get("x-sandbox"), "sandbox-1");
    if (res.headers.get("x-sandbox-failover") === "1") switched++;
    else healthy++;
  }
  assert.ok(switched > 0, "at least one request failed over to another sandbox");
  assert.ok(healthy > 0, "healthy sandboxes keep serving normally");

  const health = await (await fetch(`${base}/health`)).json();
  const sb1 = health.sandboxes.sandboxes.find((s) => s.id === "sandbox-1");
  assert.ok(sb1.stats.failures > 0, "the failing sandbox recorded failures");
  assert.equal(sb1.state, "down", "the circuit opened after repeated failures");
});

test("admin POST /rotate?id= resets only the requested sandbox", async () => {
  const res = await fetch(`${adminBase}/rotate?id=sandbox-1`, { method: "POST" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, flushed: true, sandbox: "sandbox-1" });

  failSandbox = null;
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.sandboxes.sandboxes.find((s) => s.id === "sandbox-1").state, "healthy");
  const ok = await info();
  assert.equal(ok.status, 200);
});
