/**
 * Egress-failure behaviour, driven against a real local upstream (no mocks):
 * a fake InnerTube host that answers the player with a chosen playability
 * status. Verifies that permanent failures fail fast and that the bot check
 * asks the container to rotate instead of retrying the same address.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";

const ROTATE_FILE = path.join(os.tmpdir(), `xro-egress-${process.pid}.req`);
let upstream;
let app;
let base;

/** What the fake player should answer; each test sets it. */
let mode = "OK";
/** The Cookie header the app sent on the most recent player call. */
let lastPlayerCookie = "";
/** The body of the most recent player call, and the last PO-token binding asked for. */
let lastPlayerBody = {};
let lastPotBinding = "";

function playerResponse() {
  if (mode === "UNPLAYABLE") {
    return { playabilityStatus: { status: "UNPLAYABLE", reason: "This video is not available" } };
  }
  if (mode === "LOGIN_REQUIRED") {
    return { playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" } };
  }
  return {
    playabilityStatus: { status: "OK" },
    videoDetails: { videoId: "dQw4w9WgXcQ", title: "t", author: "a", lengthSeconds: "1", viewCount: "1" },
    streamingData: {
      expiresInSeconds: "3600",
      adaptiveFormats: [
        {
          itag: 251,
          url: `http://127.0.0.1:${upstream.address().port}/media`,
          mimeType: "audio/webm; codecs=opus",
          bitrate: 128000,
          contentLength: "1000",
        },
      ],
    },
  };
}

before(async () => {
  upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url.startsWith("/get_pot")) {
        try {
          lastPotBinding = JSON.parse(body).content_binding ?? "";
        } catch { /* empty */ }
        res.end(JSON.stringify({ po_token: "pot-test-token" }));
      } else if (req.url.startsWith("/youtubei/v1/visitor_id")) {
        res.end(JSON.stringify({ responseContext: { visitorData: "vd-test" } }));
      } else if (req.url.startsWith("/youtubei/v1/player")) {
        lastPlayerCookie = req.headers.cookie ?? "";
        try {
          lastPlayerBody = JSON.parse(body);
        } catch {
          lastPlayerBody = {};
        }
        res.end(JSON.stringify(playerResponse()));
      } else {
        res.end("{}");
      }
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const appPort = 9100 + Math.floor(Math.random() * 400);
  base = `http://127.0.0.1:${appPort}`;
  try { fs.unlinkSync(ROTATE_FILE); } catch { /* none */ }

  app = spawn(process.execPath, ["dist/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(appPort),
      PROXY: "",
      UPSTREAM_HOSTS: `http://127.0.0.1:${upstream.address().port}`,
      UPSTREAM_API_KEY: "test",
      WARP_ROTATE_REQUEST_FILE: ROTATE_FILE,
      ADMIN_PORT: "0",
      YT_COOKIE: "SID=test-cookie; SAPISID=abc",
      POT_PROVIDER_URL: `http://127.0.0.1:${upstream.address().port}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  app.stderr.on("data", (d) => (err += d));
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      if ((await fetch(`${base}/health`)).ok) return;
    } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`app did not start: ${err}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(() => {
  app?.kill("SIGTERM");
  upstream?.close();
  try { fs.unlinkSync(ROTATE_FILE); } catch { /* none */ }
});

const info = async (v) => {
  const res = await fetch(`${base}/api/info?v=${v}`);
  return { status: res.status, body: await res.json() };
};

test("a permanent playability failure fails fast instead of retrying", async () => {
  mode = "UNPLAYABLE";
  const started = Date.now();
  const { status, body } = await info("dQw4w9WgXcQ");
  const elapsed = Date.now() - started;

  assert.equal(status, 502);
  assert.equal(body.ok, false);
  assert.match(body.error, /UNPLAYABLE/);
  assert.doesNotMatch(body.error, /after 6 attempts/, "no pointless retry loop");
  assert.ok(elapsed < 3000, `failed fast (${elapsed}ms)`);
  assert.equal(fs.existsSync(ROTATE_FILE), false, "a gone video does not request a rotation");
});

test("the player bot check requests a rotation and answers 503", async () => {
  mode = "LOGIN_REQUIRED";
  const started = Date.now();
  const { status, body } = await info("dQw4w9WgXcQ");
  const elapsed = Date.now() - started;

  assert.equal(status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.rotationEnabled, true);
  assert.equal(body.retryAfterSeconds, 15);
  assert.match(body.error, /bot check/i);
  assert.ok(elapsed < 3000, `did not retry the same address six times (${elapsed}ms)`);

  assert.ok(fs.existsSync(ROTATE_FILE), "the container is asked to rotate");
  assert.match(fs.readFileSync(ROTATE_FILE, "utf8"), /bot check/i);
});

test("health advertises whether rotation is wired", async () => {
  const res = await fetch(`${base}/health`);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.rotationEnabled, true);
});

test("a playable response still returns formats", async () => {
  mode = "OK";
  const { status, body } = await info("dQw4w9WgXcQ");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.count, 1);
  assert.equal(body.formats[0].itag, 251);
});

test("an optional signed-in cookie is forwarded to the player", async () => {
  mode = "OK";
  // A distinct id so this is a fresh player call, not a cached response.
  const { status } = await info("kJQP7kiw5Fk");
  assert.equal(status, 200);
  assert.match(lastPlayerCookie, /SID=test-cookie/, "YT_COOKIE reaches the player request");
});

test("a PO token from the provider is sent to the player and appended to media URLs", async () => {
  mode = "OK";
  const { status, body } = await info("9bZkp7q19f0");
  assert.equal(status, 200);
  assert.equal(lastPotBinding, "9bZkp7q19f0", "the token is bound to the video id by default");
  assert.equal(lastPlayerBody.serviceIntegrityDimensions?.poToken, "pot-test-token");
  assert.match(body.formats[0].directUrl, /[?&]pot=pot-test-token/, "the media URL carries the token");
});
