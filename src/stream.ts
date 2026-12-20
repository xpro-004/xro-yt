import type { Response } from "express";
import { config } from "./config.js";
import { request } from "./http.js";

/**
 * googlevideo serves a media URL reliably only in modest ranges — a single
 * long-lived request tends to stall once it passes ~8-12 MiB — but it will serve
 * any number of small sequential ranges on the same URL. So we page the file in
 * chunks and concatenate them onto the response, while honouring the client's own
 * Range header so seeking works.
 */

const CHUNK = 4 << 20; // 4 MiB
/** Small first chunk: the browser cannot render a frame until bytes arrive. */
const FIRST_CHUNK = 512 << 10; // 512 KiB
const MAX_TRIES = 8;

/**
 * Idle timeout for one chunk. googlevideo sometimes accepts a request and then
 * sends nothing; without a deadline that request pins the response open forever
 * and the client sits on a spinner with no bytes and no error.
 */
const CHUNK_TIMEOUT_MS = config.chunkTimeoutMs;

interface ClientRange {
  start: number;
  end: number;
  partial: boolean;
  /** The header asked for bytes outside the file, which HTTP answers with 416. */
  unsatisfiable?: boolean;
}

function parseRange(header: string | undefined, total: number): ClientRange {
  const whole: ClientRange = { start: 0, end: total - 1, partial: false };
  if (!header) return whole;
  const m = /bytes=(\d*)-(\d*)/.exec(header);
  if (!m) return whole;
  const [, s, e] = m;
  // "bytes=-500" is a suffix range: the last 500 bytes, not a range from 0.
  if (!s && e) {
    const want = Number(e);
    if (!Number.isFinite(want) || want <= 0) return { ...whole, partial: true, unsatisfiable: true };
    return { start: Math.max(0, total - want), end: total - 1, partial: true };
  }
  const start = s ? Number(s) : 0;
  let end = e ? Number(e) : total - 1;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return whole;
  if (end >= total) end = total - 1;
  if (start >= total || start > end) return { ...whole, partial: true, unsatisfiable: true };
  return { start, end, partial: true };
}

interface RangeResult {
  buf?: Buffer;
  /** Last status the upstream answered with, when it answered at all. */
  status?: number;
  error?: string;
}

/**
 * One range request. Returns whatever bytes arrived — possibly fewer than asked
 * for, since googlevideo can cut a response short — or why it failed.
 */
async function fetchRange(url: string, start: number, end: number): Promise<RangeResult> {
  try {
    const res = await request(url, {
      headers: { "User-Agent": config.client.userAgent, Range: `bytes=${start}-${end}` },
      proxy: config.proxy,
      timeoutMs: CHUNK_TIMEOUT_MS,
      maxRedirects: 5,
    });
    // We always send a Range, so a 206 is the only response whose body starts at
    // `start`. A 200 means the header was ignored and the body is the whole file
    // from byte 0 — buffering that for an offset would corrupt the output and
    // exhaust memory, so treat it as a failed chunk.
    if (res.status !== 206) return { status: res.status };
    return res.body.length > 0 ? { buf: res.body, status: res.status } : { status: res.status };
  } catch (err) {
    return { error: String(err instanceof Error ? err.message : err) };
  }
}

/**
 * One chunk, retried until the budget runs out. `tries` is lower for the first
 * chunk so a dead upstream fails fast instead of holding the client for the
 * whole budget.
 */
async function fetchChunk(
  url: string,
  start: number,
  end: number,
  tries = MAX_TRIES,
): Promise<RangeResult> {
  let last: RangeResult = {};
  for (let attempt = 1; attempt <= tries; attempt++) {
    last = await fetchRange(url, start, end);
    if (last.buf) return last;
    if (attempt < tries) await new Promise((r) => setTimeout(r, 300 * attempt));
  }
  return last;
}

export interface StreamHooks {
  /**
   * Re-mint the media URL. A signed URL that belongs to a retired tunnel is
   * refused exactly like a blocked one, so the first failed range is worth one
   * retry on a fresh URL. Called again for every recovery poll.
   */
  refresh?: () => Promise<string | undefined>;
  /**
   * Ask the container to move to a new egress address. Called once per
   * response, because re-registering drops the tunnel for seconds.
   */
  requestRotation?: (reason: string) => void | Promise<void>;
  /**
   * Whether `requestRotation` can actually do anything. When there is no
   * rotation target (no WARP tunnel, e.g. a bare `node dist/index.js`), the
   * 60 s recovery poll would wait for an address that never comes, so the
   * response should fail fast instead. Defaults to true when a
   * `requestRotation` hook is supplied.
   */
  canRotate?: boolean;
  /** Called once when a range still fails after recovery is exhausted. */
  onStall?: (reason: string) => void;
}

/** How long a refused response waits for a new egress before giving up. */
const RECOVERY_BUDGET_MS = Number(process.env.MEDIA_RECOVERY_MS ?? 60000);
/** Gap between recovery probes; each one costs a player call plus a range. */
const RECOVERY_POLL_MS = Number(process.env.MEDIA_RECOVERY_POLL_MS ?? 3000);

function describeFailure(r: RangeResult): string {
  if (r.status) return `upstream answered ${r.status} for a range request`;
  return r.error ? `range request failed: ${r.error}` : "range request returned no bytes";
}

