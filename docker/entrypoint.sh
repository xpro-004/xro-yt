#!/usr/bin/env bash
# Starts SANDBOX_COUNT (default 4) independent Cloudflare WARP devices via usque,
# each exposing its own loopback SOCKS5 proxy, egress IP, device config and
# rotation schedule, then starts the Node server.
#
# Each sandbox is a full identity: warp-<i>.json, port 40000+i, its own IP, its
# own visitorData/player cache in Node. If one egress is blocked or a tunnel
# dies, the Node sandbox pool switches the request to another sandbox instantly.
set -euo pipefail

CONFIG_DIR="${WARP_CONFIG_DIR:-/data}"
ROTATE_DIR="${WARP_ROTATE_DIR:-/tmp}"
SOCKS_ADDR="${WARP_SOCKS_BIND:-127.0.0.1}"
SOCKS_BASE="${SANDBOX_PROXY_BASE:-40000}"
SANDBOX_COUNT="${SANDBOX_COUNT:-4}"
SOCKS_READY_TIMEOUT="${WARP_READY_TIMEOUT:-60}"
# auto | http3 | http2 — auto tries QUIC first, then falls back to TCP+TLS.
TRANSPORT="${WARP_TRANSPORT:-auto}"
# Seconds between re-registrations of EACH sandbox; 0 disables rotation.
ROTATE_INTERVAL="${WARP_ROTATE_INTERVAL:-14400}"
ADMIN_HOST="${ADMIN_HOST:-127.0.0.1}"
ADMIN_PORT="${ADMIN_PORT:-0}"

log() { printf '%s [entrypoint] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

[[ "$SANDBOX_COUNT" =~ ^[0-9]+$ ]] && (( SANDBOX_COUNT >= 1 )) || {
  log "invalid SANDBOX_COUNT=$SANDBOX_COUNT; using 4"
  SANDBOX_COUNT=4
}
[[ "$ROTATE_INTERVAL" =~ ^[0-9]+$ ]] || {
  log "invalid WARP_ROTATE_INTERVAL=$ROTATE_INTERVAL; using 14400"
  ROTATE_INTERVAL=14400
}
[[ "$ADMIN_PORT" =~ ^[0-9]+$ ]] || {
  log "invalid ADMIN_PORT=$ADMIN_PORT; using 0"
  ADMIN_PORT=0
}

mkdir -p "$CONFIG_DIR"

socks_port() { echo $((SOCKS_BASE + $1)); }
sandbox_config() { echo "${CONFIG_DIR}/warp-$1.json"; }
sandbox_id() { echo "sandbox-$1"; }

declare -a USQUE_PIDS=()
declare -a SANDBOX_IPS=()
declare -a WAITED=()

register_warp() {
  local i="$1"
  usque --config "$(sandbox_config "$i")" register --accept-tos --name "$(hostname)-sb${i}"
}

# usque exposes a local SOCKS5 proxy. Suppress the one noisy line emitted when
# Render probes every listening socket inside the container.
start_usque() {
  local i="$1" mode="$2"; shift 2
  local port; port="$(socks_port "$i")"
  log "sb${i} starting usque SOCKS5 on ${SOCKS_ADDR}:${port} (${mode})"
  usque --config "$(sandbox_config "$i")" socks --bind "$SOCKS_ADDR" --port "$port" \
    --always-reconnect "$@" \
    2> >(grep --line-buffered -v "failed during negotiation" >&2) &
  USQUE_PIDS[$i]=$!
}

stop_usque() {
  local i="$1"
  local pid="${USQUE_PIDS[$i]:-}"
  [[ -n "$pid" ]] || return 0
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  USQUE_PIDS[$i]=""
}

stop_all_usque() {
  for ((i = 0; i < SANDBOX_COUNT; i++)); do stop_usque "$i"; done
}

# Waits until a real request succeeds through this sandbox's SOCKS proxy: the
# port binds before the MASQUE handshake completes, so a TCP connect is not
# enough to prove the tunnel is alive.
wait_for_socks() {
  local i="$1" deadline="${2:-$SOCKS_READY_TIMEOUT}" s port
  port="$(socks_port "$i")"
  for ((s = 0; s < deadline; s++)); do
    if curl -fsS --max-time 6 --socks5-hostname "${SOCKS_ADDR}:${port}" \
         "https://api.cloudflare.com/cdn-cgi/trace" >/dev/null 2>&1; then
      log "sb${i} WARP tunnel is up after ${s}s"
      return 0
    fi
    if ! kill -0 "${USQUE_PIDS[$i]}" 2>/dev/null; then
      log "sb${i} usque exited before the tunnel came up"
      return 1
    fi
    sleep 1
  done
  log "sb${i} timed out after ${deadline}s waiting for the WARP tunnel"
  return 1
}

start_tunnel() {
  local i="$1"
  case "$TRANSPORT" in
    http2)
      start_usque "$i" "http2" --http2
      wait_for_socks "$i"
      ;;
    http3)
      start_usque "$i" "http3"
      wait_for_socks "$i"
      ;;
    auto)
      start_usque "$i" "http3"
      if ! wait_for_socks "$i" 15; then
        log "sb${i} HTTP/3 (QUIC) unavailable — falling back to HTTP/2 over TCP"
        stop_usque "$i"
        start_usque "$i" "http2" --http2
        wait_for_socks "$i"
      fi
      ;;
    *)
      log "invalid WARP_TRANSPORT=$TRANSPORT (use auto|http3|http2)"
      return 1
      ;;
  esac
}

