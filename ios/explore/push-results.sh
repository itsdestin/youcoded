#!/usr/bin/env bash
# push-results.sh <plan-id>: puts one plan's pictures, notes and logs on the branch `ios-explore-out`, so they can be
# read while the simulator keeps running (an artifact is only downloadable after the whole job ends).
# WHY a branch: GitHub offers no other way to read files from a job that is still running.
set -u
cd "$EXPLORE_OUTWT" || exit 0
dest="run-${GITHUB_RUN_ID}/$1"
mkdir -p "$dest" && cp -R "$EXPLORE_OUT/$1/." "$dest/"
git add "$dest"
git -c user.name="explore-bot" -c user.email="explore-bot@users.noreply.github.com" commit -q -m "explore results: run ${GITHUB_RUN_ID} plan $1" || exit 0
for i in 1 2 3; do git push -q origin HEAD:ios-explore-out && exit 0; git pull -q --rebase origin ios-explore-out; done
exit 0
