/**
 * Egress-recovery handshake tests. The rotation itself lives in
 * docker/entrypoint.sh; what is testable here is the signal the app writes for
 * it, and the rate limit that keeps a burst of stalled downloads from dropping
 * the tunnel over and over.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(path.join(tmpdir(), "warp-"));
const requestFile = path.join(dir, "rotate-request");

/** config.ts reads this at import time, so it must be set first. */
process.env.WARP_ROTATE_REQUEST_FILE = requestFile;

const { requestRotation, mediaState } = await import("../dist/warp.js");

test("requestRotation asks the container to rotate, once per cooldown", () => {
  rmSync(requestFile, { force: true });
  const before = mediaState().rotations;

  assert.equal(requestRotation("itag 140 of abc: upstream answered 403 for a range request"), true);
  assert.ok(existsSync(requestFile), "the container must be told to rotate");
  const written = readFileSync(requestFile, "utf8");
  assert.match(written, /^\d{4}-\d\d-\d\dT[\d:.]+Z itag 140 of abc: upstream answered 403/);
  assert.equal(mediaState().rotations, before + 1);
  assert.equal(mediaState().lastReason, null, "a rotation request is not a stall record");

  // A second download hitting the same blocked egress must not drop the tunnel
  // again: the first rotation is still in flight.
  assert.equal(requestRotation("itag 140 of def: upstream answered 403 for a range request"), false);
  assert.equal(readFileSync(requestFile, "utf8"), written, "the queued request is left alone");
  assert.equal(mediaState().rotations, before + 1);
});

test("noteMediaStall records the failure without asking for a rotation", async () => {
  const { noteMediaStall } = await import("../dist/warp.js");
  const before = mediaState();
  noteMediaStall("itag 140 of abc: upstream answered 403 for a range request");
  const after = mediaState();

  assert.equal(after.stalls, before.stalls + 1);
  assert.match(after.lastReason, /403/);
  assert.ok(after.lastStallAt > 0);
});

test("no request file means there is nothing to rotate", () => {
  // Outside Docker there is no WARP tunnel; recovery has to report failure
  // instead of writing a file nobody reads.
  const script = `
    const { requestRotation } = await import("./dist/warp.js");
    process.stdout.write(String(requestRotation("test")));
  `;
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    env: { ...process.env, WARP_ROTATE_REQUEST_FILE: "" },
    encoding: "utf8",
  });
  assert.equal(out.stdout.trim(), "false", out.stderr);
});

test("the temporary request directory is cleaned up", () => {
  rmSync(dir, { recursive: true, force: true });
});
