#!/usr/bin/env bash
# Starts Cloudflare WARP (via usque) as a local SOCKS5 proxy, then the Node
# server. Every WARP_ROTATE_INTERVAL seconds it re-registers the WARP device,
# which mints a new egress IP ("orbits" the IP), and flushes the server's cached
# signed URLs so nothing is served from the previous tunnel.
set -euo pipefail

CONFIG="${WARP_CONFIG:-/data/warp.json}"
SOCKS_ADDR="${WARP_SOCKS_BIND:-127.0.0.1}"
SOCKS_PORT="${WARP_SOCKS_PORT:-40000}"
SOCKS_READY_TIMEOUT="${WARP_READY_TIMEOUT:-60}"
# auto | http3 | http2 — auto tries QUIC first, then falls back to TCP+TLS.
TRANSPORT="${WARP_TRANSPORT:-auto}"
# Seconds between WARP re-registrations; 0 disables rotation.
ROTATE_INTERVAL="${WARP_ROTATE_INTERVAL:-14400}"
ADMIN_HOST="${ADMIN_HOST:-127.0.0.1}"
ADMIN_PORT="${ADMIN_PORT:-0}"

log() { printf '%s [entrypoint] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

[[ "$ROTATE_INTERVAL" =~ ^[0-9]+$ ]] || {
  log "invalid WARP_ROTATE_INTERVAL=$ROTATE_INTERVAL; using 14400"
  ROTATE_INTERVAL=14400
}
[[ "$ADMIN_PORT" =~ ^[0-9]+$ ]] || {
  log "invalid ADMIN_PORT=$ADMIN_PORT; using 0"
  ADMIN_PORT=0
}

mkdir -p "$(dirname "$CONFIG")"

register_warp() {
  usque --config "$CONFIG" register --accept-tos --name "$(hostname)"
}

if [[ ! -s "$CONFIG" ]]; then
  log "no WARP config at $CONFIG — registering a new device"
  register_warp || { log "usque register failed"; exit 1; }
else
  log "reusing existing WARP config at $CONFIG"
fi

USQUE_PID=""
NODE_PID=""
ROTATE_PID=""

start_usque() {
  local mode="$1"; shift
  log "starting usque SOCKS5 proxy on ${SOCKS_ADDR}:${SOCKS_PORT} (${mode})"
  # Hosts like Render probe every listening socket inside the container once a
  # second, which makes usque log "failed during negotiation" for each non-SOCKS
  # connection. Drop that one line so real tunnel errors stay visible.
  usque --config "$CONFIG" socks --bind "$SOCKS_ADDR" --port "$SOCKS_PORT" \
    --always-reconnect "$@" \
    2> >(grep --line-buffered -v "failed during negotiation" >&2) &
  USQUE_PID=$!
}

stop_usque() {
  [[ -n "$USQUE_PID" ]] || return 0
  kill "$USQUE_PID" 2>/dev/null || true
  wait "$USQUE_PID" 2>/dev/null || true
  USQUE_PID=""
}

# Waits until a real request succeeds through the SOCKS proxy. The port binds as
# soon as usque starts, before the MASQUE handshake completes, so a bare TCP
# connect is not enough — a dead QUIC tunnel still accepts connections.
wait_for_socks() {
  local deadline="${1:-$SOCKS_READY_TIMEOUT}" i
  for ((i = 0; i < deadline; i++)); do
    if curl -fsS --max-time 6 --socks5-hostname "${SOCKS_ADDR}:${SOCKS_PORT}" \
         "https://api.cloudflare.com/cdn-cgi/trace" >/dev/null 2>&1; then
      log "WARP tunnel is up after ${i}s"
      return 0
    fi
    if ! kill -0 "$USQUE_PID" 2>/dev/null; then
      log "usque exited before the tunnel came up"
      return 1
    fi
    sleep 1
  done
  log "timed out after ${deadline}s waiting for the WARP tunnel"
  return 1
}

# QUIC (HTTP/3) is faster but needs UDP egress, which many hosts block. Fall
# back to HTTP/2 over TCP+TLS when QUIC does not come up.
start_tunnel() {
  case "$TRANSPORT" in
    http2)
      start_usque "http2" --http2
      wait_for_socks
      ;;
    http3)
      start_usque "http3"
      wait_for_socks
      ;;
    auto)
      start_usque "http3"
      if ! wait_for_socks 15; then
        log "HTTP/3 (QUIC) unavailable — falling back to HTTP/2 over TCP"
        stop_usque
        start_usque "http2" --http2
        wait_for_socks
      fi
      ;;
    *)
      log "invalid WARP_TRANSPORT=$TRANSPORT (use auto|http3|http2)"
      return 1
      ;;
  esac
}

