import { config } from "./config.js";
import { requestJson } from "./http.js";

/** Subset of the InnerTube player response we care about. */
export interface RawFormat {
  itag: number;
  url?: string;
  mimeType?: string;
  bitrate?: number;
  contentLength?: string;
  qualityLabel?: string;
  audioQuality?: string;
  audioSampleRate?: string;
  fps?: number;
  width?: number;
  height?: number;
}

export interface PlayerResponse {
  playabilityStatus?: { status?: string; reason?: string };
  streamingData?: {
    expiresInSeconds?: string;
    formats?: RawFormat[];
    adaptiveFormats?: RawFormat[];
    hlsManifestUrl?: string;
    dashManifestUrl?: string;
  };
  videoDetails?: {
    videoId?: string;
    title?: string;
    lengthSeconds?: string;
    author?: string;
    viewCount?: string;
    shortDescription?: string;
  };
}

export interface FormatInfo {
  itag: number;
  url: string;
  mimeType: string;
  /** "video" | "audio" | "muxed" */
  kind: "video" | "audio" | "muxed";
  container: string;
  codec: string;
  quality: string;
  bitrate: number;
  contentLength: number;
  fps?: number;
  width?: number;
  height?: number;
  audioSampleRate?: string;
}

export interface VideoInfo {
  videoId: string;
  title: string;
  author: string;
  lengthSeconds: number;
  viewCount: number;
  hlsManifestUrl?: string;
  dashManifestUrl?: string;
  expiresInSeconds: number;
  formats: FormatInfo[];
}

const CLIENT_HEADERS = (visitorData: string): Record<string, string> => ({
  "Content-Type": "application/json",
  "User-Agent": config.client.userAgent,
  "X-Youtube-Client-Name": config.client.clientNameHeader,
  "X-Youtube-Client-Version": config.client.clientVersion,
  "X-Goog-Visitor-Id": visitorData,
  "X-Goog-Api-Format-Version": "2",
  "Accept-Language": "en-US,en;q=0.9",
  ...(config.cookie ? { Cookie: config.cookie } : {}),
});

/** Extract a video id from a raw id or any common YouTube URL form. */
export function parseVideoId(input: string): string {
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.hostname === "youtu.be") return u.pathname.slice(1, 12);
    const v = u.searchParams.get("v");
    if (v) return v;
    const m = u.pathname.match(/\/(?:embed|shorts|live|v)\/([A-Za-z0-9_-]{11})/);
    if (m) return m[1];
  } catch {
    /* not a URL */
  }
  throw new Error(`Could not parse a video id from: ${input}`);
}

const PLAYLIST_ID_RE = /^(?:PL|UU|OLAK5uy_|LL|FL|RD|WL)[A-Za-z0-9_-]{10,}$/;

/**
 * Extract a playlist id from a raw id or any YouTube URL that carries `list=`.
 * Returns undefined when the input has no playlist, so callers can treat
 * "video in a playlist" and "bare video" uniformly.
 */
export function parsePlaylistId(input: string): string | undefined {
  const s = input.trim();
  if (PLAYLIST_ID_RE.test(s)) return s;
  try {
    const u = new URL(s);
    const list = u.searchParams.get("list");
    if (list && PLAYLIST_ID_RE.test(list)) return list;
    // /playlist?list= is covered above; also accept /browse/VL... paths.
    const m = u.pathname.match(/\/browse\/(VL[A-Za-z0-9_-]+)/);
    if (m) return m[1].slice(2);
  } catch {
    /* not a URL */
  }
  return undefined;
}

function clientContext(visitorData: string) {
  return {
    client: {
      clientName: config.client.clientName,
      clientVersion: config.client.clientVersion,
      deviceMake: config.client.deviceMake,
      deviceModel: config.client.deviceModel,
      osName: config.client.osName,
      osVersion: config.client.osVersion,
      hl: "en",
      gl: "US",
      visitorData,
    },
  };
}

