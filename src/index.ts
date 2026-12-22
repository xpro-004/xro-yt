import express, { type Request, type Response } from "express";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { config } from "./config.js";
import {
  browsePlaylist,
  getVideoInfo,
  invalidateVideo,
  parsePlaylistId,
  searchYouTube,
  type FormatInfo,
  type SearchType,
} from "./innertube.js";
import { streamMedia } from "./stream.js";
import { mediaState, noteMediaStall, requestRotation } from "./warp.js";
import { pool, flushCaches, NoFailoverError, type Sandbox } from "./sandbox.js";
import { renderHome } from "./home.js";
import { isRadioMix, musicMixQueue } from "./music.js";
import { musicRouter } from "./music-routes.js";
import { upstreamCatalog } from "./catalog.js";
import { docsPayload, renderDocs } from "./docs.js";

const app = express();
app.use(express.json());

const startedAt = Date.now();

/** Browsers get a page; everyone else gets JSON. */
function wantsHtml(req: Request): boolean {
  if (req.query.json !== undefined) return false;
  const accept = String(req.headers.accept ?? "");
  return accept.includes("text/html");
}

/**
 * Execute an operation on a sandbox from the pool. Headers are set at the start
 * of each attempt, so a failed sandbox (which never sent a response) is
 * transparently retried on the next healthy sandbox with updated headers.
 * `?sandbox=<id>` (or `X-Sandbox-Pin`) pins a request to the subsystem that
 * minted its signed URL — essential on stateless Vercel functions.
 */
function viaSandbox(
  req: Request,
  res: Response,
  fn: (sandbox: Sandbox) => Promise<void>,
): Promise<void> {
  const pin = String(req.query.sandbox ?? req.headers["x-sandbox-pin"] ?? "");
  let attempt = 0;
  return pool
    .run(
      async (sb) => {
        attempt += 1;
        res.setHeader("X-Sandbox", sb.id);
        res.setHeader("X-Sandbox-IP", sb.ip ?? "unknown");
        res.setHeader("X-Sandbox-Attempts", String(attempt));
        res.setHeader("X-Sandbox-Failover", attempt > 1 ? "1" : "0");
        await fn(sb);
      },
      { prefer: pin ? pool.get(pin) : undefined },
    )
    .then(() => undefined);
}

/** Pin an internal URL to the subsystem that minted its signed media URL. */
function pinned(base: string, path: string, sb: Sandbox): string {
  return `${base}${path}&sandbox=${encodeURIComponent(sb.id)}`;
}

function fmtPublic(base: string, sb: Sandbox, v: { videoId: string }, f: FormatInfo) {
  return {
    itag: f.itag,
    kind: f.kind,
    quality: f.quality,
    container: f.container,
    codec: f.codec,
    bitrate: f.bitrate,
    contentLength: f.contentLength,
    fps: f.fps,
    width: f.width,
    height: f.height,
    audioSampleRate: f.audioSampleRate,
    /** Direct googlevideo URL (short-lived; `expiresInSeconds` tells you how long). */
    directUrl: f.url,
    /** Same file, proxied through this sandbox — use this one from a browser. */
    proxyUrl: pinned(base, `/api/download?v=${encodeURIComponent(v.videoId)}&itag=${f.itag}`, sb),
  };
}

function baseUrl(req: Request): string {
  const proto = (req.headers["x-forwarded-proto"] as string) ?? req.protocol;
  return `${proto}://${req.get("host")}`;
}

app.get("/", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.type("html").send(renderHome());
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    platform: process.env.VERCEL ? "vercel" : "node",
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    client: config.client.clientName,
    clientVersion: config.client.clientVersion,
    musicClient: config.music.clientName,
    proxy: config.proxy || "direct",
    host: config.hosts[0],
    media: mediaState(),
    sandboxes: pool.health(),
  });
});

/**
 * GET /api — catalogue of every upstream API this server calls, with the client,
 * params and proxy requirement for each.
 */
