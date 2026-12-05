#!/usr/bin/env bash
# Deploy the composition, then offer to run the proof.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

WRANGLER=(pnpm exec wrangler)

if ! command -v pnpm >/dev/null 2>&1; then
  echo "error: pnpm is required (https://pnpm.io)" >&2
  exit 1
fi
[ -d node_modules ] || pnpm install

if ! "${WRANGLER[@]}" whoami >/dev/null 2>&1; then
  cat >&2 <<'MSG'
Not logged in to Cloudflare.

  pnpm exec wrangler login

then run this script again.
MSG
  exit 1
fi

ADMIN_TOKEN="${ADMIN_TOKEN:-}"
if [ -z "$ADMIN_TOKEN" ]; then
  if command -v openssl >/dev/null 2>&1; then
    default="$(openssl rand -hex 24)"
  else
    default="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
  fi
  printf 'Admin token [%s]: ' "$default"
  read -r answer
  ADMIN_TOKEN="${answer:-$default}"
fi

echo
echo "== deploy =="
out="$("${WRANGLER[@]}" deploy 2>&1 | tee /dev/stderr)"
url="$(printf '%s\n' "$out" | sed $'s/\x1b\\[[0-9;]*m//g' | grep -Eo 'https://[A-Za-z0-9._-]+\.workers\.dev' | tail -1 || true)"

if [ -z "$url" ]; then
  echo "Deployed, but the workers.dev URL was not in the output." >&2
  exit 0
fi

echo
echo "== ADMIN_TOKEN =="
printf '%s' "$ADMIN_TOKEN" | "${WRANGLER[@]}" secret put ADMIN_TOKEN >/dev/null

[ -f .dev.vars ] || printf 'ADMIN_TOKEN=%s\n' "$ADMIN_TOKEN" > .dev.vars

cat <<TXT

Deployed:    $url
Admin token: $ADMIN_TOKEN
Saved to:    .dev.vars (gitignored)

  curl -s "$url/g/proof/cypher" -H "authorization: Bearer $ADMIN_TOKEN" \\
    -H 'content-type: application/json' \\
    -d '{"script":"RETURN 1 AS n"}'

TXT

printf 'Run the proof now? [Y/n] '
read -r answer
case "${answer:-Y}" in
  [Yy]*) node examples/proof.mjs "$url" "$ADMIN_TOKEN" ;;
  *) echo; echo "Later: node examples/proof.mjs '$url' '$ADMIN_TOKEN'" ;;
esac