/** Search result filter sent as `params` (base64 protobuf). */
export type SearchType = "video" | "channel" | "playlist" | "all";

const SEARCH_PARAMS: Record<Exclude<SearchType, "all">, string> = {
  video: "EgIQAQ==",
  channel: "EgIQAg==",
  playlist: "EgIQAw==",
};

/**
 * VISIONOS honours only the last type in a multi-type `params` blob, so `all`
 * cannot be a single request. Run the three types in parallel and interleave
 * them, which keeps the top of the list close to YouTube's own ordering while
 * guaranteeing playlists and channels are present.
 */
async function searchAll(query: string): Promise<SearchResults> {
  const types: Exclude<SearchType, "all">[] = ["video", "channel", "playlist"];
  const settled = await Promise.allSettled(types.map((t) => searchYouTube(query, { type: t })));

  const buckets: SearchResult[][] = [];
  const continuations: Partial<Record<Exclude<SearchType, "all">, string>> = {};
  let firstError: unknown;

  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      buckets.push(r.value.results);
      if (r.value.continuation) continuations[types[i]] = r.value.continuation;
    } else {
      buckets.push([]);
      firstError ??= r.reason;
    }
  });

  if (buckets.every((b) => b.length === 0) && firstError) throw firstError;

  const merged: SearchResult[] = [];
  const seen = new Set<string>();
  const keyOf = (r: SearchResult) =>
    r.kind === "video" ? `v${r.videoId}` : r.kind === "channel" ? `c${r.channelId}` : `p${r.playlistId}`;
  const longest = Math.max(0, ...buckets.map((b) => b.length));
  for (let i = 0; i < longest; i++) {
    for (const bucket of buckets) {
      const item = bucket[i];
      if (!item) continue;
      const k = keyOf(item);
      if (seen.has(k)) continue;
      seen.add(k);
      merged.push(item);
    }
  }

  return {
    query,
    type: "all",
    count: merged.length,
    results: merged,
    continuations: Object.keys(continuations).length > 0 ? continuations : undefined,
  };
}

export interface SearchVideoResult {
  kind: "video";
  videoId: string;
  title: string;
  channel: string;
  channelId?: string;
  lengthSeconds: number;
  lengthText?: string;
  viewCount?: number;
  viewCountText?: string;
  publishedTimeText?: string;
  thumbnail?: string;
}

export interface SearchChannelResult {
  kind: "channel";
  channelId: string;
  title: string;
  handle?: string;
  subscriberCountText?: string;
  thumbnail?: string;
}

export interface SearchPlaylistResult {
  kind: "playlist";
  playlistId: string;
  title: string;
  channel?: string;
  videoCountText?: string;
  thumbnail?: string;
}

export type SearchResult = SearchVideoResult | SearchChannelResult | SearchPlaylistResult;

export interface SearchResults {
  query: string;
  type: SearchType;
  count: number;
  results: SearchResult[];
  /** Pass back as `continuation` to fetch the next page. */
  continuation?: string;
  /**
   * Only for `type: "all"`: each result type pages independently, so a single
   * token cannot continue a merged list. Pass these back with the matching
   * `type` to page one stream at a time.
   */
  continuations?: Partial<Record<Exclude<SearchType, "all">, string>>;
}

/** InnerTube text nodes come as `{ simpleText }` or `{ runs: [{ text }] }`. */
function textOf(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (typeof node.simpleText === "string") return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r: any) => r?.text ?? "").join("");
  return "";
}

/** Highest-resolution entry of a `thumbnail.thumbnails` list. */
function thumbOf(node: any): string | undefined {
  const list = node?.thumbnails;
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list[list.length - 1]?.url;
}

