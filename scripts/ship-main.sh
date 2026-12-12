#!/bin/sh
# Usage: sh scripts/ship-main.sh <sha>
# Waits for the branch CI of one commit. Only if every check succeeded and `main` can be fast-forwarded to it, pushes the
# commit to `main`, then watches the `main` CI and confirms `origin/main` equals the commit. Never forces or merges.
# Skipped jobs on `main` count as green: the workflow skips what the branch run already passed.
# Needs the `gh` CLI (REST only). Meant to run as a background task. The repository comes from `repository` in
# package.json, else the `origin` remote; set REPO=owner/name to override.
# Exits 1 if GitHub requests keep failing (three tries) or the push to `main` is refused.
[ -n "$1" ] || { echo "usage: sh scripts/ship-main.sh <sha>" >&2; exit 2; }
dir=$(cd "$(dirname "$0")" && pwd)
cd "$dir/.." || exit 1
# The final check compares full hashes, so a short one is resolved first.
SHA=$(git rev-parse --verify --quiet "$1^{commit}") || { echo "$1 is not a commit in this repository." >&2; exit 2; }
# The repository: REPO if set, else "repository" in package.json (so a stale or recreated origin URL cannot break the
# GitHub requests), else the origin remote.
repo="${REPO:-$(sed -n 's/^[[:space:]]*"repository"[[:space:]]*:[[:space:]]*"github:\([^"]*\)".*/\1/p' package.json 2>/dev/null | head -1)}"
repo="${repo:-$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')}"
pause() { timeout "$1" tail -f /dev/null; }
# One GitHub API query on the commit's check runs. A failed request is tried three times, five seconds apart, and then
# ends the script with gh's message (a renamed repository, a lost login), instead of waiting for an answer that never comes.
checks() {
  tries=0
  while :; do
    out=$(gh api "repos/$repo/commits/$SHA/check-runs" --jq "$1" 2>&1) && { printf '%s\n' "$out"; return 0; }
    tries=$((tries + 1))
    if [ "$tries" -ge 3 ]; then
      echo "GitHub request for $repo failed: $out" >&2
      echo "If the repository was renamed, point origin at the new name (git remote set-url origin <url>) or set REPO=owner/name." >&2
      return 1
    fi
    pause 5
  done
}
count_all='.check_runs | length'
count_open='[.check_runs[] | select(.status != "completed")] | length'

total=$(checks "$count_all") || exit 1
open=$(checks "$count_open") || exit 1
until [ "$total" -ge 2 ] && [ "$open" = 0 ]; do
  pause 5
  total=$(checks "$count_all") || exit 1
  open=$(checks "$count_open") || exit 1
done
echo "Branch CI for $SHA:"
summary=$(checks '.check_runs[] | "  \(.name): \(.conclusion)  \(.started_at) -> \(.completed_at)"') || exit 1
printf '%s\n' "$summary"
bad=$(checks '[.check_runs[] | select(.conclusion != "success")] | length') || exit 1
if [ "$bad" != 0 ]; then
  echo "Branch CI is not green: main NOT pushed."; exit 1
fi
git fetch -q origin main
if ! git merge-base --is-ancestor origin/main "$SHA"; then
  echo "main is not an ancestor of $SHA: not a fast-forward, main NOT pushed."; exit 1
fi
pushed=$(git push origin "$SHA:refs/heads/main" 2>&1) || { echo "$pushed" | tail -3; echo "Push to main failed."; exit 1; }
printf '%s\n' "$pushed" | tail -2
# The main run adds its own check runs: wait up to a minute for them to register before watching. If none appear (the
# push changed nothing, so no run started), watch what exists.
n=0
total=$(checks "$count_all") || exit 1
while [ "$total" -lt 4 ] && [ "$n" -lt 12 ]; do pause 5; n=$((n + 1)); total=$(checks "$count_all") || exit 1; done
[ "$total" -ge 4 ] || echo "No new main run appeared within a minute: showing the runs that exist."
echo "Main CI for $SHA:"
sh "$dir/ci-watch.sh" "$SHA" || exit 1
git fetch -q origin main
echo "origin/main is $(git rev-parse origin/main); commit is $SHA"
[ "$(git rev-parse origin/main)" = "$SHA" ] && echo "main is up to date with the commit."
