/**
 * Four isolated sandboxes inside one server process.
 *
 * A sandbox is a *full identity*, not just a label: it owns its own WARP device
 * config, its own loopback SOCKS5 port, its own egress IP, its own visitorData
 * token and its own player-response cache. YouTube signs media URLs against the
 * egress IP that minted them, so caches and proxies must never cross sandbox
 * boundaries.
 *
 * Requests are handed out round-robin for equal load. When a sandbox fails,
 * `SandboxPool.run()` records the failure, opens that sandbox's circuit for a
 * short cooldown, and immediately retries the same operation on the next
 * healthy sandbox before the caller ever sees an error.
 */
import { config } from "./config.js";
import type { VideoInfo } from "./innertube.js";

export type SandboxState = "healthy" | "degraded" | "down";

export interface SandboxStats {
  requests: number;
  successes: number;
  failures: number;
  failovers: number;
  lastError: string | null;
  lastUsedAt: number | null;
  lastSuccessAt: number | null;
}

interface CacheEntry<T> {
  at: number;
  value: T;
}

function errText(err: unknown): string {
  return String(err instanceof Error ? err.message : err);
}

/** Derive one proxy per sandbox, preserving the proxy scheme and credentials. */
function sandboxProxies(): string[] {
  const explicit = config.sandbox.proxies;
  if (explicit.length > 0) return explicit;

  const count = config.sandbox.count;
  const proxy = config.proxy;
  if (proxy) {
    try {
      const u = new URL(proxy);
      const port = Number(u.port);
      if (
        (u.protocol === "socks5:" || u.protocol === "socks5h:" || u.protocol === "socks4:") &&
        port === config.sandbox.proxyBase
      ) {
        return Array.from({ length: count }, (_, i) => {
          const copy = new URL(proxy);
          copy.port = String(port + i);
          return copy.toString();
        });
      }
    } catch {
      /* not a URL — fall through and share it */
    }
  }
  // Direct mode, or one externally supplied proxy: each sandbox still keeps a
  // fully separate identity (caches, circuit, counters, rotation signal).
  return Array.from({ length: count }, () => proxy);
}

export class Sandbox {
  readonly id: string;
  readonly index: number;
  readonly proxy: string;
  readonly configPath: string;
  readonly rotateRequestFile: string;

  /** Egress IP discovered through Cloudflare trace / admin registration. */
  ip: string | null = null;

  state: SandboxState = "healthy";
  consecutiveFailures = 0;
  cooldownUntil = 0;

  readonly stats: SandboxStats = {
    requests: 0,
    successes: 0,
    failures: 0,
    failovers: 0,
    lastError: null,
    lastUsedAt: null,
    lastSuccessAt: null,
  };

  /** Per-sandbox InnerTube identity: visitor token and signed player URLs. */
  visitorCache: CacheEntry<string> | undefined;
  readonly infoCache = new Map<string, CacheEntry<VideoInfo>>();

  constructor(index: number, proxy: string) {
    this.index = index;
    this.id = `sandbox-${index}`;
    this.proxy = proxy;
    this.configPath = `${config.sandbox.configDir.replace(/\/$/, "")}/warp-${index}.json`;
    this.rotateRequestFile = config.rotateRequestFile
      ? `${config.sandbox.rotateDir.replace(/\/$/, "")}/warp-rotate-request-${index}`
      : "";
  }

  /** True when this sandbox may take a new request right now. */
  isAvailable(): boolean {
    if (this.state === "healthy") return true;
    if (Date.now() >= this.cooldownUntil) {
      // Half-open: allow exactly one probe request to see if it recovered.
      this.state = "degraded";
      return true;
    }
    return false;
  }

  noteRequest(): void {
    this.stats.requests += 1;
    this.stats.lastUsedAt = Date.now();
  }

  noteSuccess(): void {
    this.consecutiveFailures = 0;
    this.cooldownUntil = 0;
    this.state = "healthy";
    this.stats.successes += 1;
    this.stats.lastSuccessAt = Date.now();
  }

  noteFailure(err: unknown): void {
    this.consecutiveFailures += 1;
    this.stats.failures += 1;
    this.stats.lastError = errText(err);
    if (this.consecutiveFailures >= config.sandbox.failureThreshold) {
      this.state = "down";
      this.cooldownUntil = Date.now() + config.sandbox.cooldownMs;
    }
  }

  /** Force a sandbox back into rotation (used by the admin/rotation loop). */
  reset(): void {
    this.flushCaches();
    this.consecutiveFailures = 0;
    this.cooldownUntil = 0;
    this.state = "healthy";
  }

  flushCaches(): void {
    this.visitorCache = undefined;
    this.infoCache.clear();
  }

  invalidateVideo(videoId: string): void {
    this.infoCache.delete(videoId);
  }

