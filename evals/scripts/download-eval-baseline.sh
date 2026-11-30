#!/usr/bin/env bash
# Look only at successful runs from the expected branch/event. A dry-run or
# no-key workflow can succeed without producing a baseline candidate.
set -euo pipefail

if [[ $# != 5 ]]; then
  echo 'Usage: download-eval-baseline.sh <workflow> <branch> <event> <artifact> <destination>' >&2
  exit 2
fi
workflow=$1 branch=$2 event=$3 artifact=$4 destination=$5
: "${GITHUB_REPOSITORY:?GitHub repository is required}"

mkdir -p "$destination"
if [[ -e "$destination/FINAL_RESULTS.json" ]]; then
  echo 'Baseline destination already contains results' >&2
  exit 1
fi
run_ids=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow "$workflow" \
  --branch "$branch" --event "$event" --status success --limit 20 \
  --json databaseId --jq '.[].databaseId')
for run_id in $run_ids; do
  if [[ ! "$run_id" =~ ^[0-9]+$ ]]; then
    echo 'Invalid baseline workflow run identifier' >&2
    exit 1
  fi
  candidate=$(gh api --method GET "repos/$GITHUB_REPOSITORY/actions/runs/$run_id/artifacts" \
    -f name="$artifact" --jq '.artifacts[] | select(.expired == false) | .name')
  [[ "$candidate" == "$artifact" ]] || continue
  gh run download "$run_id" --repo "$GITHUB_REPOSITORY" -n "$artifact" -D "$destination"
  if [[ ! -f "$destination/FINAL_RESULTS.json" ]]; then
    echo 'Downloaded baseline artifact is missing FINAL_RESULTS.json' >&2
    exit 1
  fi
  printf 'Found baseline candidate in workflow run %s.\n' "$run_id"
  exit 0
done
printf 'No unexpired baseline artifact among the last 20 successful %s runs on %s.\n' "$event" "$branch"
