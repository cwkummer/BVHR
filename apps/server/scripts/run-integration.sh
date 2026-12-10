#!/bin/sh
# Runs every integration test file in parallel, each in its own `bun test` process (each file boots its own
# Worker on its own port with its own database, so they do not interfere). A file's output is printed in one
# piece when it finishes, and the exit status is non-zero if any file failed.
#
#   scripts/run-integration.sh [file ...]     # default: every integration/*.integration.test.ts
#   INTEGRATION_JOBS=2 scripts/run-integration.sh   # fewer at once (default 4)
#
# The slowest files are started first, so the run takes about as long as the slowest one.
cd "$(dirname "$0")/.." || exit 1

JOBS="${INTEGRATION_JOBS:-4}"
SLOWEST_FIRST="match-timeout battle-rounds api-and-protocol battle-fleeing battle-rematch"

if [ "$#" -gt 0 ]; then
  files="$*"
else
  files=""
  for name in $SLOWEST_FIRST; do files="$files integration/$name.integration.test.ts"; done
  for f in integration/*.integration.test.ts; do
    case " $files " in *" $f "*) ;; *) files="$files $f" ;; esac
  done
fi

out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
export out

printf '%s\n' $files | xargs -P "$JOBS" -I{} sh -c '
  f="{}"
  log="$out/$(basename "$f").log"
  start=$(date +%s)
  if bun test "./$f" --timeout 120000 >"$log" 2>&1; then status=PASS; else status=FAIL; fi
  secs=$(( $(date +%s) - start ))
  {
    echo "===== $status ($secs s) $f"
    if [ "$status" = FAIL ]; then cat "$log"; else tail -n 4 "$log"; fi
  }
  [ "$status" = PASS ] && : >"$log.pass"
  exit 0
'

failed=0
for f in $files; do
  [ -e "$out/$(basename "$f").log.pass" ] || { echo "FAILED: $f"; failed=1; }
done
exit $failed
