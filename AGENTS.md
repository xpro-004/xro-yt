# AGENTS.md

## Project

`xro-yt` ("Xro-YT Unofficial Music API", package name `vidmate-yt-api`) — a
Node.js + TypeScript Express server that exposes YouTube InnerTube media
(search, formats, proxied download) **and** the YouTube Music catalogue over
HTTP. Upstream calls use the **VISIONOS** InnerTube client for
media (key recovered from the Vidmate APK, because most other clients return only
a ~5% media preview on flagged/datacenter IPs) and **WEB_REMIX** for the music
catalogue.

## Layout

- `src/index.ts` — routes `/`, `/health`, `/api` (catalogue), `/api/doc`
  (API reference), `/api/search`, `/api/info` (video info), `/api/link`,
  `/api/download`; mounts `/api/music`.
- `src/music-routes.ts` — `/api/music/*` HTTP layer.
- `src/music.ts` — YouTube Music client (WEB_REMIX): browse/search/next + parsers.
- `src/innertube.ts` — video client (VISIONOS): search + player.
- `src/catalog.ts` — `GET /api` upstream-API catalogue; keep in sync with the
  clients.
- `src/docs.ts` — `GET /api/doc` reference: route list + upstream catalogue,
  rendered as a page or JSON.
- `src/config.ts` — two clients: `client` (VISIONOS, media) and `music`
  (WEB_REMIX, catalogue), both env-overridable.
- `docs/API.md` — full route reference.

## Commands

- `npm run build` — `tsc -p tsconfig.json` (emits `dist/`)
- `npm start` — `node dist/index.js` (default port 8787)
- `npm test` — builds, then `node --test "test/**/*.test.mjs"` (real HTTP, no mocks)
- `npm run typecheck` — `tsc --noEmit`

Tests need network egress. On a datacenter host set `PROXY` (SOCKS5) or the
signed googlevideo URLs 403. Note `PROXY` also reaches the in-process imports in
`test/stream.test.mjs`; that file clears `PROXY` before importing `dist/stream.js`
so its `127.0.0.1` origin stays reachable. Do not set `PORT` when running the full
suite — `api.test.mjs` and `music.test.mjs` both fall back to `PORT` and would
fight over the same port; use `TEST_PORT` / `MUSIC_TEST_PORT` if you must.

## Architecture

- `src/config.ts` — env-driven config (video client, music client, hosts, key, proxy, timeouts).
- `src/http.ts` — `requestJson` fetch wrapper (proxy + timeout aware).
- `src/innertube.ts` — video search + player (`getVideoInfo`), format parsing,
  `parseVideoId`.
- `src/music.ts` — YouTube Music catalogue (WEB_REMIX browse/search/next + parsers).
- `src/music-routes.ts` — `/api/music/*` handlers.
- `src/catalog.ts` — `GET /api` upstream-API catalogue.
- `src/docs.ts` — `GET /api/doc` API reference (page + JSON).
- `src/stream.ts` — 4 MiB Range-chunked proxying of a signed media URL.
- `src/warp.ts` — media-stall tracking; writes the rotation-request file that
  makes the container re-register WARP when the egress IP is throttled.
- `src/home.ts` — HTML UI served at `/`.
- `src/index.ts` — Express routes and error handling.

Routes: `GET /`, `/health`, `/api`, `/api/doc`, `/api/search?q=&type=&continuation=`,
`/api/info?v=&format=&maxHeight=`, `/api/link?v=&itag=&quality=&format=`,
`/api/download?v=&itag=&dl=1`, and
`/api/music/{search,home,artist,artist/songs,album,playlist,song,lyrics,trending,radio}`.

## Conventions

- Every JSON response carries `ok: true|false`; failures also carry `error`.
- 502 upstream/parse failures, 400 bad input, 404 missing format.
- `/api/doc` renders a page in a browser and JSON elsewhere; `?json` forces
  JSON. Other `/api/*` routes answer JSON, or the UI for browsers when required
  params are missing.
