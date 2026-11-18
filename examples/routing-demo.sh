#!/bin/sh
set -eu
repo=$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)
cli="$repo/src/cli.ts"
if [ ! -f "$cli" ]; then
  cli="$repo/dist/cli.js"
fi
workspace=$(mktemp -d)
cd "$workspace"
git init -q

ta() { node "$cli" --workspace "$workspace" "$@"; }
field() {
  node -p 'process.argv[2].split(".").reduce((value, key) => value[key], require(process.argv[1]))' "$PWD/$1" "$2"
}

# The billing case is protected. The order case should improve.
cat > initial.json <<'JSON'
{
  "domain": "workflow",
  "profile": "production",
  "gate": {"minPairs": 1, "minAgeMs": 0},
  "artifact": {"defaultQueue": "manual", "rules": [
    {"when": {"topic": "billing"}, "then": {"queue": "billing"}}
  ]},
  "cases": [
    {"id": "billing", "input": {"topic": "billing"}, "expected": {"queue": "billing"}, "protected": true},
    {"id": "order", "input": {"topic": "order"}, "expected": {"queue": "orders"}}
  ]
}
JSON
ta improvement-init routing initial.json > initial-receipt.json
parent=$(field initial-receipt.json release.id)
cat > candidate.json <<JSON
{
  "parent": "$parent",
  "developmentRuns": [],
  "artifact": {"defaultQueue": "manual", "rules": [
    {"when": {"topic": "billing"}, "then": {"queue": "billing"}},
    {"when": {"topic": "order"}, "then": {"queue": "orders"}}
  ]}
}
JSON
ta improvement-trial routing candidate.json > trial.json
trial=$(field trial.json id)

# Use a distinct input for the paired shadow run.
printf '%s\n' '{"topic":"order","priority":"normal"}' > order.json
printf '%s\n' '{"schemaVersion":1,"minRuns":1,"maxFailedRuns":0,"maxElapsedP95Ms":30000,"maxAgeMs":180000}' > limits.json
ta improvement-stage routing "$trial" limits.json > stage.json
rollout=$(field stage.json rolloutId)
ta improvement-shadow routing "$rollout" demo-order order.json > shadow.json
run=$(field shadow.json run.id)
[ "$(field shadow.json run.baseline.output.queue)" = manual ]
[ "$(field shadow.json run.candidate.output.queue)" = orders ]
ta improvement-status routing > before.json
[ "$(field before.json release.id)" = "$parent" ]
printf 'Shadow: manual -> orders. The original release is still active.\n'

# Record the demo reviewer's judgment, then approve the trial explicitly.
cat > feedback.json <<'JSON'
{
  "source": "demo-review",
  "baseline": {"accepted": false, "protectedPass": true},
  "candidate": {"accepted": true, "protectedPass": true}
}
JSON
ta improvement-feedback routing "$run" feedback.json > feedback-receipt.json
ta improvement-rollout-status routing > readiness.json
[ "$(field readiness.json status)" = ready ]
ta improvement-promote routing "$trial" > promoted.json
printf 'Promoted with qualification digest %s\n' "$(field promoted.json release.qualificationSha256)"

printf '%s\n' '{"topic":"billing"}' > billing.json
ta improvement-run routing billing.json > billing-receipt.json
[ "$(field billing-receipt.json baseline.output.queue)" = billing ]
printf 'Protected route: billing -> billing\n'
ta improvement-replay routing "$run" > replay.json
[ "$(field replay.json reproduced)" = true ]
printf 'Paired result reproduced.\n'
ta improvement-rollback routing > rollback.json
[ "$(field rollback.json release.id)" = "$parent" ]
printf 'Original release restored. Receipts saved in %s\n' "$workspace"