tunnel_ip() {
  curl -fsS --max-time 6 --socks5-hostname "${SOCKS_ADDR}:${SOCKS_PORT}" \
    "https://api.cloudflare.com/cdn-cgi/trace" 2>/dev/null | sed -n 's/^ip=//p'
}

# Tell the Node server to drop cached signed URLs / visitor token, which belong
# to the tunnel that just went away.
flush_app_cache() {
  [[ "$ADMIN_PORT" -gt 0 ]] || return 0
  curl -fsS --max-time 5 -X POST "http://${ADMIN_HOST}:${ADMIN_PORT}/rotate" \
    >/dev/null 2>&1 || true
}

# Re-register to mint a new egress IP, then bring the tunnel back up. Retries a
# few times; if every attempt fails, restores the previous device so the
# service keeps working rather than being left without a tunnel.
rotate_warp() {
  log "rotating WARP egress (interval ${ROTATE_INTERVAL}s)"
  local old_ip
  old_ip="$(tunnel_ip || true)"
  stop_usque
  local backup="${CONFIG}.prev" attempt new_ip
  if [[ -s "$CONFIG" ]]; then mv -f "$CONFIG" "$backup" || true; fi
  for attempt in 1 2 3; do
    # Drop any half-written config so `register` always mints a fresh device.
    rm -f "$CONFIG" || true
    if register_warp && start_tunnel; then
      new_ip="$(tunnel_ip || true)"
      # A re-registration occasionally lands on the same address; try again so
      # "rotate" really means a new IP.
      if [[ -n "$old_ip" && "$new_ip" == "$old_ip" ]]; then
        log "rotation attempt ${attempt} returned the same ip (${new_ip}); retrying"
        stop_usque
        sleep 3
        continue
      fi
      rm -f "$backup"
      flush_app_cache
      log "new WARP egress ip: ${new_ip:-unknown}"
      return 0
    fi
    log "rotation attempt ${attempt} failed"
    stop_usque
    sleep 3
  done
  log "rotation failed — restoring the previous WARP device"
  if [[ -s "$backup" ]]; then mv -f "$backup" "$CONFIG" || true; fi
  start_tunnel || true
  return 1
}

rotation_loop() {
  # The app writes this file when media ranges stop being served; a throttled
  # egress IP can only be fixed by coming up on a new one. Polled rather than
  # inotify'd because the file may be created between polls.
  local request_file="${WARP_ROTATE_REQUEST_FILE:-/tmp/warp-rotate-request}"
  local waited=0
  while sleep 5; do
    if [[ -s "$request_file" ]]; then
      log "rotation requested by the app: $(cat "$request_file" 2>/dev/null || true)"
      rm -f "$request_file" || true
      rotate_warp || log "requested rotation failed — keeping the current tunnel"
      waited=0
      continue
    fi
    [[ "$ROTATE_INTERVAL" -gt 0 ]] || continue
    waited=$((waited + 5))
    if [[ "$waited" -ge "$ROTATE_INTERVAL" ]]; then
      rotate_warp || log "rotation failed — keeping the current tunnel"
      waited=0
    fi
  done
}

cleanup() {
  local status="${1:-0}"
  log "shutting down"
  [[ -n "$ROTATE_PID" ]] && kill "$ROTATE_PID" 2>/dev/null || true
  [[ -n "$NODE_PID" ]] && kill "$NODE_PID" 2>/dev/null || true
  stop_usque
  exit "$status"
}
trap 'cleanup 0' TERM INT

start_tunnel || exit 1
log "WARP egress ip: $(tunnel_ip || echo unknown)"

rotation_loop &
ROTATE_PID=$!

log "starting Node server on ${HOST:-0.0.0.0}:${PORT:-8787} via ${PROXY:-direct}"
node dist/index.js &
NODE_PID=$!

set +e
wait "$NODE_PID"
NODE_STATUS=$?
set -e
log "Node server exited with status ${NODE_STATUS}"
cleanup "$NODE_STATUS"