/** "4:35" / "1:02:03" -> seconds. */
function durationToSeconds(text: string): number {
  const parts = text.split(":").map((p) => Number(p));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

/** "1,234,567 views" -> 1234567. */
function viewsToNumber(text: string): number | undefined {
  const digits = text.replace(/[^\d]/g, "");
  return digits ? Number(digits) : undefined;
}

/**
 * Search responses mix the requested renderers into section lists and shelves,
 * and the nesting changes with the filter, so walk the tree and pick out every
 * renderer we understand rather than hard-coding paths.
 */
function collectRenderers(root: any): SearchResult[] {
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const v = node.compactVideoRenderer ?? node.videoRenderer;
    if (v?.videoId && !seen.has("v" + v.videoId)) {
      seen.add("v" + v.videoId);
      const lengthText = textOf(v.lengthText);
      out.push({
        kind: "video",
        videoId: v.videoId,
        title: textOf(v.title),
        channel: textOf(v.shortBylineText ?? v.longBylineText ?? v.ownerText),
        channelId: v.shortBylineText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId,
        lengthSeconds: durationToSeconds(lengthText),
        lengthText: lengthText || undefined,
        viewCount: viewsToNumber(textOf(v.viewCountText ?? v.shortViewCountText)),
        viewCountText: textOf(v.shortViewCountText ?? v.viewCountText) || undefined,
        publishedTimeText: textOf(v.publishedTimeText) || undefined,
        thumbnail: thumbOf(v.thumbnail),
      });
    }
    const c = node.compactChannelRenderer ?? node.channelRenderer;
    if (c?.channelId && !seen.has("c" + c.channelId)) {
      seen.add("c" + c.channelId);
      out.push({
        kind: "channel",
        channelId: c.channelId,
        title: textOf(c.displayName ?? c.title),
        // These two fields are swapped in the response: `subscriberCountText`
        // holds the handle ("@name") and `videoCountText` the subscriber line.
        handle: textOf(c.subscriberCountText) || undefined,
        subscriberCountText: textOf(c.videoCountText) || undefined,
        thumbnail: thumbOf(c.thumbnail),
      });
    }
    const p = node.compactPlaylistRenderer ?? node.playlistRenderer;
    if (p?.playlistId && !seen.has("p" + p.playlistId)) {
      seen.add("p" + p.playlistId);
      out.push({
        kind: "playlist",
        playlistId: p.playlistId,
        title: textOf(p.title),
        channel: textOf(p.shortBylineText ?? p.longBylineText) || undefined,
        videoCountText: textOf(p.videoCountText ?? p.videoCountShortText) || undefined,
        thumbnail: thumbOf(p.thumbnail),
      });
    }
    for (const key of Object.keys(node)) {
      if (key === "thumbnail" || key === "thumbnails" || key === "sidebarThumbnails") continue;
      visit(node[key]);
    }
  };
  visit(root);
  return out;
}

/**
 * Pull the "show more" token. Only `nextContinuationData` advances the list —
 * `reloadContinuationData` (which the section list also carries) re-serves the
 * first page — so walk for the first `nextContinuationData` regardless of how
 * the response nests it (the shape changes between the first page and later
 * ones, and between search filters).
 */
function continuationOf(root: any): string | undefined {
  let token: string | undefined;
  const visit = (node: any) => {
    if (token || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.nextContinuationData?.continuation === "string") {
      token = node.nextContinuationData.continuation;
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === "thumbnail" || key === "thumbnails") continue;
      visit(node[key]);
    }
  };
  visit(root);
  return token;
}

/**
 * Run a YouTube search through InnerTube. Pass the previous response's
 * `continuation` to page through further results.
 */