tunnel_ip() {
  local i="$1" port; port="$(socks_port "$i")"
  curl -fsS --max-time 6 --socks5-hostname "${SOCKS_ADDR}:${port}" \
    "https://api.cloudflare.com/cdn-cgi/trace" 2>/dev/null | sed -n 's/^ip=//p'
}

# Tell Node to drop only this sandbox's cached signed URLs and visitor token,
# and report the current egress IP for /health and X-Sandbox-IP.
flush_app_cache() {
  local i="$1" ip="${2:-}"
  [[ "$ADMIN_PORT" -gt 0 ]] || return 0
  local data=""
  [[ -n "$ip" ]] && data="{\"ip\":\"${ip}\"}"
  curl -fsS --max-time 5 -X POST \
    -H "Content-Type: application/json" \
    ${data:+-d "$data"} \
    "http://${ADMIN_HOST}:${ADMIN_PORT}/rotate?id=$(sandbox_id "$i")" \
    >/dev/null 2>&1 || true
}

# Re-register one sandbox to mint a new egress IP, then bring its tunnel back
# up. On total failure its previous device config is restored.
rotate_sandbox() {
  local i="$1"
  log "sb${i} rotating WARP egress (interval ${ROTATE_INTERVAL}s)"
  local old_ip new_ip backup attempt
  old_ip="${SANDBOX_IPS[$i]:-$(tunnel_ip "$i" || true)}"
  stop_usque "$i"
  backup="$(sandbox_config "$i").prev"
  if [[ -s "$(sandbox_config "$i")" ]]; then mv -f "$(sandbox_config "$i")" "$backup" || true; fi
  for attempt in 1 2 3; do
    rm -f "$(sandbox_config "$i")" || true
    if register_warp "$i" && start_tunnel "$i"; then
      new_ip="$(tunnel_ip "$i" || true)"
      if [[ -n "$old_ip" && "$new_ip" == "$old_ip" ]]; then
        log "sb${i} rotation attempt ${attempt} returned the same ip (${new_ip}); retrying"
        stop_usque "$i"
        sleep 3
        continue
      fi
      rm -f "$backup"
      SANDBOX_IPS[$i]="$new_ip"
      flush_app_cache "$i" "$new_ip"
      log "sb${i} new WARP egress ip: ${new_ip:-unknown}"
      return 0
    fi
    log "sb${i} rotation attempt ${attempt} failed"
    stop_usque "$i"
    sleep 3
  done
  log "sb${i} rotation failed — restoring the previous WARP device"
  if [[ -s "$backup" ]]; then mv -f "$backup" "$(sandbox_config "$i")" || true; fi
  start_tunnel "$i" || true
  return 1
}