export async function streamMedia(
  mediaUrl: string,
  rangeHeader: string | undefined,
  total: number,
  res: Response,
  contentType = "video/mp4",
  headOnly = false,
  hooks: StreamHooks = {},
): Promise<void> {
  // Without a byte count we cannot promise Content-Length, and guessing produces
  // an empty 200 that the browser reports as a silent, unplayable file.
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error("upstream did not report a media size");
  }
  const { start, end, partial, unsatisfiable } = parseRange(rangeHeader, total);
  const length = end - start + 1;

  const writeHeaders = () => {
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "no-store");
    if (partial) {
      res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
      res.setHeader("Content-Length", String(length));
      res.status(206);
    } else {
      res.setHeader("Content-Length", String(total));
      res.status(200);
    }
  };

  if (unsatisfiable) {
    res.setHeader("Content-Range", `bytes */${total}`);
    res.setHeader("Accept-Ranges", "bytes");
    res.status(416);
    res.end();
    return;
  }

  if (headOnly) {
    writeHeaders();
    res.end();
    return;
  }

  // Read the first chunk before committing headers. Once Content-Length is on
  // the wire the status is fixed, so a dead upstream would leave the client
  // waiting on a body that never arrives; here it can still become a clean 502.
  let url = mediaUrl;
  let refreshed = false;
  let rotationRequested = false;
  /** Shared across chunks: recovery is one wait, not one per chunk. */
  let recoveryUntil = 0;
  let lastFailure: RangeResult = {};

  const attempt = async (from: number, to: number, tries: number): Promise<Buffer | undefined> => {
    const r = await fetchChunk(url, from, to, tries);
    if (r.buf) return r.buf;
    lastFailure = r;
    return undefined;
  };

  /** Re-mint the URL and try the same range on it. */
  const remintAndTry = async (
    from: number,
    to: number,
    tries: number,
  ): Promise<Buffer | undefined> => {
    let fresh: string | undefined;
    try {
      fresh = await hooks.refresh?.();
    } catch {
      fresh = undefined;
    }
    if (!fresh) return undefined;
    url = fresh;
    return attempt(from, to, tries);
  };

  /**
   * Fetch a chunk, escalating only as far as the failure justifies: a fresh
   * signed URL first, then a new egress address.
   */
  const read = async (from: number, to: number, tries: number): Promise<Buffer | undefined> => {
    const usedUrl = url;
    const first = await attempt(from, to, tries);
    if (first) return first;

    // A prefetched chunk may still have been in flight on the retired URL; one
    // retry on the current one separates that from a refused range.
    if (refreshed && usedUrl !== url) {
      const again = await attempt(from, to, 2);
      if (again) return again;
    } else if (!refreshed && hooks.refresh) {
      refreshed = true;
      const retry = await remintAndTry(from, to, tries);
      if (retry) return retry;
    }

    // The URL is not the problem — the address it was minted from is. Ask for
    // a new one and poll: only a range that comes back proves recovery, since
    // WARP reports several addresses at once and an address can serve the CDN's
    // cached prefix while the origin still refuses everything past it.
    if (!hooks.requestRotation || !hooks.refresh) return undefined;
    // No tunnel to rotate: waiting the full budget would just hold the client
    // on a dead response, so report the failure now.
    if (hooks.canRotate === false) return undefined;
    if (!rotationRequested) {
      rotationRequested = true;
      try {
        await hooks.requestRotation(describeFailure(lastFailure));
      } catch {
        return undefined;
      }
    }
    if (!recoveryUntil) recoveryUntil = Date.now() + RECOVERY_BUDGET_MS;
    while (Date.now() < recoveryUntil) {
      if (res.destroyed || res.writableEnded) return undefined;
      const probe = await remintAndTry(from, to, 1);
      if (probe) return probe;
      if (Date.now() + RECOVERY_POLL_MS >= recoveryUntil) break;
      await new Promise((r) => setTimeout(r, RECOVERY_POLL_MS));
    }
    return undefined;
  };

  const firstEnd = Math.min(start + FIRST_CHUNK - 1, end);
  const first = await read(start, firstEnd, 3);
  if (!first) {
    hooks.onStall?.(describeFailure(lastFailure));
    throw new Error("upstream media unavailable");
  }

  writeHeaders();
  /**
   * Write a chunk and wait for backpressure to clear. Recovery can pause for
   * tens of seconds, so the wait also ends when the client hangs up — otherwise
   * a departed client would leave this response pinned open.
   */
  const writeChunk = (buf: Buffer): Promise<boolean> =>
    new Promise((resolve) => {
      if (res.destroyed || res.writableEnded) return resolve(false);
      if (res.write(buf)) return resolve(true);
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      res.once("drain", () => finish(true));
      res.once("close", () => finish(false));
    });

  if (!(await writeChunk(first))) return;

  let pos = start + first.length;
  // Fetch one chunk ahead: a single sequential chain tops out around 1 MB/s
  // because each request pays its own round-trip to googlevideo. Mid-stream
  // chunks still retry, since a single stall would otherwise kill playback.
  let ahead: Promise<Buffer | undefined> | undefined;
  while (pos <= end) {
    if (res.writableEnded || res.destroyed) return;
    const buf = await (ahead ?? read(pos, Math.min(pos + CHUNK - 1, end), 4));
    ahead = undefined;
    if (!buf) {
      // The client already holds part of the body and was promised `length`
      // bytes, so ending cleanly would leave it waiting forever. Dropping the
      // socket surfaces a truncated transfer instead of an endless spinner.
      hooks.onStall?.(describeFailure(lastFailure));
      res.destroy();
      return;
    }
    pos += buf.length;
    if (pos <= end) {
      const nextEnd = Math.min(pos + CHUNK - 1, end);
      ahead = read(pos, nextEnd, 4);
    }
    if (!(await writeChunk(buf))) return;
  }
  res.end();
}