export async function searchYouTube(
  query: string,
  opts: { type?: SearchType; continuation?: string } = {},
): Promise<SearchResults> {
  const type = opts.type ?? "video";
  const q = query.trim();
  if (!q && !opts.continuation) throw new Error("missing search query");
  if (type === "all" && !opts.continuation) return searchAll(q);

  const visitorData = await getVisitorData();
  const body = JSON.stringify({
    context: clientContext(visitorData),
    ...(opts.continuation
      ? { continuation: opts.continuation }
      : { query: q, ...(type !== "all" ? { params: SEARCH_PARAMS[type] } : {}) }),
  });

  const res = await requestJson<any>(
    `${config.hosts[0]}/youtubei/v1/search?key=${config.apiKey}&prettyPrint=false`,
    {
      method: "POST",
      headers: CLIENT_HEADERS(visitorData),
      body,
      proxy: config.proxy,
      timeoutMs: config.timeoutMs,
    },
  );

  const results = collectRenderers(res);
  return {
    query: q,
    type,
    count: results.length,
    results,
    continuation: continuationOf(res),
  };
}

export interface PlaylistVideo {
  kind: "playlistVideo";
  videoId: string;
  title: string;
  index?: number;
  channel?: string;
  lengthText?: string;
  lengthSeconds: number;
  thumbnail?: string;
}

export interface PlaylistInfo {
  playlistId: string;
  title?: string;
  owner?: string;
  ownerId?: string;
  videoCountText?: string;
  videoCount?: number;
  description?: string;
  thumbnail?: string;
  items: PlaylistVideo[];
  /** Pass back as `continuation` to fetch the next page. */
  continuation?: string;
}

/** "VL" + playlistId is the browseId YouTube uses for a playlist's contents. */
function playlistBrowseId(playlistId: string): string {
  return playlistId.startsWith("VL") ? playlistId : `VL${playlistId}`;
}

/**
 * Pagination token for a browse response. Playlists use the older
 * `nextContinuationData.continuation` shape while newer surfaces send
 * `continuationCommand.token`; accept both, but prefer the command form since
 * `nextContinuationData` can also appear on non-advancing sections.
 */
function continuationCommandOf(root: any): string | undefined {
  let commandToken: string | undefined;
  let legacyToken: string | undefined;
  const visit = (node: any) => {
    if (commandToken || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node.continuationCommand?.token === "string") {
      commandToken = node.continuationCommand.token;
      return;
    }
    if (!legacyToken && typeof node.nextContinuationData?.continuation === "string") {
      legacyToken = node.nextContinuationData.continuation;
    }
    for (const key of Object.keys(node)) visit(node[key]);
  };
  visit(root);
  return commandToken ?? legacyToken;
}

/**
 * Walk a browse response and pull out the header metadata and every playlist
 * row. Rows arrive as `playlistVideoRenderer`, but album shelves and the newer
 * `lockupViewModel` shape also carry playable items, so accept all three.
 */
function collectPlaylist(root: any): Omit<PlaylistInfo, "playlistId"> {
  const out: Omit<PlaylistInfo, "playlistId"> = { items: [] };
  const seen = new Set<string>();

  const visit = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    const h = node.playlistHeaderRenderer;
    if (h) {
      out.title = textOf(h.title) || out.title;
      out.owner = textOf(h.ownerText) || out.owner;
      out.ownerId = h.ownerText?.runs?.[0]?.navigationEndpoint?.browseEndpoint?.browseId;
      out.videoCountText = textOf(h.numVideosText) || out.videoCountText;
      out.videoCount = viewsToNumber(out.videoCountText ?? "");
      out.description = textOf(h.descriptionText) || out.description;
      out.thumbnail = thumbOf(h.playlistHeaderBanner?.heroPlaylistThumbnailRenderer?.thumbnail) ?? out.thumbnail;
    }

    const v = node.playlistVideoRenderer;
    if (v?.videoId && !seen.has(v.videoId)) {
      seen.add(v.videoId);
      const lengthText = textOf(v.lengthText);
      out.items.push({
        kind: "playlistVideo",
        videoId: v.videoId,
        title: textOf(v.title),
        index: Number(textOf(v.index)) || undefined,
        channel: textOf(v.shortBylineText) || undefined,
        lengthText: lengthText || undefined,
        lengthSeconds: durationToSeconds(lengthText),
        thumbnail: thumbOf(v.thumbnail),
      });
    }

    for (const key of Object.keys(node)) {
      if (key === "thumbnail" || key === "thumbnails" || key === "sidebarThumbnails") continue;
      visit(node[key]);
    }
  };
  visit(root);
  return out;
}