- `v` accepts a bare id or URL (`watch?v=`, `youtu.be`, `shorts/`, `embed/`,
  `live/`). `url` / `id` are aliases.

## Upstream notes (verified 2026-11)

- **Working client = VISIONOS** (`clientName=VISIONOS`, `clientVersion=1.02`,
  `X-Youtube-Client-Name: 101`, Safari UA, `deviceModel: RealityDevice17,1`).
  Mint `visitorData` via `POST /youtubei/v1/visitor_id` **and** send it in both
  the context and the `X-Goog-Visitor-Id` header — without the visitor id the
  player returns `LOGIN_REQUIRED` ("Sign in to confirm you're not a bot").
  Host `youtubei.googleapis.com`; the YTM key also works here.
- **Most "anonymous" failures are really the datacenter IP.** Direct from this
  host, YTM catalog "song" ids (e.g. `7UmMidoCer0`) return `UNPLAYABLE` /
  "This video is not available" from every client (VISIONOS, WEB_REMIX,
  ANDROID_VR, IOS, TVHTML5, MWEB) and ANDROID_MUSIC returns `LOGIN_REQUIRED`;
  the YTM **songs** and **albums** search filters return "No results"; the home
  page shows only a "Podcasts to get you started" shelf. Route the same requests
  through the WARP SOCKS proxy (below) and all three behave normally: songs and
  albums filters return 20 rows each, catalog songs stream (`OK`, 5 audio
  formats), and home returns real shelves (Song mixes, Trending community
  playlists). So these are **IP/egress gating, not server-side degradation or
  param bugs** — do not "fix" them in code, fix the egress.
- **YTM search type filters**: params = `EgWKAQ` + type byte + suffix. Type
  bytes (from ytmusicapi): songs `II`, videos `IQ`, albums `IY`, artists `Ig`,
  playlists `Io`, profiles `JY`, podcasts `JQ`, episodes `JI`; suffix
  `AWoMEA4QChADEAQQCRAF`.
- **Albums**: an artist page exposes album ids as `MPREb…`; browse one directly
  (`browseId: "MPREb…"`) for the track list. Album/playlist track ids live at
  `playlistItemData.videoId`.
- **Artist page shape**: `musicImmersiveHeaderRenderer` (name, subscribers) plus
  carousel shelves Albums / Singles & EPs / Videos / Live performances /
  Featured on / Playlists by <artist> / Fans might also like. **"Top songs" is a
  plain `musicShelfRenderer`, not a carousel** — grep it by title, then read its
  `musicResponsiveListItemRenderer` rows (each row's third column carries the
  play count, e.g. "99M plays"). The shelf's "More" browse id is `MPAD<channelId>`
  (album grids, `musicTwoRowItemRenderer`).
- **Trending**: `FEmusic_explore` has a "Trending" carousel; `FEmusic_charts`
  carries the real chart rows (Video charts / Genres / Top albums / Top artists,
  ~140 `musicResponsiveListItemRenderer`).
