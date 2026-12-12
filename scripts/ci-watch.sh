#!/bin/sh
# Usage: sh scripts/ci-watch.sh <sha>
# Waits until every check run on a commit has completed (or been cancelled), then prints each job's result with its
# start and end times. For failed jobs it also prints the failing test names and error lines from the job log.
# Needs the `gh` CLI (REST only). Meant to run as a background task after a push. The repository comes from `repository`
# in package.json, else the `origin` remote; set REPO=owner/name to override. Exits 1 if GitHub requests keep failing (three tries).
sha="$1"
[ -n "$sha" ] || { echo "usage: sh scripts/ci-watch.sh <sha>" >&2; exit 2; }
# The repository: REPO if set, else "repository" in package.json (so a stale or recreated origin URL cannot break the
# GitHub requests), else the origin remote.
repo="${REPO:-$(sed -n 's/^[[:space:]]*"repository"[[:space:]]*:[[:space:]]*"github:\([^"]*\)".*/\1/p' package.json 2>/dev/null | head -1)}"
repo="${repo:-$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')}"
pause() { timeout "$1" tail -f /dev/null; }
# One GitHub API query on the commit's check runs. A failed request is tried three times, five seconds apart, and then
# ends the script with gh's message (a renamed repository, a lost login), instead of waiting for an answer that never comes.
runs() {
  tries=0
  while :; do
    out=$(gh api "repos/$repo/commits/$sha/check-runs" --jq "$1" 2>&1) && { printf '%s\n' "$out"; return 0; }
    tries=$((tries + 1))
    if [ "$tries" -ge 3 ]; then
      echo "GitHub request for $repo failed: $out" >&2
      echo "If the repository was renamed, point origin at the new name (git remote set-url origin <url>) or set REPO=owner/name." >&2
      return 1
    fi
    pause 5
  done
}

# Give GitHub up to a minute to register the runs after a push.
n=0
total=$(runs '.total_count') || exit 1
while [ "$total" = "0" ] && [ "$n" -lt 12 ]; do pause 5; n=$((n + 1)); total=$(runs '.total_count') || exit 1; done
open=$(runs '[.check_runs[] | select(.status != "completed")] | length') || exit 1
until [ "$open" = "0" ]; do pause 10; open=$(runs '[.check_runs[] | select(.status != "completed")] | length') || exit 1; done

summary=$(runs '.check_runs[] | "\(.name): \(.conclusion)  \(.started_at) -> \(.completed_at)"') || exit 1
[ -z "$summary" ] || printf '%s\n' "$summary"
failed=$(runs '.check_runs[] | select(.conclusion == "failure") | .id') || exit 1
for id in $failed; do
  echo "--- failure details (job $id)"
  gh api "repos/$repo/actions/jobs/$id/logs" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' \
    | grep -E "===== FAIL|\(fail\)|^[0-9TZ:.-]+ error:|FAILED:|error TS" | cut -c1-220 | head -25
done
