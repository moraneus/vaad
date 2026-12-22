#!/usr/bin/env bash
# Retry a Cloudflare Pages deploy through the intermittent control-plane error
#
#   Failed to publish your Function. Got error: Unknown internal error occurred.
#
# This failure is on Cloudflare's side — it hits static-only projects too, and
# the same bundle publishes fine once the control plane recovers. Asset upload
# is idempotent and already-uploaded files are skipped, so retrying is cheap.
#
# Usage:
#   scripts/deploy-retry.sh              # prod  → vaad-bayit      (repo root)
#   scripts/deploy-retry.sh demo         # demo  → demo-vaad-bayit (demo/)
#   ATTEMPTS=20 DELAY=120 scripts/deploy-retry.sh
#
# Runs from the tree that owns the matching wrangler.toml, regardless of the
# caller's cwd — deploying demo/public from the repo root would otherwise pick
# up the production bindings.
#
# Note: this deploys code only. The D1 schema is applied separately with
#   npx wrangler d1 execute vaad-db --remote --file=./schema.sql

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET="${1:-prod}"
ATTEMPTS="${ATTEMPTS:-10}"
DELAY="${DELAY:-60}"

case "$TARGET" in
  prod) TREE="$ROOT";       PROJECT="vaad-bayit" ;;
  demo) TREE="$ROOT/demo";  PROJECT="demo-vaad-bayit" ;;
  *) echo "usage: $(basename "$0") [prod|demo]" >&2; exit 2 ;;
esac

# --branch is pinned to the project's production branch on purpose.
#
# `wrangler pages deploy` otherwise infers the branch from git. Any branch
# that isn't the production one publishes a PREVIEW deployment to
# <branch>.<project>.pages.dev and leaves the live site untouched — while
# still printing "Deployment complete!", so it reads as a successful deploy.
# That silently stranded a release once (2026-12-15: work deployed from a
# feature branch, production kept serving a five-week-old build).
BRANCH="main"

[ -f "$TREE/wrangler.toml" ] || { echo "no wrangler.toml in $TREE" >&2; exit 2; }
cd "$TREE" || exit 2

echo "deploying $PROJECT from $TREE (branch=$BRANCH -> production)"
for i in $(seq 1 "$ATTEMPTS"); do
  echo "── attempt $i/$ATTEMPTS at $(date '+%H:%M:%S')"
  if npx wrangler pages deploy ./public --project-name="$PROJECT" --branch "$BRANCH"; then
    echo "✅ deployed on attempt $i"
    exit 0
  fi
  if [ "$i" -lt "$ATTEMPTS" ]; then
    echo "⏳ still failing — waiting ${DELAY}s"
    sleep "$DELAY"
  fi
done

echo "❌ gave up after $ATTEMPTS attempts."
echo "   If it has been failing for hours, it is worth opening a Cloudflare ticket."
exit 1
