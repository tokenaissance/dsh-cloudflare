#!/bin/sh
# Restore the user's workspace snapshot and (read-only v1) profile patch from
# the control plane before dsh starts. Requires DSH_S2_ENDPOINT + DSH_S2_TOKEN.
set -eu
: "${DSH_S2_ENDPOINT:?DSH_S2_ENDPOINT is required}"
: "${DSH_S2_TOKEN:?DSH_S2_TOKEN is required}"
WS_DIR="${DSH_S2_WORKSPACE:-/workspace}"
AUTH="Authorization: Bearer ${DSH_S2_TOKEN}"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

if curl -fsS --max-time 15 -H "$AUTH" -o "$TMP" "${DSH_S2_ENDPOINT}/v1/blobs/workspace/snapshot.tar.gz" 2>/dev/null; then
  mkdir -p "$WS_DIR"
  tar xzf "$TMP" -C "$WS_DIR"
  echo "dsh-restore: workspace restored into $WS_DIR"
else
  echo "dsh-restore: no workspace snapshot (first start)"
fi

if curl -fsS --max-time 15 -H "$AUTH" -o "$TMP" "${DSH_S2_ENDPOINT}/v1/blobs/profile/cordis.patch.yml" 2>/dev/null; then
  mkdir -p "${HOME}/.dsh/profiles/web"
  cp "$TMP" "${HOME}/.dsh/profiles/web/cordis.patch.yml"
  echo "dsh-restore: read-only profile restored"
fi
