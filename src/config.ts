/**
 * Central configuration. Everything is overridable via environment variables so
 * the server can be pointed at a different egress (SOCKS/HTTP proxy) or client.
 */

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? "0.0.0.0",

  /** Upstream API key recovered from the Vidmate APK. */
  apiKey:
    process.env.UPSTREAM_API_KEY ??
    process.env.YT_API_KEY ??
    "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",

  /** Upstream API hosts, tried in order. */
  hosts: (
    process.env.UPSTREAM_HOSTS ??
    process.env.YT_HOSTS ??
    "https://youtubei.googleapis.com"
  ).split(","),

  /**
   * Optional proxy for all outbound traffic, e.g.
   *   socks5://127.0.0.1:40000   (Cloudflare WARP via usque)
   *   socks5://127.0.0.1:40001   (WireGuard via wireproxy)
   * Leave empty for direct.
   */
  proxy: process.env.PROXY ?? process.env.HTTPS_PROXY ?? "",

  /** Request timeout for API calls (ms). */
  timeoutMs: Number(process.env.TIMEOUT_MS ?? 30000),

  /** How many times to retry a player call before giving up. */
  retries: Number(process.env.RETRIES ?? 6),

  /**
   * Loopback-only control listener. Used by the WARP rotation loop to flush the
   * visitor/player caches after the egress IP changes, since signed media URLs
   * and the visitor token belong to the old IP. `0` disables the listener.
   */
  adminHost: process.env.ADMIN_HOST ?? "127.0.0.1",
  adminPort: Number(process.env.ADMIN_PORT ?? 0),

  /**
   * Idle timeout for a single media range request (ms). googlevideo often
   * accepts a request and then sends nothing; without a deadline that request
   * pins the response open forever.
   */
  chunkTimeoutMs: Number(process.env.CHUNK_TIMEOUT_MS ?? 20000),

  /**
   * File the server touches when media ranges keep failing, so the container's
   * rotation loop re-registers WARP and mints a new egress IP. Empty disables
   * the signal (outside Docker there is no tunnel to rotate).
   * Each sandbox additionally gets `<dir>/warp-rotate-request-<index>`.
   */
  rotateRequestFile: process.env.WARP_ROTATE_REQUEST_FILE ?? "",

  /**
   * Four independent sandboxes share this one process. Each sandbox owns a
   * separate WARP device/config, SOCKS port, egress IP, visitor token and
   * player cache; requests are distributed round-robin and fail over instantly.
   */
  sandbox: {
    count: Math.max(1, Math.min(16, Number(process.env.SANDBOX_COUNT ?? 4))),
    /** Explicit comma-separated proxy per sandbox; overrides port derivation. */
    proxies: (process.env.SANDBOX_PROXIES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    /** First SOCKS port when deriving one port per sandbox from `proxy`. */
    proxyBase: Number(process.env.SANDBOX_PROXY_BASE ?? 40000),
    /** Directory holding `warp-<index>.json` WARP device configs. */
    configDir: process.env.WARP_CONFIG_DIR ?? "/data",
    /** Where each sandbox writes its own rotation-request signal. */
    rotateDir: process.env.WARP_ROTATE_DIR ?? "/tmp",
    /** Consecutive failures before a sandbox is taken out of rotation. */
    failureThreshold: Math.max(1, Number(process.env.SANDBOX_FAILURE_THRESHOLD ?? 2)),
    /** Milliseconds a tripped sandbox stays out before a probe is allowed. */
    cooldownMs: Math.max(1000, Number(process.env.SANDBOX_COOLDOWN_MS ?? 15000)),
  },

  /**
   * Client used for the player call.
   *
   * VISIONOS is the key finding: unlike IOS / ANDROID_VR / WEB, it serves the
   * *entire* media file from a flagged/datacenter IP (no ~5% preview cap) and
   * needs no PO token.
   */
  client: {
    clientName: process.env.UPSTREAM_CLIENT_NAME ?? process.env.YT_CLIENT_NAME ?? "VISIONOS",
    clientVersion: process.env.UPSTREAM_CLIENT_VERSION ?? process.env.YT_CLIENT_VERSION ?? "1.02",
    clientNameHeader: process.env.UPSTREAM_CLIENT_HEADER ?? process.env.YT_CLIENT_HEADER ?? "101",
    userAgent:
      process.env.UPSTREAM_USER_AGENT ??
      process.env.YT_USER_AGENT ??
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
    deviceMake: "Apple",
    deviceModel: "RealityDevice17,1",
    osName: "visionOS",
    osVersion: "1.3.0.22O473",
  },

  /**
   * Client for the YouTube Music catalogue (`music.youtube.com`). WEB_REMIX
   * serves browse/search/next responses with the `music*Renderer` shapes the
   * music routes parse. Keep it separate from `client`: VISIONOS headers must
   * never be sent to the music host.
   */
  music: {
    host: process.env.MUSIC_HOST ?? "https://music.youtube.com",
    apiKey:
      process.env.MUSIC_API_KEY ??
      process.env.YT_MUSIC_API_KEY ??
      "AIzaSyC9XL3ZjWddXya6X74dJoCTL-WEYFDNX30",
    clientName: process.env.MUSIC_CLIENT_NAME ?? "WEB_REMIX",
    clientVersion: process.env.MUSIC_CLIENT_VERSION ?? "1.20261115.14.00",
    clientNameHeader: process.env.MUSIC_CLIENT_HEADER ?? "67",
    userAgent:
      process.env.MUSIC_USER_AGENT ??
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  },
} as const;

export type Config = typeof config;
