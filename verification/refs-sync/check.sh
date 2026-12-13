#!/usr/bin/env bash
# Checks the `rigging refs sync` model: the rules that must hold for what
# a sync leaves on disk across crashes and concurrent runs.
# MODEL_DIR=<folder> checks a copy of the .tla and .cfg files there instead
# (for trying a model change in scratch).
# TLC's full output goes to ${OUT:-a temp folder}.
# Exit 0: every rule in main.cfg holds.
# Exit 1: a rule broke; the output says which.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=${OUT:-$(mktemp -d)}
mkdir -p "$out"
# Inside the repo, so tlc.sh finds the repo's mise.toml.
work=$(mktemp -d "$here/.work.XXXXXX")
trap 'rm -rf "$work"' EXIT

model=${MODEL_DIR:-$here}
cp "$model"/*.tla "$model"/*.cfg "$work"/

status=0

echo "== rules: NeverTouchesUnmanaged, ReaderSeesWholeSnapshot, PinnedSnapshotKept, OneSyncAtATime, NeverDeletesLiveStaging, RecoverableAfterCrash, NoLeftoverStaging, NoLeftoverLock"
"$here/../tlc.sh" "$work/RefsSync.tla" "$work/main.cfg" >"$out/main.out" 2>&1 || true
result=$(cat "$out/main.out")
if grep -q "Model checking completed. No error has been found." <<<"$result"; then
  grep "distinct states found" <<<"$result"
  echo "ok"
else
  grep -E "^Error|violated|^State [0-9]+:" <<<"$result" | sed 's/ line [0-9].*//'
  echo "FAIL: a rule broke. Read the path with /statechart before you decide it is a bug. Output: $out/main.out"
  status=1
fi

exit $status
