#!/bin/sh
# Usage: sh scripts/ship-main.sh <sha>
# Waits for the branch CI of one commit. Only if every check succeeded and `main` can be fast-forwarded to it, pushes the
# commit to `main`, then watches the `main` CI and confirms `origin/main` equals the commit. Never forces or merges.
# Skipped jobs on `main` count as green: the workflow skips what the branch run already passed.
# Needs the `gh` CLI (REST only). Meant to run as a background task. Set REPO=owner/name to override the repository.
[ -n "$1" ] || { echo "usage: sh scripts/ship-main.sh <sha>" >&2; exit 2; }
dir=$(cd "$(dirname "$0")" && pwd)
cd "$dir/.." || exit 1
# The final check compares full hashes, so a short one is resolved first.
SHA=$(git rev-parse --verify --quiet "$1^{commit}") || { echo "$1 is not a commit in this repository." >&2; exit 2; }
repo="${REPO:-$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##')}"
pause() { timeout "$1" tail -f /dev/null; }
checks() { gh api "repos/$repo/commits/$SHA/check-runs" --jq "$1"; }

until [ "$(checks '.check_runs | length')" -ge 2 ] && [ "$(checks '[.check_runs[] | select(.status != "completed")] | length')" = 0 ]; do pause 5; done
echo "Branch CI for $SHA:"
checks '.check_runs[] | "  \(.name): \(.conclusion)  \(.started_at) -> \(.completed_at)"'
if [ "$(checks '[.check_runs[] | select(.conclusion != "success")] | length')" != 0 ]; then
  echo "Branch CI is not green: main NOT pushed."; exit 1
fi
git fetch -q origin main
if ! git merge-base --is-ancestor origin/main "$SHA"; then
  echo "main is not an ancestor of $SHA: not a fast-forward, main NOT pushed."; exit 1
fi
git push origin "$SHA:refs/heads/main" 2>&1 | tail -2
# The main run adds its own check runs: wait until they are registered before watching.
until [ "$(checks '.check_runs | length')" -ge 4 ]; do pause 5; done
echo "Main CI for $SHA:"
sh "$dir/ci-watch.sh" "$SHA"
git fetch -q origin main
echo "origin/main is $(git rev-parse origin/main); commit is $SHA"
[ "$(git rev-parse origin/main)" = "$SHA" ] && echo "main is up to date with the commit."
