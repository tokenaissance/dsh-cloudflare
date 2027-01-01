#!/bin/sh
# DSH refuses wildcard bind addresses; bind the container's own interface.
# Fixes:
# - Zero `node -e` / `getent` / `hostname -I` forks inside the IP discovery loop.
# - Refreshes Cloudflare container CA cert when present (interceptOutboundHttps).
# - Replaces 40 forks/sec grep|tail|sed token poller with event-driven
#   `dsh-token-watch.mjs` (atomic 0600 write, redacted logs, zero torn reads).
# - Runs best-effort incremental `dsh-snapshot.sh` on SIGTERM after `dsh` exits.
set -eu
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

# Trust runtime-injected Cloudflare container CA when outbound HTTPS interception is active.
if [ -f /etc/cloudflare/certs/cloudflare-containers-ca.crt ]; then
  export NODE_EXTRA_CA_CERTS=/etc/cloudflare/certs/cloudflare-containers-ca.crt
  if command -v update-ca-certificates >/dev/null 2>&1; then
    cp /etc/cloudflare/certs/cloudflare-containers-ca.crt /usr/local/share/ca-certificates/cloudflare-containers-ca.crt 2>/dev/null || true
    update-ca-certificates >/dev/null 2>&1 || true
  fi
fi

HOST="${DSH_BIND_HOST:-}"
find_ip() {
  ip -4 -o addr show scope global 2>/dev/null | awk 'NR==1{split($4,a,"/");print a[1];exit}' || true
}

if [ -z "$HOST" ]; then
  if command -v ip >/dev/null 2>&1; then
    i=0
    while [ "$i" -lt 400 ]; do
      HOST="$(find_ip)"
      [ -n "$HOST" ] && break
      i=$((i + 1))
      sleep 0.05
    done
  fi
  # Single Node fallback only if `ip` binary is missing or returned nothing.
  if [ -z "$HOST" ]; then
    HOST="$(node -e 'const n=require("os").networkInterfaces();for(const k of Object.keys(n))for(const a of n[k])if(a.family==="IPv4"&&!a.internal){process.stdout.write(a.address);process.exit(0)}' 2>/dev/null || true)"
  fi
fi

if [ -z "$HOST" ]; then
  echo "dsh-entrypoint: no concrete IPv4 bind address found" >&2
  exit 1
fi

# Restore workspace + optional profile patch from the control plane on cold start.
if [ "${DSH_S2_RESTORE:-0}" = "1" ]; then
  /usr/local/bin/dsh-restore.sh
fi

TOKEN_FILE=/tmp/dsh-token
FIFO=/tmp/dsh-out.fifo
rm -f "$TOKEN_FILE" "$TOKEN_FILE".tmp.* "$FIFO"
mkfifo -m 0600 "$FIFO"

set -- dsh web --patch /usr/local/lib/node_modules/@deepseek-ai/dsh/session-patch.yml --no-open --host "$HOST" --port "${DSH_PORT:-8080}"
if [ -n "${DSH_PUBLIC_URL:-}" ]; then
  set -- "$@" --public-url "$DSH_PUBLIC_URL"
fi
# Keep --trusted-host last: the flag is variadic and would swallow following options.
if [ -n "${DSH_TRUSTED_HOST:-}" ]; then
  set -- "$@" --trusted-host "$DSH_TRUSTED_HOST"
fi

# Event-driven token watcher reads from FIFO: 0 polling forks, atomic 0600 rename, redacted logs.
node /usr/local/bin/dsh-token-watch.mjs <"$FIFO" &
watcher_pid=$!

"$@" >"$FIFO" 2>&1 &
pid=$!

shutting_down=0
trap 'shutting_down=1; kill -TERM "$pid" 2>/dev/null || true' TERM INT

status=0
while :; do
  if wait "$pid"; then
    status=0
    break
  else
    status=$?
    kill -0 "$pid" 2>/dev/null || break
  fi
done

wait "$watcher_pid" 2>/dev/null || true
rm -f "$FIFO"

# Best-effort incremental workspace snapshot on graceful shutdown / idle stop.
if [ "$shutting_down" = "1" ] && [ "${DSH_S2_SNAPSHOT_ON_STOP:-1}" = "1" ] && [ -n "${DSH_S2_ENDPOINT:-}" ] && [ -n "${DSH_S2_TOKEN:-}" ]; then
  /usr/local/bin/dsh-snapshot.sh || echo "dsh-entrypoint: shutdown snapshot failed" >&2
fi

exit "$status"