/**
 * Fetch a playlist's contents. `browseId = "VL" + playlistId` is what the web
 * client uses for `/playlist?list=…`, and it works for PL/UU/OLAK5uy_/RD ids.
 */
export async function browsePlaylist(
  rawIdOrUrl: string,
  continuation?: string,
): Promise<PlaylistInfo> {
  const playlistId = parsePlaylistId(rawIdOrUrl);
  if (!playlistId) throw new Error(`Could not parse a playlist id from: ${rawIdOrUrl}`);

  const visitorData = await getVisitorData();
  const body = JSON.stringify({
    context: clientContext(visitorData),
    ...(continuation ? { continuation } : { browseId: playlistBrowseId(playlistId) }),
  });

  const res = await requestJson<any>(
    `${config.hosts[0]}/youtubei/v1/browse?key=${config.apiKey}&prettyPrint=false`,
    {
      method: "POST",
      headers: CLIENT_HEADERS(visitorData),
      body,
      proxy: config.proxy,
      timeoutMs: config.timeoutMs,
    },
  );

  const collected = collectPlaylist(res);
  return {
    playlistId,
    ...collected,
    continuation: continuationCommandOf(res),
  };
}

/**
 * visitorData is a stable per-device token; re-fetching it on every player and
 * search call doubles the proxy round-trips for no benefit.
 */
let visitorCache: { value: string; at: number } | undefined;
const VISITOR_TTL_MS = 6 * 60 * 60 * 1000;

async function getVisitorData(): Promise<string> {
  if (visitorCache && Date.now() - visitorCache.at < VISITOR_TTL_MS) {
    return visitorCache.value;
  }
  const body = JSON.stringify({
    context: { client: { clientName: config.client.clientName, clientVersion: config.client.clientVersion, hl: "en", gl: "US" } },
  });
  const data = await requestJson<{ responseContext?: { visitorData?: string } }>(
    `${config.hosts[0]}/youtubei/v1/visitor_id?key=${config.apiKey}&prettyPrint=false`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": config.client.userAgent },
      body,
      proxy: config.proxy,
      timeoutMs: config.timeoutMs,
    },
  );
  const vd = data.responseContext?.visitorData;
  if (!vd) throw new Error("visitor_id response missing visitorData");
  visitorCache = { value: vd, at: Date.now() };
  return vd;
}

function classify(f: RawFormat): FormatInfo["kind"] {
  const mime = f.mimeType ?? "";
  if (mime.startsWith("audio")) return "audio";
  if (mime.startsWith("video") && f.audioQuality) return "muxed";
  return "video";
}

function toFormatInfo(f: RawFormat): FormatInfo | undefined {
  if (!f.url) return undefined;
  const mime = f.mimeType ?? "";
  const [container, codecPart] = mime.split(";");
  const codec = (codecPart ?? "").replace(/codecs="?|"?/g, "").trim() || "unknown";
  return {
    itag: f.itag,
    url: f.url,
    mimeType: mime,
    kind: classify(f),
    container: container.split("/")[1] ?? "unknown",
    codec,
    quality: f.qualityLabel ?? f.audioQuality ?? "unknown",
    bitrate: f.bitrate ?? 0,
    contentLength: Number(f.contentLength ?? 0),
    fps: f.fps,
    width: f.width,
    height: f.height,
    audioSampleRate: f.audioSampleRate,
  };
}

/**
 * Player responses are cached for a fraction of their signed-URL lifetime.
 * Browsers issue a burst of range requests for one video (metadata probe, then
 * sequential chunks, then seek storms) and each would otherwise pay for a fresh
 * visitor_id + player round-trip through the proxy before the first byte.
 */
