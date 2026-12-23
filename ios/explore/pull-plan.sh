#!/usr/bin/env bash
# Copies the newest plan.json from the branch `ios-explore-in` to /tmp/explore-plan.json (the explore job's inbox).
# WHY a separate branch and not this one: pushing a plan to the app branch would start the iPhone CI on every plan.
git fetch -q origin ios-explore-in 2>/dev/null && git show FETCH_HEAD:plan.json > /tmp/explore-plan.json.new 2>/dev/null && mv /tmp/explore-plan.json.new /tmp/explore-plan.json
exit 0
