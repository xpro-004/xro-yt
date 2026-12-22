# Vercel design & deployment plan — one system, four subsystems

## 1. Goal

One Vercel project runs the whole API, but internally it behaves as **one system
split into four independent subsystems** (`sandbox-0` … `sandbox-3`). Each
subsystem has a **fully separate identity**: its own egress IP, its own
`visitorData` token, its own signed player cache, and its own health/circuit
state. Requests are distributed equally across all four, and when one fails the
same request immediately switches to another.

## 2. Why the design differs from Docker

Vercel Node functions are **stateless, short-lived lambdas**: they cannot run
`usque`/`systemd`, cannot bind loopback SOCKS ports, and have no persistent
`/data` volume. So WARP itself lives **outside** Vercel — one dedicated WARP
proxy host per subsystem — and Vercel holds the pool logic:

```
                        ┌─────────────────────────────────────────────┐
   client ──HTTPS──────▶│ Vercel project = SYSTEM (api/index.js)       │
                        │   SandboxPool (round-robin + circuit breaker)│
                        └──┬────────┬────────┬────────┬───────────────┘
              sandbox-0    │        │        │        │    sandbox-3
                           ▼        ▼        ▼        ▼
                    ┌──────────┐ ┌──────────┐ ┌──────────┐ ┌──────────┐
                    │ WARP #0  │ │ WARP #1  │ │ WARP #2  │ │ WARP #3  │
                    │ SOCKS5   │ │ SOCKS5   │ │ SOCKS5   │ │ SOCKS5   │
                    │ IP-A     │ │ IP-B     │ │ IP-C     │ │ IP-D     │
                    └────┬─────┘ └────┬─────┘ └────┬─────┘ └────┬─────┘
                         └────────────┴────────────┴────────────┘
                                        ▼
                       InnerTube + googlevideo (IP-bound URLs)
```

## 3. What each subsystem owns

| Layer | Implementation |
|---|---|
| Egress identity | One URL in `SANDBOX_PROXIES` (`socks5://user:pass@host:port` or `http://…`), backed by its own WARP device/IP |
| HTTP agent | `src/http.ts` caches one `SocksProxyAgent` per proxy URL |
| `visitorData` | `Sandbox.visitorCache` — never shared between subsystems |
| Signed player URLs | `Sandbox.infoCache` — a URL minted on IP-A is only ever served on IP-A |
| Routing header | `X-Sandbox: sandbox-<i>` sent upstream (traceable in proxy logs) |
| Health / failover | `Sandbox.state`, `consecutiveFailures`, `cooldownUntil`, `stats` |
| Download pin | `proxyUrl` / `downloadUrl` carry `&sandbox=sandbox-<i>`, honoured by `?sandbox=` on `/api/download` |

## 4. Request flow

1. `api/index.js` hands the Vercel `(req, res)` to the Express app (`dist/index.js`).
2. Every upstream route calls `viaSandbox(req, res, fn)` / `musicRouter`'s `guard()`.
3. `SandboxPool.run()` selects a subsystem:
   - `?sandbox=sandbox-<i>` or `X-Sandbox-Pin` pins to a specific identity (used by
     media downloads so the range request uses the proxy that minted the URL).
   - Otherwise strict round-robin across healthy subsystems for equal load.
   - Stateless across lambda restarts: each warm instance keeps its own cursor;
     round-robin + the circuit breaker converge quickly even with many instances.
4. On any upstream error: `Sandbox.noteFailure()` increments the circuit;
   after `SANDBOX_FAILURE_THRESHOLD` (default 2) the subsystem goes `down` for
   `SANDBOX_COOLDOWN_MS` (default 15000). **The same request is immediately
   retried on the next healthy subsystem** (`X-Sandbox-Failover: 1`).
5. Response headers `X-Sandbox`, `X-Sandbox-IP`, `X-Sandbox-Attempts`,
   `X-Sandbox-Failover` and `/health` → `sandboxes` expose the live state.

## 5. Environment variables on Vercel

| Var | Example | Meaning |
|---|---|---|
| `SANDBOX_PROXIES` | `socks5://u:p@warp0.host:1080,socks5://u:p@warp1.host:1080,socks5://u:p@warp2.host:1080,socks5://u:p@warp3.host:1080` | **Required** for 4 distinct IPs; 4 comma-separated egress proxies |
| `SANDBOX_COUNT` | `4` | Number of subsystems (derived from `SANDBOX_PROXIES` when set) |
| `SANDBOX_FAILURE_THRESHOLD` | `2` | Failures before a subsystem leaves rotation |
| `SANDBOX_COOLDOWN_MS` | `15000` | Cooldown before a probe is allowed |
| `UPSTREAM_HOSTS` | `https://youtubei.googleapis.com` | InnerTube host (optional) |
| `MUSIC_HOST` | `https://music.youtube.com` | Music host (optional) |

If `SANDBOX_PROXIES` is unset, all four subsystems share `PROXY` (or direct
egress) with **isolated caches/circuits** — useful for testing, but they will
not have four distinct IPs. Provision four WARP proxy hosts for real production
traffic (each running `usque` from `Dockerfile` on its own port, or any SOCKS5
egress with a dedicated residential/WARP IP).

## 6. Deploy steps

1. `npm run build` locally; confirm `npm run typecheck` and offline tests pass.
2. Set `SANDBOX_PROXIES` (4 URLs) in Vercel Project → Settings → Environment
   Variables for Production & Preview.
3. Deploy: `vercel --prod` (or connect the Git repo / use the Vercel connector).
   `vercel.json` builds `dist/` and routes every path to `api/index.js`.
4. Verify:
   ```bash
   curl https://<project>.vercel.app/health | jq '.sandboxes'
   for i in 1 2 3 4; do
     curl -sD - -o /dev/null 'https://<project>.vercel.app/api/info?v=iss_85SWLYA' | grep -i x-sandbox
   done
   ```
   Expect `sandboxes.count: 4` and `sandbox-0..3` rotating (or `X-Sandbox-Failover: 1`
   if one proxy is unhealthy).

## 7. Limits & trade-offs

- **Media size**: Vercel Hobby functions cap response bodies (~4.5 MB), so full
  HD downloads should use the Docker/Render deployment; Vercel is ideal for
  search, metadata, music catalogue and short audio range requests.
- **Circuit state** lives in warm lambda memory; cold starts reset counters,
  which is safe (failover is per-request).
- **No `/rotate` admin listener on Vercel**: IP rotation is performed on each
  external WARP proxy host; the next request on that subsystem fails once and
  immediately fails over while its cache is refreshed.
- Warm-cache TTLs are unchanged (`visitorData` 6h, player cache ≤1h).
