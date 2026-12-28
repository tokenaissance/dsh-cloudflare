#!/bin/sh
# Upload the current workspace as an R2 snapshot. Run it before the container
# stops (or on demand from inside the container / from a DSH command).
set -eu
: "${DSH_S2_ENDPOINT:?DSH_S2_ENDPOINT is required}"
: "${DSH_S2_TOKEN:?DSH_S2_TOKEN is required}"
WS_DIR="${DSH_S2_WORKSPACE:-/workspace}"
AUTH="Authorization: Bearer ${DSH_S2_TOKEN}"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
tar czf "$TMP" -C "$WS_DIR" .
curl -fsS -X PUT -H "$AUTH" -H 'content-type: application/gzip' \
  --data-binary @"$TMP" "${DSH_S2_ENDPOINT}/v1/blobs/workspace/snapshot.tar.gz" -o /dev/null -w 'dsh-snapshot: uploaded %{size_upload} bytes as workspace/snapshot.tar.gz\n'
