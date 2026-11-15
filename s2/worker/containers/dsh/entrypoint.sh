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
exec dsh web --no-open --host "$HOST" --port "${DSH_PORT:-8080}"
