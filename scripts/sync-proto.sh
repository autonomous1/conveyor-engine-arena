#!/usr/bin/env bash
# Re-sync the bot-client fork: make proto/ a copy of src/ after a migration.
#
#   scripts/sync-proto.sh            # build, review, check, apply
#   scripts/sync-proto.sh --dry-run  # build and print the stat, do not apply
#
# The direction matters: this collapses the PROTOTYPE onto PRODUCTION. Run it only
# after the coder's migration has landed in src/ and the residual diff is accounted
# for (D21); while proto/ is ahead, this is the destructive direction.
set -euo pipefail

cd ~/dev/conveyor-engine-arena

DRY=0
[[ "${1:-}" == "--dry-run" ]] && DRY=1

PATCH="plan/dsh-tasks/logs/resync-$(date +%F)-src-to-proto.diff"
mkdir -p "$(dirname "$PATCH")"

# 1. diff proto → src, then retarget both header paths at proto so it applies TO proto.
# `git diff --no-index` exits 1 when the trees differ, which is the expected case.
if ! git diff --no-index packages/bot-client/proto packages/bot-client/src \
  | sed -E -e '/^diff --git /{s#([ab])/packages/bot-client/src/#\1/packages/bot-client/proto/#g}' \
           -e 's#^--- a/packages/bot-client/src/#--- a/packages/bot-client/proto/#' \
           -e 's#^\+\+\+ b/packages/bot-client/src/#+++ b/packages/bot-client/proto/#' \
  > "$PATCH"; then
  : # differences found — that is the point
fi

if [[ ! -s "$PATCH" ]]; then
  echo "sync-proto: proto and src are already identical; nothing to do"
  exit 0
fi

# 2. review, then check it applies
git apply --stat "$PATCH"
git apply --check "$PATCH"

if [[ "$DRY" -eq 1 ]]; then
  echo "sync-proto: dry-run — patch at $PATCH, not applied"
  exit 0
fi

# 3. apply
git apply "$PATCH"

# 4. prove the fork is now a copy — this prints only when they are identical
if git diff --no-index packages/bot-client/src packages/bot-client/proto; then
  echo "sync-proto: proto == src"
else
  echo "sync-proto: proto still differs from src" >&2
  exit 1
fi