const infoCache = new Map<string, { at: number; value: VideoInfo }>();
const INFO_CACHE_MAX = 200;

function cacheGet(videoId: string): VideoInfo | undefined {
  const hit = infoCache.get(videoId);
  if (!hit) return undefined;
  const ttlMs = Math.max(60_000, Math.min(hit.value.expiresInSeconds * 1000 * 0.5, 3_600_000));
  if (Date.now() - hit.at > ttlMs) {
    infoCache.delete(videoId);
    return undefined;
  }
  return hit.value;
}

function cacheSet(videoId: string, value: VideoInfo): void {
  if (infoCache.size >= INFO_CACHE_MAX) {
    const oldest = infoCache.keys().next().value;
    if (oldest !== undefined) infoCache.delete(oldest);
  }
  infoCache.set(videoId, { at: Date.now(), value });
}

/**
 * Drop every cached upstream artifact. Called after the egress IP rotates:
 * signed media URLs are bound to the IP that minted them and the visitor token
 * belongs to the old tunnel, so both are unusable once WARP re-registers.
 */
export function flushCaches(): void {
  visitorCache = undefined;
  infoCache.clear();
  potCache.clear();
}

/**
 * Forget one cached player response so the next `getVideoInfo` mints fresh
 * signed URLs. Used when a media range is refused: the URL may belong to a
 * tunnel that has since been replaced.
 */
export function invalidateVideo(rawIdOrUrl: string): void {
  infoCache.delete(parseVideoId(rawIdOrUrl));
}

/**
 * Player statuses that no amount of retrying can change (the video is gone,
 * private, age-gated, or unavailable from this egress). Retrying them just
 * burns ~21 s of backoff before the same answer, so fail on the first response.
 */
const NON_RETRYABLE_STATUS = new Set([
  "UNPLAYABLE",
  "ERROR",
  "PRIVATE",
  "VIDEO_UNAVAILABLE",
  "AGE_VERIFICATION_REQUIRED",
  "AGE_CHECK_REQUIRED",
  "LIVE_STREAM_OFFLINE",
]);

/** A failure a retry cannot fix; `getVideoInfo` rethrows it immediately. */
class NonRetryableError extends Error {}

/**
 * YouTube is asking this egress address to sign in ("Sign in to confirm you're
 * not a bot"). It is bound to the visitor token *and* the IP, so retrying on the
 * same address is pointless — a rotation (or a signed-in session) is the cure.
 */
export class EgressBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressBlockedError";
  }
}

/**
 * BotGuard PO tokens from an optional provider. They live for hours and are
 * bound to a content id (the visitor id for web clients), so cache them; a bot
 * check clears the cache so the retry fetches a fresh one.
 */
const potCache = new Map<string, { value: string; at: number }>();
const POT_TTL_MS = 6 * 60 * 60 * 1000;

async function fetchPoToken(contentBinding: string): Promise<string | undefined> {
  if (!config.potProviderUrl) return undefined;
  const hit = potCache.get(contentBinding);
  if (hit && Date.now() - hit.at < POT_TTL_MS) return hit.value;
  try {
    const res = await requestJson<{ poToken?: string; po_token?: string }>(
      `${config.potProviderUrl}/get_pot`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content_binding: contentBinding }),
        timeoutMs: Math.min(config.timeoutMs, 20000),
      },
    );
    // v2 of the provider answers `poToken`; older builds answered `po_token`.
    const token = res?.poToken || res?.po_token || undefined;
    if (token) potCache.set(contentBinding, { value: token, at: Date.now() });
    return token;
  } catch {
    // Provider unreachable: fall back to an anonymous call rather than failing.
    return undefined;
  }
}

/**
 * Call the InnerTube player API with the configured client and return parsed
 * video info plus per-format direct media URLs.
 */
