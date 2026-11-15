#!/bin/sh
# DSH refuses wildcard bind addresses; bind the container's own interface.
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
exec dsh web --no-open --host "$HOST" --port "${DSH_PORT:-8080}"