app.get("/api", (_req, res) => {
  const apis = upstreamCatalog();
  res.json({
    ok: true,
    name: "vidmate-yt-api",
    videoClient: `${config.client.clientName} ${config.client.clientVersion}`,
    musicClient: `${config.music.clientName} ${config.music.clientVersion}`,
    proxy: config.proxy || "direct",
    count: apis.length,
    apis,
    routes: [
      "GET /",
      "GET /health",
      "GET /api",
      "GET /api/doc",
      "GET /api/search?q=",
      "GET /api/info?v=",
      "GET /api/playlist?list=",
      "GET /api/link?v=",
      "GET /api/download?v=&itag=",
      "GET /api/music/search?q=&type=",
      "GET /api/music/home",
      "GET /api/music/artist?id=",
      "GET /api/music/artist/songs?id=",
      "GET /api/music/album?id=",
      "GET /api/music/playlist?id=",
      "GET /api/music/song?id=",
      "GET /api/music/lyrics?id=",
      "GET /api/music/trending",
      "GET /api/music/radio?id=",
    ],
  });
});

app.use("/api/music", musicRouter);

/**
 * GET /api/doc — the site's API reference. Browsers get a page listing every
 * route; everything else gets the same content as JSON. Add `?json` to force
 * JSON in a browser.
 */
app.get("/api/doc", (req: Request, res: Response) => {
  const base = baseUrl(req);
  if (wantsHtml(req)) {
    res.type("html").send(renderDocs(base));
    return;
  }
  res.json(docsPayload(base));
});

/**
 * GET /api/info?v=<id|url>[&format=video|audio|muxed][&maxHeight=1080]
 * Returns metadata plus every format with direct and proxied download links.
 * Without `v`: browsers get the UI, other clients get a pointer to /api/doc.
 */