export async function getVideoInfo(
  rawIdOrUrl: string,
  opts: { retries?: number } = {},
): Promise<VideoInfo> {
  const videoId = parseVideoId(rawIdOrUrl);

  const cached = cacheGet(videoId);
  if (cached) return cached;

  const retries = Math.max(1, opts.retries ?? config.retries);
  let lastErr: unknown;
  let visitorRefreshed = false;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const visitorData = await getVisitorData();
      // PO token (when a provider is configured) is what clears the bot check
      // for anonymous clients. Modern tokens bind to the video id; set
      // POT_CONTENT_BINDING=visitor to bind to the visitor id instead.
      const contentBinding = config.potContentBinding === "visitor" ? visitorData : videoId;
      const poToken = await fetchPoToken(contentBinding);
      const body = JSON.stringify({
        context: clientContext(visitorData),
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
        ...(poToken ? { serviceIntegrityDimensions: { poToken } } : {}),
      });

      const pr = await requestJson<PlayerResponse>(
        `${config.hosts[0]}/youtubei/v1/player?key=${config.apiKey}&prettyPrint=false`,
        {
          method: "POST",
          headers: CLIENT_HEADERS(visitorData),
          body,
          proxy: config.proxy,
          timeoutMs: config.timeoutMs,
        },
      );

      const status = pr.playabilityStatus?.status;
      if (status && status !== "OK") {
        const msg = `playabilityStatus=${status}: ${pr.playabilityStatus?.reason ?? ""}`.trim();
        if (status === "LOGIN_REQUIRED") {
          // Bot check: one retry with a fresh visitor token and PO token, then
          // stop. Retrying six times on the same address only delays the fix.
          if (!visitorRefreshed) {
            visitorRefreshed = true;
            visitorCache = undefined;
            potCache.clear();
            lastErr = new Error(msg);
            continue;
          }
          throw new EgressBlockedError(msg);
        }
        throw NON_RETRYABLE_STATUS.has(status) ? new NonRetryableError(msg) : new Error(msg);
      }
      const sd = pr.streamingData;
      if (!sd) throw new Error("player response has no streamingData");

      const all = [...(sd.formats ?? []), ...(sd.adaptiveFormats ?? [])];
      const formats = all
        .map(toFormatInfo)
        .filter((f): f is FormatInfo => Boolean(f))
        .sort((a, b) => b.bitrate - a.bitrate);

      // Retrying cannot conjure formats: this is DRM-protected or live-only
      // content (the player is OK but every format is licence-gated / SABR-only).
      if (formats.length === 0) throw new NonRetryableError("no downloadable formats (DRM-protected or live)");

      // Web-style clients only serve the media when the PO token is also on the
      // googlevideo URL; harmless for clients that do not use it.
      if (poToken) {
        for (const f of formats) {
          if (!/[?&]pot=/.test(f.url)) {
            f.url += `${f.url.includes("?") ? "&" : "?"}pot=${encodeURIComponent(poToken)}`;
          }
        }
      }

      const info: VideoInfo = {
        videoId,
        title: pr.videoDetails?.title ?? "",
        author: pr.videoDetails?.author ?? "",
        lengthSeconds: Number(pr.videoDetails?.lengthSeconds ?? 0),
        viewCount: Number(pr.videoDetails?.viewCount ?? 0),
        hlsManifestUrl: sd.hlsManifestUrl,
        dashManifestUrl: sd.dashManifestUrl,
        expiresInSeconds: Number(sd.expiresInSeconds ?? 0),
        formats,
      };
      cacheSet(videoId, info);
      return info;
    } catch (err) {
      lastErr = err;
      // Both are terminal: a retry either cannot change the answer or would
      // replay the same bot check on the same address.
      if (err instanceof NonRetryableError || err instanceof EgressBlockedError) throw err;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
  throw new Error(`player API failed after ${retries} attempts: ${String(lastErr)}`);
}