rotation_loop() {
  # Each sandbox has its own rotation-request file (written by warp.ts when its
  # media ranges are refused), plus a staggered periodic rotation so the four
  # identities never drop their tunnels at the same instant.
  local request_file shared_file="${WARP_ROTATE_REQUEST_FILE:-}"
  local waited=0
  # Stagger initial timers evenly across the interval.
  for ((i = 0; i < SANDBOX_COUNT; i++)); do
    WAITED[$i]=$(( (i * ROTATE_INTERVAL) / SANDBOX_COUNT ))
  done
  while sleep 5; do
    for ((i = 0; i < SANDBOX_COUNT; i++)); do
      request_file="${ROTATE_DIR}/warp-rotate-request-${i}"
      if [[ -s "$request_file" ]]; then
        log "sb${i} rotation requested by the app: $(cat "$request_file" 2>/dev/null || true)"
        rm -f "$request_file" || true
        rotate_sandbox "$i" || log "sb${i} requested rotation failed — keeping the current tunnel"
        WAITED[$i]=0
      fi
    done
    # A legacy shared request file (if configured) triggers sandbox-0.
    if [[ -n "$shared_file" && -s "$shared_file" ]]; then
      log "shared rotation request: $(cat "$shared_file" 2>/dev/null || true)"
      rm -f "$shared_file" || true
      rotate_sandbox 0 || log "sb0 requested rotation failed"
      WAITED[0]=0
    fi
    [[ "$ROTATE_INTERVAL" -gt 0 ]] || continue
    for ((i = 0; i < SANDBOX_COUNT; i++)); do
      WAITED[$i]=$((WAITED[$i] + 5))
      if (( WAITED[$i] >= ROTATE_INTERVAL )); then
        rotate_sandbox "$i" || log "sb${i} rotation failed — keeping the current tunnel"
        WAITED[$i]=0
      fi
    done
  done
}

cleanup() {
  local status="${1:-0}"
  log "shutting down"
  [[ -n "${ROTATE_PID:-}" ]] && kill "$ROTATE_PID" 2>/dev/null || true
  [[ -n "${NODE_PID:-}" ]] && kill "$NODE_PID" 2>/dev/null || true
  stop_all_usque
  exit "$status"
}
trap 'cleanup 0' TERM INT

log "starting ${SANDBOX_COUNT} independent WARP sandboxes"
for ((i = 0; i < SANDBOX_COUNT; i++)); do
  cfg="$(sandbox_config "$i")"
  if [[ ! -s "$cfg" ]]; then
    log "sb${i} no WARP config at $cfg — registering a new device"
    register_warp "$i" || { log "sb${i} usque register failed"; exit 1; }
  else
    log "sb${i} reusing existing WARP config at $cfg"
  fi
  start_tunnel "$i" || exit 1
  SANDBOX_IPS[$i]="$(tunnel_ip "$i" || true)"
  log "sb${i} WARP egress ip: ${SANDBOX_IPS[$i]:-unknown}"
done

rotation_loop &
ROTATE_PID=$!

log "starting Node server on ${HOST:-0.0.0.0}:${PORT:-8787} via ${PROXY:-direct}"
node dist/index.js &
NODE_PID=$!

# Publish each sandbox's discovered egress IP to Node once the admin listener is up.
sleep 1
for ((i = 0; i < SANDBOX_COUNT; i++)); do
  flush_app_cache "$i" "${SANDBOX_IPS[$i]:-}"
done

set +e
wait "$NODE_PID"
NODE_STATUS=$?
set -e
log "Node server exited with status ${NODE_STATUS}"
cleanup "$NODE_STATUS"
