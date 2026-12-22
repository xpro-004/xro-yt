/**
 * Egress health. googlevideo blocks an egress IP from its origin tier once it
 * flags it: the CDN keeps serving whatever it already has cached for an object
 * and refuses every range that would need an origin fetch. A popular video
 * therefore streams to the end while a fresh upload dies a few hundred KB in,
 * which makes it look like a size limit. No request-side change gets past it —
 * the tunnel has to come up on a different address, which
 * `docker/entrypoint.sh` does when it sees the request file written here.
 *
 * Callers must not infer success from the egress address: WARP hands out
 * several addresses at once (the `ip=` inside a signed URL often differs from
 * the one a trace request reports), so the only trustworthy signal is a media
 * range that actually succeeds. `stream.ts` polls for that.
 */
import { writeFileSync } from "node:fs";
import { config } from "./config.js";
import type { Sandbox } from "./sandbox.js";

export interface MediaState {
  /** Range requests that were refused even after re-minting the signed URL. */
  stalls: number;
  lastStallAt: number | null;
  lastReason: string | null;
  /** Rotations requested, and when the last request was written. */
  rotations: number;
  lastRotateRequestAt: number | null;
}

const state: MediaState = {
  stalls: 0,
  lastStallAt: null,
  lastReason: null,
  rotations: 0,
  lastRotateRequestAt: null,
};

/** Re-registering drops the tunnel for seconds, so concurrent stalls share one. */
const ROTATE_MIN_INTERVAL_MS = 60 * 1000;
/** Each sandbox rotates independently, with its own cooldown. */
const lastRotateBySandbox = new Map<string, number>();

export function mediaState(): MediaState {
  return { ...state };
}

export function noteMediaStall(reason: string): void {
  state.stalls += 1;
  state.lastStallAt = Date.now();
  state.lastReason = reason;
  console.warn(`media stall #${state.stalls}: ${reason}`);
}

/**
 * Ask the container for a new egress address. Returns false when there is no
 * rotation loop to talk to, or when one was requested moments ago — the caller
 * keeps polling either way, because a rotation already in flight may still fix
 * its range.
 */
export function requestRotation(reason: string, sandbox?: Sandbox): boolean {
  const file = sandbox?.rotateRequestFile ?? config.rotateRequestFile;
  if (!file) return false;
  const now = Date.now();
  const key = sandbox?.id ?? "global";
  const last = sandbox ? lastRotateBySandbox.get(key) ?? null : state.lastRotateRequestAt;
  if (last !== null && now - last < ROTATE_MIN_INTERVAL_MS) {
    return false;
  }
  try {
    writeFileSync(file, `${new Date(now).toISOString()} ${reason}\n`);
  } catch (err) {
    console.warn(`could not write WARP rotation request to ${file}: ${String(err)}`);
    return false;
  }
  state.rotations += 1;
  state.lastRotateRequestAt = now;
  if (sandbox) lastRotateBySandbox.set(key, now);
  console.warn(`requested a WARP rotation for ${key}: ${reason}`);
  return true;
}
