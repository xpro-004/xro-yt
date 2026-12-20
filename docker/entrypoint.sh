#!/usr/bin/env bash
# Entrypoint with two egress modes:
#   EGRESS_MODE=direct  -> run the app as-is. Point it at a clean egress with
#                          PROXY=... or force a source IP with BIND_IP=... . This
#                          is the mode that behaves like a plain VPS / Colab and
#                          streams every video when the egress is consistent.
#   EGRESS_MODE=warp    -> start Cloudflare WARP (via usque) as a local SOCKS5
#                          proxy and (optionally) rotate the egress IP.
set -euo pipefail

MODE="${EGRESS_MODE:-direct}"
CONFIG="${WARP_CONFIG:-/data/warp.json}"
SOCKS_ADDR="${WARP_SOCKS_BIND:-127.0.0.1}"
SOCKS_PORT="${WARP_SOCKS_PORT:-40000}"
SOCKS_READY_TIMEOUT="${WARP_READY_TIMEOUT:-60}"
TRANSPORT="${WARP_TRANSPORT:-auto}"
ROTATE_INTERVAL="${WARP_ROTATE_INTERVAL:-0}"
ADMIN_HOST="${ADMIN_HOST:-127.0.0.1}"
ADMIN_PORT="${ADMIN_PORT:-0}"

log() { printf '%s [entrypoint] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

[[ "$ROTATE_INTERVAL" =~ ^[0-9]+$ ]] || ROTATE_INTERVAL=0
[[ "$ADMIN_PORT" =~ ^[0-9]+$ ]] || ADMIN_PORT=0

USQUE_PID=""
NODE_PID=""
ROTATE_PID=""

start_node() {
  log "starting Node server on ${HOST:-0.0.0.0}:${PORT:-8787} (mode=${MODE}, proxy=${PROXY:-none}, bind=${BIND_IP:-any})"
  node dist/index.js &
  NODE_PID=$!
}

cleanup() {
  local status="${1:-0}"
  log "shutting down"
  [[ -n "$ROTATE_PID" ]] && kill "$ROTATE_PID" 2>/dev/null || true
  [[ -n "$NODE_PID" ]] && kill "$NODE_PID" 2>/dev/null || true
  [[ -n "$USQUE_PID" ]] && kill "$USQUE_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  exit "$status"
}
trap 'cleanup 0' TERM INT

run_direct() {
  # Respect an explicit PROXY; otherwise egress directly (optionally bound to BIND_IP).
  # No WARP consumer runs in this mode, so disable the media layer's rotation
  # wait: a refused range should fail fast instead of polling for 60s.
  export WARP_ROTATE_REQUEST_FILE=""
  start_node
  set +e; wait "$NODE_PID"; local st=$?; set -e
  log "Node server exited with status ${st}"
  cleanup "$st"
}

register_warp() { usque --config "$CONFIG" register --accept-tos --name "$(hostname)"; }

start_usque() {
  local mode="$1"; shift
  log "starting usque SOCKS5 proxy on ${SOCKS_ADDR}:${SOCKS_PORT} (${mode})"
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
wait_for_socks() {
  local deadline="${1:-$SOCKS_READY_TIMEOUT}" i
  for ((i = 0; i < deadline; i++)); do
    if curl -fsS --max-time 6 --socks5-hostname "${SOCKS_ADDR}:${SOCKS_PORT}" \
         "https://api.cloudflare.com/cdn-cgi/trace" >/dev/null 2>&1; then
      log "WARP tunnel is up after ${i}s"; return 0
    fi
    if ! kill -0 "$USQUE_PID" 2>/dev/null; then log "usque exited early"; return 1; fi
    sleep 1
  done
  log "timed out after ${deadline}s waiting for WARP"; return 1
}
start_tunnel() {
  case "$TRANSPORT" in
    http2) start_usque "http2" --http2; wait_for_socks ;;
    http3) start_usque "http3"; wait_for_socks ;;
    auto)
      start_usque "http3"
      if ! wait_for_socks 15; then
        log "HTTP/3 unavailable — falling back to HTTP/2"
        stop_usque; start_usque "http2" --http2; wait_for_socks
      fi ;;
    *) log "invalid WARP_TRANSPORT=$TRANSPORT"; return 1 ;;
  esac
}
tunnel_ip() {
  curl -fsS --max-time 6 --socks5-hostname "${SOCKS_ADDR}:${SOCKS_PORT}" \
    "https://api.cloudflare.com/cdn-cgi/trace" 2>/dev/null | sed -n 's/^ip=//p' | head -n1 | tr -d '[:space:]'
}
flush_app_cache() {
  [[ "$ADMIN_PORT" -gt 0 ]] || return 0
  curl -fsS --max-time 5 -X POST "http://${ADMIN_HOST}:${ADMIN_PORT}/rotate" >/dev/null 2>&1 || true
}
rotate_warp() {
  log "rotating WARP egress"
  local old_ip; old_ip="$(tunnel_ip || true)"
  stop_usque
  local backup="${CONFIG}.prev" attempt new_ip
  [[ -s "$CONFIG" ]] && mv -f "$CONFIG" "$backup" || true
  for attempt in 1 2 3; do
    rm -f "$CONFIG" || true
    if register_warp && start_tunnel; then
      new_ip="$(tunnel_ip || true)"
      if [[ -z "$new_ip" ]]; then log "attempt ${attempt}: no egress ip"; stop_usque; sleep 3; continue; fi
      if [[ -n "$old_ip" && "$new_ip" == "$old_ip" ]]; then log "attempt ${attempt}: same ip ${new_ip}"; stop_usque; sleep 3; continue; fi
      rm -f "$backup"; flush_app_cache
      log "new WARP egress ip: ${new_ip} (was ${old_ip:-unknown})"; return 0
    fi
    log "rotation attempt ${attempt} failed"; stop_usque; sleep 3
  done
  log "rotation failed — restoring previous WARP device"
  [[ -s "$backup" ]] && mv -f "$backup" "$CONFIG" || true
  start_tunnel || true
  return 1
}
rotation_loop() {
  local request_file="${WARP_ROTATE_REQUEST_FILE:-/tmp/warp-rotate-request}"
  local waited=0
  while sleep 5; do
    if [[ -s "$request_file" ]]; then
      log "rotation requested by app: $(cat "$request_file" 2>/dev/null || true)"
      rm -f "$request_file" || true
      rotate_warp || log "requested rotation failed"
      waited=0; continue
    fi
    [[ "$ROTATE_INTERVAL" -gt 0 ]] || continue
    waited=$((waited + 5))
    if [[ "$waited" -ge "$ROTATE_INTERVAL" ]]; then rotate_warp || log "rotation failed"; waited=0; fi
  done
}

run_warp() {
  mkdir -p "$(dirname "$CONFIG")"
  if [[ ! -s "$CONFIG" ]]; then
    log "no WARP config — registering"
    register_warp || { log "usque register failed"; exit 1; }
  else
    log "reusing WARP config at $CONFIG"
  fi
  start_tunnel || exit 1
  export PROXY="${PROXY_OVERRIDE:-socks5://${SOCKS_ADDR}:${SOCKS_PORT}}"
  log "WARP egress ip: $(tunnel_ip || echo unknown)"
  rotation_loop & ROTATE_PID=$!
  start_node
  set +e; wait "$NODE_PID"; local st=$?; set -e
  log "Node server exited with status ${st}"
  cleanup "$st"
}

case "$MODE" in
  direct) run_direct ;;
  warp)   run_warp ;;
  *) log "invalid EGRESS_MODE=$MODE (use direct|warp)"; exit 1 ;;
esac