  toJSON() {
    return {
      id: this.id,
      index: this.index,
      proxy: this.proxy || "direct",
      configPath: this.configPath,
      ip: this.ip,
      state: this.state,
      available: this.isAvailable(),
      cooldownMs: Math.max(0, this.cooldownUntil - Date.now()),
      consecutiveFailures: this.consecutiveFailures,
      cachedVideos: this.infoCache.size,
      visitorCached: Boolean(this.visitorCache),
      stats: { ...this.stats },
    };
  }
}

export interface PoolResult<T> {
  value: T;
  sandbox: Sandbox;
  attempts: number;
  /** True when the first sandbox failed and another took over. */
  switched: boolean;
}

/** Rethrown when a response is already committed and failover is impossible. */
export class NoFailoverError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    super(errText(cause));
    this.name = "NoFailoverError";
    this.cause = cause;
  }
}

export interface RunOptions {
  /** Try this many distinct sandboxes at most (default: all of them). */
  maxAttempts?: number;
  /** Try this sandbox first (used to pin a download to its minting identity). */
  prefer?: Sandbox;
}

export class SandboxPool {
  readonly sandboxes: Sandbox[];
  private cursor = 0;

  constructor(proxies = sandboxProxies()) {
    if (proxies.length === 0) throw new Error("at least one sandbox is required");
    this.sandboxes = proxies.map((proxy, index) => new Sandbox(index, proxy));
  }

  get size(): number {
    return this.sandboxes.length;
  }

  get(id: string): Sandbox | undefined {
    return this.sandboxes.find((s) => s.id === id);
  }

  byIndex(index: number): Sandbox | undefined {
    return this.sandboxes[index];
  }

  /**
   * Strict round-robin over healthy sandboxes for equal load distribution.
   * If every sandbox is in cooldown, fall back to the next in line so a probe
   * request can bring one back rather than returning an error unconditionally.
   */
  next(exclude?: Sandbox): Sandbox {
    const n = this.sandboxes.length;
    for (let step = 0; step < n; step++) {
      const sb = this.sandboxes[(this.cursor + step) % n];
      if (sb !== exclude && sb.isAvailable()) {
        this.cursor = (sb.index + 1) % n;
        return sb;
      }
    }
    for (let step = 0; step < n; step++) {
      const sb = this.sandboxes[(this.cursor + step) % n];
      if (sb !== exclude) {
        this.cursor = (sb.index + 1) % n;
        return sb;
      }
    }
    return this.sandboxes[this.cursor++ % n];
  }

  /**
   * Run an upstream operation with instant failover. On failure the sandbox's
   * circuit is tripped (after `failureThreshold`) and the next healthy sandbox
   * is tried immediately, up to `maxAttempts` distinct sandboxes.
   */
  async run<T>(fn: (sandbox: Sandbox) => Promise<T>, opts: RunOptions = {}): Promise<PoolResult<T>> {
    const maxAttempts = Math.min(this.size, Math.max(1, opts.maxAttempts ?? this.size));
    const tried = new Set<Sandbox>();
    let lastErr: unknown;
    let first: Sandbox | undefined;
    let attempts = 0;

    while (tried.size < maxAttempts) {
      // An explicit pin (e.g. `?sandbox=` on a media URL) always goes first
      // while it is healthy, so signed URLs stay on the identity that minted them.
      const preferred = opts.prefer;
      const sb = preferred && !tried.has(preferred) && preferred.isAvailable()
        ? preferred
        : this.next();
      if (tried.has(sb)) {
        // Every eligible sandbox has been tried; allow one last probe on an
        // excluded one only if we have not reached maxAttempts.
        const fallback = this.sandboxes.find((s) => !tried.has(s));
        if (!fallback) break;
        tried.add(fallback);
        attempts++;
        fallback.noteRequest();
        try {
          const value = await fn(fallback);
          fallback.noteSuccess();
          return { value, sandbox: fallback, attempts, switched: first !== fallback };
        } catch (err) {
          if (err instanceof NoFailoverError || (err as { retryable?: boolean })?.retryable === false) throw err;
          lastErr = err;
          fallback.noteFailure(err);
          continue;
        }
      }
      first ??= sb;
      tried.add(sb);
      attempts++;
      sb.noteRequest();
      try {
        const value = await fn(sb);
        sb.noteSuccess();
        return { value, sandbox: sb, attempts, switched: first !== sb };
      } catch (err) {
        if (err instanceof NoFailoverError || (err as { retryable?: boolean })?.retryable === false) throw err;
        lastErr = err;
        sb.noteFailure(err);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  flushAll(): void {
    for (const sb of this.sandboxes) sb.flushCaches();
  }

  flushOne(id: string): boolean {
    const sb = this.get(id);
    if (!sb) return false;
    sb.reset();
    return true;
  }

  health() {
    return {
      count: this.size,
      healthy: this.sandboxes.filter((s) => s.state === "healthy").length,
      sandboxes: this.sandboxes.map((s) => s.toJSON()),
    };
  }
}

/** Process-wide pool shared by all routes. */
export const pool = new SandboxPool();

/** Flush every sandbox cache (called after any egress rotation). */
export function flushCaches(id?: string): void {
  if (id) pool.flushOne(id);
  else pool.flushAll();
}
