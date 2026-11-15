#!/bin/sh
# DSH refuses wildcard bind addresses; bind the container's own interface.
# The WorkspaceDO forwards with the tenant authority (or `container` when it
# has no handle), so `--trusted-host` is supplied through DSH_TRUSTED_HOST.
# Any explicit args are executed as-is (debug/ops): `docker run image dsh --version`.
set -eu
if [ "$#" -gt 0 ]; then
  exec "$@"
fi
HOST="${DSH_BIND_HOST:-}"
if [ -z "$HOST" ]; then
  HOST="$(hostname -i 2>/dev/null | awk '{print $1}')"
fi
if [ -z "$HOST" ]; then
  HOST="$(hostname -I 2>/dev/null | awk '{print $1}')"
fi
# Restore workspace/profile from the control plane on cold start (S2 v1).
if [ "${DSH_S2_RESTORE:-0}" = "1" ]; then
  /usr/local/bin/dsh-restore.sh || echo "dsh-restore: restore failed; starting with an empty workspace" >&2
fi

# dsh web prints its process-level launch token on stdout:
#   dsh web: http://<host>:<port>/?token=<token>
# Keep that line out of the container log (the token must not leave the
# container/DO hop) and park the token in a 0600 file the DO reads with
# `container.exec(['sh','-c','cat /tmp/dsh-token'])`.
LOG=/tmp/dsh.log
TOKEN_FILE=/tmp/dsh-token
rm -f "$TOKEN_FILE"
: > "$LOG"

set -- dsh web --no-open --host "$HOST" --port "${DSH_PORT:-8080}"
# Advertised URL for absolute links in the UI (grants no trust); set by the
# workspace dispatcher, which knows the handle.
if [ -n "${DSH_PUBLIC_URL:-}" ]; then
  set -- "$@" --public-url "$DSH_PUBLIC_URL"
fi
# The DO proxies with `Host: container`, so that is the authority dsh must
# accept for its /api browser-trust fence. Keep this last: the flag's argument
# is variadic and would swallow a following option.
if [ -n "${DSH_TRUSTED_HOST:-}" ]; then
  set -- "$@" --trusted-host "$DSH_TRUSTED_HOST"
fi

# stdout and stderr both go to the log file only (never to the container log,
# which must not carry the launch token). dsh stays the child we wait for, so
# its exit status is the container's exit status.
"$@" >>"$LOG" 2>&1 &
pid=$!

# Publish the last token printed so far. The token is constant per process;
# `tail -n 1` keeps the "last occurrence" contract if dsh ever prints it twice.
(
  i=0
  while [ "$i" -lt 600 ]; do
    token="$(grep -oE '[?]token=[A-Za-z0-9_-]+' "$LOG" 2>/dev/null | tail -n 1 | sed 's/^[?]token=//')"
    if [ -n "$token" ]; then
      (umask 077 && printf '%s' "$token" >"$TOKEN_FILE")
      exit 0
    fi
    i=$((i + 1))
    sleep 0.1
  done
) &
poller=$!

# Forward termination requests to dsh, then keep waiting for it so a signal
# does not cut its shutdown short.
trap 'kill -TERM "$pid" 2>/dev/null || true' TERM INT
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

kill "$poller" 2>/dev/null || true
exit "$status"