- **WARP egress (dev)**: `usque` v4.2.1 (see `Dockerfile`) exposes Cloudflare
  WARP as a SOCKS5 proxy. To reproduce locally:
  `usque --config /tmp/warp.json register --accept-tos` then
  `usque --config /tmp/warp.json socks --bind 127.0.0.1 --port 40000
  --always-reconnect`, and run everything with `PROXY=socks5://127.0.0.1:40000`.
  Confirm egress with `curl --socks5-hostname 127.0.0.1:40000
  https://api.cloudflare.com/cdn-cgi/trace` (`warp=on`, `ip=` is the WARP IP
  that the signed googlevideo URL's `ip=` param must match). With WARP the full
  suite passes: `PROXY=… npm test`.
- **IP rotation**: `docker/entrypoint.sh` re-registers WARP every
  `WARP_ROTATE_INTERVAL` (default 14400s = 4h) to mint a new egress IP. The
  signed URLs and visitor token are bound to the old IP, so after a successful
  rotation it POSTs the loopback admin listener (`ADMIN_PORT`, image default
  8788) at `/rotate`; `flushCaches()` in `innertube.ts` drops `visitorCache` and
  `infoCache`. The admin listener binds `127.0.0.1` only and is disabled when
  `ADMIN_PORT=0` (the default outside Docker, which also keeps parallel test
  servers from colliding). If all three re-register attempts fail the old config
  is restored so the tunnel stays up.
- **Playlist rows**: YTM uses `musicResponsiveListItemRenderer` and the video id
  lives at `playlistItemData.videoId` (there is **no** `watchEndpoint` on the
  row). youtube.com (WEB) playlists now use `lockupViewModel` with `contentId`
  as the video id — `playlistVideoRenderer` is empty.
- **Mixes are not browsable**: `/browse` answers 400 INVALID_ARGUMENT for every
  `RD` variant (VL+RD, RD alone, VL+RDMM). The queue only exists on WEB_REMIX
  `/next`, keyed by `RDAMVM<videoId>` — the `RDMM<videoId>` id a `watch?v=…&list=`
  URL carries returns a **single** item, so the seed id is re-keyed before the
  call. Page 1 arrives as `playlistPanelRenderer`, pages 2+ as
  `continuationContents.playlistPanelContinuation`, and the paging token is
  `nextRadioContinuationData.continuation` — a third token shape that
  `continuationCommandOf()` (browse) does not know about. A mix queue is
  regenerated per request, so pages overlap by design.
- **Not every `RD…` id is a mix**: `RDCLAK5uy_…` and `RDGMEM…` are generated
  playlists that browse answers 404/400 for and the music queue answers empty.
  `isRadioMix()` gates on `RD` + optional `MM`/`AMVM` + an 11-char video id;
  matching the bare prefix silently returned `kind: "mix", count: 0`.
- **Lyrics**: `next` exposes a "Lyrics" tab; its `browseEndpoint.browseId`
  (e.g. `MPLYt_...`) browsed back returns text in
  `musicDescriptionShelfRenderer.description`.
- **The player's bot check is IP-bound and must trigger a rotation.** A flagged
  egress IP answers the player with `LOGIN_REQUIRED` ("Sign in to confirm you're
  not a bot") from *every* client (VISIONOS, ANDROID_VR, IOS, MWEB, WEB — verified
  2026-12-20). Retrying on the same address cannot fix it. `getVideoInfo` now
  classifies `LOGIN_REQUIRED` as `EgressBlockedError` after one fresh-visitor
  retry, and the routes call `requestRotation()` and answer **503** with
  `Retry-After: 15` (instead of a 21 s six-attempt 502). Permanent statuses
  (`UNPLAYABLE`, `ERROR`, `PRIVATE`, age gates, …) throw a `NonRetryableError`
  immediately. Set `YT_COOKIE` (a signed-in `Cookie:` value) to clear the check
  without rotating. `GET /health` reports `rotationEnabled`.
- **PO tokens do not override an IP-level block.** With `POT_PROVIDER_URL` set
  (bgutil v2.0.2, real tokens), the token is fetched and sent in
  `serviceIntegrityDimensions.poToken` and appended as `pot=` to media URLs, but
  a burned egress IP still answers `LOGIN_REQUIRED` for *every* client —
  VISIONOS **and** WEB, with both video- and visitor-bound tokens (verified
  2026-12-20 through WARP). So the bot check is IP reputation, not a missing
  token: the cures are a clean address (rotation) or a signed-in session
  (`YT_COOKIE`), not the token. Keep the provider integration for clients/IPs
  that do honour it; do not expect it to rescue a flagged IP.
- **A throttled egress IP serves only the CDN-cached prefix of every media file.**
  Symptom: `/api/download` answers 206 for the head of the file and then 502
  `upstream media unavailable` (or drops the socket mid-stream) for anything past
  a per-file boundary — ~1 MB of a 5.7 MB audio, ~17 MB of a 98 MB 1080p — while
  `/api/search` and `/api/info` keep working. The boundary differs per format, so
  it reads like a size bug but is not: the player response is fine and every
  range inside the prefix is served. Verified 2026-12-16 against the Render
  deployment (egress `104.28.233.155`): refused at 20% of the file; the same
  code through two freshly registered WARP devices streamed 99% of the file with
  no failures. So do not "fix" range parsing — get a new egress IP.
  A refused range escalates inside the same response: `stream.ts` re-mints the
  signed URL once (`refresh` → `invalidateVideo` + `getVideoInfo`), and if that
  is refused too it calls `requestRotation`, which writes `WARP_ROTATE_REQUEST_FILE`
  (`/tmp/warp-rotate-request`), then polls: re-mint the URL and retry the exact
  range that failed, for up to `MEDIA_RECOVERY_MS` (60 s, every
  `MEDIA_RECOVERY_POLL_MS` = 3 s), and resume at that offset when it lands — so
  the download finishes instead of failing. Do **not** use the egress address as
  the readiness signal: WARP hands out several addresses at once (the `ip=`
  inside a signed URL often differs from the one a trace request reports), and
  an address can serve the CDN's cached prefix while the origin still refuses
  everything past it. Only a range that comes back counts. `docker/entrypoint.sh` polls the
  file every 5 s and rotates immediately (flushing caches via the admin
  `/rotate` POST); rotation is rate-limited to once a minute and concurrent
  stalls share one. Only when no range lands within 60 s does `/api/download`
  answer 503 + `Retry-After: 30` (or truncate, if headers were already sent). `/health` exposes `media:
  { stalls, lastStallAt, lastReason, rotations,
  lastRotateRequestAt }`. Cloudflare hands out a *different* egress address on most reconnects
  (215.219 → 247.219 → 215.220 observed); `rotate_warp` retries up to 3× when it
  lands on the same one and flushes the player caches on success.
- **Signed-URL IP must equal the fetch egress.** Every googlevideo URL is bound to
  the IP that requested it (`ip=` param). If the player call and the media fetch
  leave from different IPs the fetch answers `403` (player `OK`, `/api/download`
  `503`). On this GKE sandbox the player (`youtubei.googleapis.com`) egresses via
  **Private Google Access** as an internal IPv6 (`fda3:…`) while `googlevideo.com`
  goes out the public NAT (`34.45.0.142`) — a permanent mismatch `BIND_IP` cannot
  override (bind to eth0 still yields `fda3`). Verified 2026-12-20: the **same**
  VISIONOS flow on a Colab CPU VM (single egress `34.178.103.221`, `ip=` matches)
  streamed **5/5** videos incl. a full 3,990,497-byte itag-251 WebM; on this pod
  0/5 (only CDN-cached ones like `dQw4w9WgXcQ` succeed). Do not chase player/format
  bugs — fix the egress: deploy on a consistent host, or `PROXY` to a clean proxy.
  Docker now takes `EGRESS_MODE=direct|warp` (default `direct`) and `BIND_IP`.
- **JS bundles**: `youtube.player.web_20261115_00_RC00`, `signatureTimestamp`
  20770, identical base.js for youtube.com and music.youtube.com
  (md5 `1fb4b04bcd85d70e15e02fe29100c78b`). `signatureCipher` appears only in a
  string table; no classic `split("")`-reverse decipher function is present
  (string-table indirection). The `n` param is handled by `DMa`, which reads
  `.get("n")` and rewrites `/n/<token>` in the URL. For the VISIONOS client the
  media URLs come back direct (no cipher), so no deciphering is needed.
