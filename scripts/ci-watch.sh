#!/bin/sh
# Usage: sh scripts/ci-watch.sh <sha>
# Waits until every check run on a commit has completed (or been cancelled), then prints each job's result with its
# start and end times. For failed jobs it also prints the failing test names and error lines from the job log.
# Needs the `gh` CLI (REST only). Meant to run as a background task after a push. The repository comes from the
# `origin` remote; set REPO=owner/name to override.
sha="$1"
[ -n "$sha" ] || { echo "usage: sh scripts/ci-watch.sh <sha>" >&2; exit 2; }
repo="${REPO:-$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')}"
pause() { timeout "$1" tail -f /dev/null; }
runs() { gh api "repos/$repo/commits/$sha/check-runs" --jq "$1" 2>/dev/null; }

# Give GitHub up to a minute to register the runs after a push.
n=0
while [ "$(runs '.total_count')" = "0" ] && [ "$n" -lt 12 ]; do pause 5; n=$((n + 1)); done
until [ "$(runs '[.check_runs[] | select(.status != "completed")] | length' || echo 1)" = "0" ]; do pause 10; done

runs '.check_runs[] | "\(.name): \(.conclusion)  \(.started_at) -> \(.completed_at)"'
for id in $(runs '.check_runs[] | select(.conclusion == "failure") | .id'); do
  echo "--- failure details (job $id)"
  gh api "repos/$repo/actions/jobs/$id/logs" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' \
    | grep -E "===== FAIL|\(fail\)|^[0-9TZ:.-]+ error:|FAILED:|error TS" | cut -c1-220 | head -25
done
