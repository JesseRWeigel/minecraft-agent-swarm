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
# A matching name is not sufficient evidence of a run log. In particular,
# rsync -a would archive a symlink instead of its bytes, leaving a dangling
# archive when /tmp is cleaned, or recursively copy a matching directory.
for path in "${sources[@]}"; do
  if [[ ! -f "$path" || -L "$path" ]]; then
    echo "Not a regular run log: $path" >&2
    exit 1
  fi
done
mkdir -p logs/bot-runs
# Preserve regular-file timestamps, without recursively copying directories,
# links, devices or special files. Compare contents, not just size and mtime:
# restarts or log rewrites can produce different bytes with identical metadata.
# This is not an atomic source snapshot.
rsync -tc -- "${sources[@]}" logs/bot-runs/
n=$(ls logs/bot-runs | wc -l); sz=$(du -sh logs/bot-runs | cut -f1)
echo "PRESERVED_RUN_LOGS=$n SIZE=$sz"
