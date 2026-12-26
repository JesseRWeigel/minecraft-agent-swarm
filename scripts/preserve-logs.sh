#!/usr/bin/env bash
# Copy the volatile /tmp/bot-run-*.log supervisor logs into the repo's ignored
# logs/bot-runs/ so they survive reboots and /tmp cleanup. Never deletes anything.
set -euo pipefail
cd "$(dirname "$0")/.."
source_dir=${RUN_LOG_DIR:-/tmp}
if [[ ! -d "$source_dir" || ! -r "$source_dir" || ! -x "$source_dir" ]]; then
  echo "Cannot read run log directory: $source_dir" >&2
  exit 1
fi
shopt -s nullglob
sources=("$source_dir"/bot-run-*.log)
if (( ${#sources[@]} == 0 )); then
  echo "NO_RUN_LOGS"
  exit 0
fi
mkdir -p logs/bot-runs
rsync -a --no-perms --no-owner --no-group "${sources[@]}" logs/bot-runs/
n=$(ls logs/bot-runs | wc -l); sz=$(du -sh logs/bot-runs | cut -f1)
echo "PRESERVED_RUN_LOGS=$n SIZE=$sz"
