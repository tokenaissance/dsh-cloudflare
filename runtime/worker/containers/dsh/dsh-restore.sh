#!/bin/sh
set -eu
: "${DSH_S2_ENDPOINT:?DSH_S2_ENDPOINT is required}"
: "${DSH_S2_TOKEN:?DSH_S2_TOKEN is required}"
WS_DIR="${DSH_S2_WORKSPACE:-/workspace}"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
status="$(curl -sS --max-time 15 -H "Authorization: Bearer ${DSH_S2_TOKEN}" -o "$TMP" -w '%{http_code}' "${DSH_S2_ENDPOINT}/v1/blobs/workspace/snapshot.tar.gz")"
case "$status" in
  200) mkdir -p "$WS_DIR"; tar xzf "$TMP" -C "$WS_DIR" ;;
  404) echo 'dsh-restore: no workspace snapshot' ;;
  *) echo "dsh-restore: request failed ($status)" >&2; exit 1 ;;
esac
