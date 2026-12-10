/**
 * Loopback admin listener tests. This is the control surface the WARP rotation
 * loop calls after re-registering the tunnel, so it must exist, answer on the
 * configured port, and reject anything that is not /rotate or /health.
 *
 * Runs offline: only the local admin listener and /health are exercised.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = Number(process.env.ADMIN_TEST_PORT ?? 8811);
const ADMIN_PORT = Number(process.env.ADMIN_TEST_ADMIN_PORT ?? 8812);
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = `http://127.0.0.1:${ADMIN_PORT}`;
let child;

before(async () => {
  child = spawn("node", ["dist/index.js"], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(PORT),
      ADMIN_HOST: "127.0.0.1",
      ADMIN_PORT: String(ADMIN_PORT),
    },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const main = await fetch(`${BASE}/health`);
      const admin = await fetch(`${ADMIN}/health`);
      if (main.ok && admin.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error("server did not become healthy in 30s");
    await sleep(200);
  }
});

after(() => {
  if (child && !child.killed) child.kill("SIGTERM");
});

test("POST /rotate flushes the caches and reports ok", async () => {
  const res = await fetch(`${ADMIN}/rotate`, { method: "POST" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, flushed: true });
});

test("the main listener stays healthy after a cache flush", async () => {
  await fetch(`${ADMIN}/rotate`, { method: "POST" });
  const res = await fetch(`${BASE}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);
});

test("the admin listener rejects unknown paths and non-POST /rotate", async () => {
  const unknown = await fetch(`${ADMIN}/nope`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).ok, false);

  const wrongMethod = await fetch(`${ADMIN}/rotate`);
  assert.equal(wrongMethod.status, 404);
});