app.get("/api/info", async (req: Request, res: Response) => {
  const input = String(req.query.v ?? req.query.url ?? req.query.id ?? "").trim();
  if (!input) {
    if (wantsHtml(req)) {
      res.type("html").send(renderHome());
      return;
    }
    res.json({
      ok: true,
      hint: "pass ?v=<id|url> for video info; see /api/doc for the full reference",
      docs: `${baseUrl(req)}/api/doc`,
    });
    return;
  }
  try {
    await viaSandbox(req, res, async (sb) => {
      const info = await getVideoInfo(input, { sandbox: sb, retries: 1 });
      const base = baseUrl(req);
      const kind = req.query.format ? String(req.query.format) : undefined;
      const maxHeight = req.query.maxHeight ? Number(req.query.maxHeight) : undefined;
      // The player response carries no playlist id, so it can only come from the
      // URL the caller passed (watch?v=X&list=Y) or an explicit ?list=.
      const playlistId = parsePlaylistId(String(req.query.list ?? input));

      let formats = info.formats;
      if (kind) formats = formats.filter((f) => f.kind === kind);
      if (maxHeight) formats = formats.filter((f) => !f.height || f.height <= maxHeight);

      res.json({
        ok: true,
        video: {
          videoId: info.videoId,
          title: info.title,
          author: info.author,
          lengthSeconds: info.lengthSeconds,
          viewCount: info.viewCount,
        },
        playlistId,
        playlistUrl: playlistId ? `${base}/api/playlist?list=${encodeURIComponent(playlistId)}` : undefined,
        hlsManifestUrl: info.hlsManifestUrl,
        dashManifestUrl: info.dashManifestUrl,
        expiresInSeconds: info.expiresInSeconds,
        count: formats.length,
        formats: formats.map((f) => fmtPublic(base, sb, info, f)),
      });
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});

/**
 * GET /api/search?q=<query>[&type=video|channel|playlist|all][&continuation=<token>]
 * Searches YouTube and returns results with ready-to-use video/download links.
 * Pass the returned `continuation` back to fetch the next page.
 */
app.get("/api/search", async (req: Request, res: Response) => {
  const q = String(req.query.q ?? req.query.query ?? req.query.search ?? "").trim();
  const continuation = req.query.continuation ? String(req.query.continuation) : undefined;
  const typeParam = String(req.query.type ?? "video").toLowerCase();
  if (!["video", "channel", "playlist", "all"].includes(typeParam)) {
    res.status(400).json({ ok: false, error: "invalid type; use video|channel|playlist|all" });
    return;
  }
  if (!q && !continuation) {
    res.status(400).json({ ok: false, error: "missing query param: q" });
    return;
  }
  try {
    await viaSandbox(req, res, async (sb) => {
      const search = await searchYouTube(q, {
        type: typeParam as SearchType,
        continuation,
        sandbox: sb,
      });
      const base = baseUrl(req);
      const results = search.results.map((r) => {
        if (r.kind === "video") {
          return {
            ...r,
            url: `https://www.youtube.com/watch?v=${r.videoId}`,
            infoUrl: `${base}/api/info?v=${encodeURIComponent(r.videoId)}`,
            /** Best playable track, proxied (VISIONOS returns no muxed track). */
            downloadUrl: `${base}/api/link?v=${encodeURIComponent(r.videoId)}`,
            /** Audio-only, proxied. */
            audioUrl: `${base}/api/link?v=${encodeURIComponent(r.videoId)}&format=audio`,
            /** Everything: formats, direct URLs, proxied links. */
            linkUrl: `${base}/api/link?v=${encodeURIComponent(r.videoId)}`,
          };
        }
        if (r.kind === "playlist") {
          return {
            ...r,
            url: `https://www.youtube.com/playlist?list=${r.playlistId}`,
            /** Playlist contents, resolved by this API. */
            playlistUrl: `${base}/api/playlist?list=${encodeURIComponent(r.playlistId)}`,
          };
        }
        return { ...r, url: `https://www.youtube.com/channel/${r.channelId}` };
      });

      res.json({
        ok: true,
        query: search.query,
        type: search.type,
        count: results.length,
        continuation: search.continuation ?? null,
        continuations: search.continuations ?? null,
        results,
      });
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});

/**
 * GET /api/playlist?list=<id|url>[&continuation=<token>]
 * Resolves a playlist (or an album / mix) to its videos. Accepts a bare id,
 * any URL carrying `list=`, or a `/playlist?list=` link.
 */
app.get("/api/playlist", async (req: Request, res: Response) => {
  const input = String(req.query.list ?? req.query.id ?? req.query.playlistId ?? "").trim();
  const continuation = req.query.continuation ? String(req.query.continuation) : undefined;
  if (!input && !continuation) {
    res.status(400).json({ ok: false, error: "missing query param: list" });
    return;
  }
  try {
    await viaSandbox(req, res, async (sb) => {
      const base = baseUrl(req);
      const requested = input ? parsePlaylistId(input) : undefined;

      // Radio mixes are generated per video and `/browse` rejects them with 400
      // INVALID_ARGUMENT, so they are served from the WEB_REMIX queue instead.
      if (requested && isRadioMix(requested)) {
        const mix = await musicMixQueue(requested, continuation, sb);
        if (mix.items.length === 0 && !mix.continuation) {
          res.status(404).json({ ok: false, error: `mix ${requested} returned no tracks` });
          return;
        }
        const seed = mix.items[0];
        res.json({
          ok: true,
          kind: "mix",
          playlistId: requested,
          seedVideoId: mix.seedVideoId,
          title: seed ? `Mix - ${seed.title}` : "YouTube Mix",
          url: `https://www.youtube.com/watch?v=${mix.seedVideoId}&list=${requested}`,
          count: mix.items.length,
          continuation: mix.continuation ?? null,
          items: mix.items.map((v, i) => ({
            kind: "playlistVideo" as const,
            index: i + 1,
            ...v,
            url: `https://www.youtube.com/watch?v=${v.videoId}&list=${requested}`,
            infoUrl: `${base}/api/info?v=${encodeURIComponent(v.videoId)}`,
            downloadUrl: `${base}/api/link?v=${encodeURIComponent(v.videoId)}`,
            audioUrl: `${base}/api/link?v=${encodeURIComponent(v.videoId)}&format=audio`,
          })),
        });
        return;
      }

      const pl = await browsePlaylist(input, continuation, sb);
      if (pl.items.length === 0 && !pl.continuation) {
        res.status(404).json({ ok: false, error: `no videos found for playlist ${pl.playlistId}` });
        return;
      }
      res.json({
        ok: true,
        playlistId: pl.playlistId,
        title: pl.title,
        owner: pl.owner,
        ownerId: pl.ownerId,
        videoCount: pl.videoCount,
        videoCountText: pl.videoCountText,
        description: pl.description,
        thumbnail: pl.thumbnail,
        url: `https://www.youtube.com/playlist?list=${pl.playlistId}`,
        count: pl.items.length,
        continuation: pl.continuation ?? null,
        items: pl.items.map((v) => ({
          ...v,
          url: `https://www.youtube.com/watch?v=${v.videoId}&list=${pl.playlistId}`,
          infoUrl: `${base}/api/info?v=${encodeURIComponent(v.videoId)}&list=${encodeURIComponent(pl.playlistId)}`,
          downloadUrl: `${base}/api/link?v=${encodeURIComponent(v.videoId)}`,
          audioUrl: `${base}/api/link?v=${encodeURIComponent(v.videoId)}&format=audio`,
        })),
      });
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});

/**
 * GET /api/link?v=<id|url>[&itag=][&quality=best|1080|720|360][&format=]
 * Returns a single best-matching download link.
 */
app.get("/api/link", async (req: Request, res: Response) => {
  const input = String(req.query.v ?? req.query.url ?? req.query.id ?? "").trim();
  if (!input) {
    res.status(400).json({ ok: false, error: "missing query param: v (video id or URL)" });
    return;
  }
  try {
    await viaSandbox(req, res, async (sb) => {
      const info = await getVideoInfo(input, { sandbox: sb, retries: 1 });
      const base = baseUrl(req);
      const itag = req.query.itag ? Number(req.query.itag) : undefined;
      const wantKind = req.query.format ? String(req.query.format) : "video";
      const quality = String(req.query.quality ?? "best").toLowerCase();
      const playlistId = parsePlaylistId(String(req.query.list ?? input));

      // Copy: this array is sorted below and getVideoInfo() hands out a cached,
      // shared VideoInfo, so sorting in place would reorder it for every caller.
      let candidates = [...info.formats];
      if (itag) {
        candidates = candidates.filter((f) => f.itag === itag);
      } else {
        const matchKind = wantKind === "any" ? candidates : candidates.filter((f) => f.kind === wantKind);
        // VISIONOS never returns a muxed track, so fall back to the best video-only
        // track when the caller asks for one.
        candidates = matchKind.length > 0 || wantKind !== "muxed" ? matchKind : candidates.filter((f) => f.kind !== "audio");
        if (quality !== "best" && quality !== "worst") {
          const h = Number(quality);
          if (!Number.isNaN(h)) candidates = candidates.filter((f) => !f.height || f.height <= h);
        }
      }
      if (candidates.length === 0) {
        res.status(404).json({ ok: false, error: "no format matched the request" });
        return;
      }
      candidates.sort((a, b) => b.bitrate - a.bitrate);
      const chosen = quality === "worst" ? candidates[candidates.length - 1] : candidates[0];

      // Audio track that pairs with the chosen video (best audio, or lowest for "worst").
      const audio = info.formats
        .filter((f) => f.kind === "audio")
        .sort((a, b) => b.bitrate - a.bitrate);
      const audioChosen = quality === "worst" ? audio[audio.length - 1] : audio[0];

      res.json({
        ok: true,
        video: {
          videoId: info.videoId,
          title: info.title,
          author: info.author,
          lengthSeconds: info.lengthSeconds,
        },
        playlistId,
        playlistUrl: playlistId ? `${base}/api/playlist?list=${encodeURIComponent(playlistId)}` : undefined,
        expiresInSeconds: info.expiresInSeconds,
        selected: {
          video: chosen ? fmtPublic(base, sb, info, chosen) : null,
          audio: chosen?.kind === "muxed" ? null : audioChosen ? fmtPublic(base, sb, info, audioChosen) : null,
        },
        /** Best single link: proxied video (muxed if available), pinned to sb. */
        downloadUrl: chosen
          ? pinned(base, `/api/download?v=${encodeURIComponent(info.videoId)}&itag=${chosen.itag}`, sb)
          : null,
        directUrl: chosen?.url ?? null,
        audioUrl: chosen?.kind === "muxed" || !audioChosen
          ? null
          : pinned(base, `/api/download?v=${encodeURIComponent(info.videoId)}&itag=${audioChosen.itag}`, sb),
        audioDirectUrl: chosen?.kind === "muxed" || !audioChosen ? null : audioChosen.url,
      });
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
  }
});

/**
 * GET /api/download?v=<id|url>&itag=<itag>
 * Streams the media through the sandbox that minted the URL, with Range support
 * (seekable, no CORS problems). Add &dl=1 to force a file download.
 */
app.get("/api/download", async (req: Request, res: Response) => {
  const input = String(req.query.v ?? req.query.url ?? req.query.id ?? "").trim();
  const itag = Number(req.query.itag);
  if (!input || Number.isNaN(itag)) {
    if (wantsHtml(req)) {
      res.type("html").send(renderHome());
      return;
    }
    res.status(400).json({ ok: false, error: "missing query params: v and itag" });
    return;
  }
  // Set when a range was refused even after re-minting the URL: the sandbox's
  // egress IP is being throttled, so the only cure is a new one (requested by
  // noteMediaStall) and the caller should come back rather than be told the
  // media is gone.
  let throttled = false;
  try {
    await viaSandbox(req, res, async (sb) => {
      const info = await getVideoInfo(input, { sandbox: sb, retries: 1 });
      const fmt = info.formats.find((f) => f.itag === itag);
      if (!fmt) {
        res.status(404).json({ ok: false, error: `itag ${itag} not available` });
        return;
      }
      if (req.query.dl) {
        const ext = fmt.container || (fmt.kind === "audio" ? "m4a" : "mp4");
        const safe = info.title.replace(/[^\w.\- ]+/g, "_").slice(0, 80) || info.videoId;
        res.setHeader("Content-Disposition", `attachment; filename="${safe}_${fmt.quality}_${itag}.${ext}"`);
      }
      try {
        await streamMedia(fmt.url, req.headers.range, fmt.contentLength, res, fmt.mimeType, req.method === "HEAD", {
          // Every sandbox has its own proxy; the signed URL must be fetched
          // through the same identity that minted it.
          proxy: sb.proxy,
          // A refused range is often just a signed URL from a tunnel that has
          // been replaced, so re-mint once before calling the egress dead.
          refresh: async () => {
            invalidateVideo(info.videoId, sb);
            // Short budget: while the tunnel is down every attempt fails, and the
            // full retry chain would delay the rotation request by ~15 s.
            const fresh = await getVideoInfo(info.videoId, { retries: 2, sandbox: sb });
            return fresh.formats.find((f) => f.itag === itag)?.url;
          },
          // Refused even on a fresh URL: googlevideo is blocking this sandbox's
          // egress at its origin. Ask for a new address and keep polling with
          // fresh URLs until a range lands, so the download resumes in place.
          requestRotation: (reason) => {
            requestRotation(`${sb.id}: ${reason}`, sb);
          },
          onStall: (reason) => {
            throttled = true;
            noteMediaStall(`${sb.id} itag ${itag} of ${info.videoId}: ${reason}`);
          },
        });
      } catch (err) {
        // Once headers are on the wire the status is fixed: another sandbox
        // cannot take over this response. Let the outer handler close it.
        if (res.headersSent) throw new NoFailoverError(err);
        throw err;
      }
    });
  } catch (err) {
    if (!res.headersSent) {
      if (throttled) {
        res.setHeader("Retry-After", "30");
        res.status(503).json({
          ok: false,
          error:
            "egress IP is blocked by googlevideo and a new one could not be brought up in time — retry in about 30 seconds",
          retryAfterSeconds: 30,
        });
      } else {
        res.status(502).json({ ok: false, error: String(err instanceof Error ? err.message : err) });
      }
    } else {
      res.end();
    }
  }
});

/**
 * Unknown routes: HTML page for browsers, JSON route list for everything else.
 */
app.use((req, res) => {
  if (wantsHtml(req)) {
    res.status(404).type("html").send(renderHome());
    return;
  }
  res.status(404).json({
    ok: false,
    error: "not found",
    routes: [
      "GET /",
      "GET /health",
      "GET /api",
      "GET /api/doc",
      "GET /api/search?q=",
      "GET /api/info?v=",
      "GET /api/playlist?list=",
      "GET /api/link?v=",
      "GET /api/download?v=&itag=",
      "GET /api/music/search?q=&type=",
      "GET /api/music/home",
      "GET /api/music/artist?id=",
      "GET /api/music/artist/songs?id=",
      "GET /api/music/album?id=",
      "GET /api/music/playlist?id=",
      "GET /api/music/song?id=",
      "GET /api/music/lyrics?id=",
      "GET /api/music/trending",
      "GET /api/music/radio?id=",
    ],
  });
});

/**
 * Loopback-only control listener. The WARP rotation loop POSTs /rotate after it
 * re-registers a sandbox's tunnel (optionally `?id=sandbox-2`) so cached signed
 * URLs and the visitor token (both bound to the previous egress IP) are
 * discarded. Bound to 127.0.0.1 and disabled when ADMIN_PORT=0, so it is never
 * reachable from outside the host.
 */
function startAdminListener(): void {
  if (config.adminPort <= 0) return;
  const admin = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    const u = new URL(req.url ?? "/", `http://${config.adminHost}`);
    if (req.method === "POST" && u.pathname === "/rotate") {
      const id = u.searchParams.get("id") ?? u.searchParams.get("sandbox") ?? undefined;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        // The WARP rotation loop reports the newly minted egress IP here.
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (id && typeof body.ip === "string") {
            const sb = pool.get(id);
            if (sb) sb.ip = body.ip;
          }
        } catch {
          /* an empty or non-JSON body is fine */
        }
        flushCaches(id);
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true, flushed: true, ...(id ? { sandbox: id } : {}) }));
      });
      return;
    }
    if (req.method === "GET" && (u.pathname === "/health" || u.pathname === "/sandboxes")) {
      res.statusCode = 200;
      res.end(JSON.stringify(u.pathname === "/health" ? { ok: true } : pool.health()));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  admin.on("error", (err) => {
    console.error(`admin listener on ${config.adminHost}:${config.adminPort} failed: ${String(err)}`);
  });
  admin.listen(config.adminPort, config.adminHost, () => {
    console.log(`  admin  : http://${config.adminHost}:${config.adminPort} (loopback)`);
  });
}

/**
 * In Vercel serverless the module is imported by `api/index.js` as a request
 * listener — never bind a port or the loopback admin listener there.
 */
const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1]!)).href === import.meta.url;

if (isMain) {
  app.listen(config.port, config.host, () => {
    console.log(`vidmate-yt-api listening on http://${config.host}:${config.port}`);
    console.log(`  client : ${config.client.clientName} ${config.client.clientVersion} (name ${config.client.clientNameHeader})`);
    console.log(`  proxy  : ${config.proxy || "direct"}`);
    console.log(`  host   : ${config.hosts[0]}`);
    console.log(`  sandbox: ${pool.size} (${pool.sandboxes.map((s) => `${s.id}=${s.proxy || "direct"}`).join(", ")})`);
  });
  startAdminListener();
}

export default app;
