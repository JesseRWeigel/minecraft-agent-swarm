#!/usr/bin/env bash
# Consistent server backup: pause autosave, flush, archive all three dimensions
# plus the server's identity files, resume autosave, verify, and log it.
# Output: backups/world-<UTC>.tar.zst (+ .sha256 and a manifest line in backups/MANIFEST.tsv).
# Safe to run while the server is up; the swarm may keep playing (the pause is seconds).
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1
source scripts/ops-mode.sh
# Capture mode and trial from one validated snapshot at backup start; a
# later transition must not relabel the intervention as belonging to another trial.
context=$(ops_context)
mode=$(jq -r '.mode' <<< "$context")
trial=$(jq -c '.trial' <<< "$context")
mkdir -p backups
# Two backups must never manage the same autosave pause independently.
# Lock the stable backup directory, not an archive that may not exist yet.
exec 9<backups
if ! flock -n -x 9; then
  echo "ERROR: backup already running (could not acquire backup lock)." >&2
  exit 1
fi
ts=$(date -u +%Y%m%dT%H%M%SZ)
out="backups/world-${ts}.tar.zst"
# A previous backup can have the same timestamp; do not pause the server
# or overwrite its archive or checksum when the destination is occupied.
if [[ -e "$out" || -L "$out" || -e "${out}.sha256" || -L "${out}.sha256" ]]; then
  echo "ERROR: backup destination already exists: $out" >&2
  exit 1
fi
label="${1:-scheduled}"
if [[ "$label" == *$'\t'* || "$label" == *$'\n'* || "$label" == *$'\r'* ]]; then
  echo "ERROR: Invalid backup label; tabs and line breaks are not supported." >&2
  exit 1
fi
# Preflight an existing manifest before pausing the server. Recheck the opened
# append target when publishing so a stale or interrupted write never joins
# the previous row. The enclosing backup-directory lock serializes writers.
manifest_record() {
  python3 - "$@" <<'PYMANIFEST'
import os, stat, sys
try:
    path = 'backups/MANIFEST.tsv'
    append = len(sys.argv) > 1
    try:
        fd = os.open(path, os.O_NONBLOCK | os.O_NOFOLLOW |
                     (os.O_RDWR | os.O_APPEND | os.O_CREAT if append else os.O_RDONLY), 0o600)
    except FileNotFoundError:
        if append:
            raise
        sys.exit(0)
    with os.fdopen(fd, 'r+b' if append else 'rb', buffering=0) as handle:
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError('manifest must be a regular file')
        if metadata.st_size:
            handle.seek(-1, os.SEEK_END)
            if handle.read(1) != b'\n':
                raise ValueError('manifest has an incomplete final record')
        if append:
            row = ('\t'.join(sys.argv[1:]) + '\n').encode('utf-8')
            if handle.write(row) != len(row):
                raise OSError('short manifest append')
except (OSError, ValueError) as error:
    print(f'Cannot write backup manifest: {error}; reconcile before retrying', file=sys.stderr)
    sys.exit(1)
PYMANIFEST
}
manifest_record
rcon() { node scripts/rcon.mjs "$@"; }
echo "[backup] $ts label=$label"
# The dataset archiver and operators discover backups by their final suffix.
# Keep incomplete bytes in a private subdirectory (which neither discovers)
# until tar, compression, autosave restoration and verification have succeeded.
stage=$(mktemp -d "backups/.world-backup-${ts}.XXXXXX")
staged_archive="$stage/archive"
staged_checksum="$stage/checksum"
restore_autosave=0
cleanup() {
  if (( restore_autosave )); then
    rcon "save-on" >/dev/null || echo "ERROR: Could not restore autosave; operator must run save-on." >&2
  fi
  rm -f -- "$staged_archive" "$staged_checksum" || echo "ERROR: Could not remove temporary backup files in $stage." >&2
  rmdir -- "$stage" || echo "ERROR: Could not remove temporary backup directory $stage." >&2
}
# Install cleanup before save-off: a later flush or archive failure must
# restore autosave and must not leave an apparently usable final backup.
trap cleanup EXIT
restore_autosave=1
rcon "save-off" "save-all flush" >/dev/null
sleep 2
tar -C server --exclude='ai-world/session.lock' --exclude='*/session.lock' -cf - \
  ai-world ai-world_nether ai-world_the_end server.properties usercache.json ops.json whitelist.json \
  | zstd -T0 -3 -q -o "$staged_archive"
rcon "save-on" >/dev/null
restore_autosave=0
# Standalone check: an AND-list would mask a failing verifier under set -e.
zstd -t -q "$staged_archive"
sha=$(sha256sum "$staged_archive" | cut -d' ' -f1)
echo "$sha  $(basename "$out")" > "$staged_checksum"
size=$(stat -c %s "$staged_archive")
# Same filesystem, atomic no-clobber publication. Even if another program
# creates the destination after the preflight check, never overwrite it.
ln -T -- "$staged_archive" "$out"
ln -T -- "$staged_checksum" "${out}.sha256"
git_head=$(git rev-parse --short HEAD 2>/dev/null || echo none)
if ! manifest_record "$ts" "$(basename "$out")" "$size" "$sha" "$git_head" "$label/$mode"; then
  echo "ERROR: Verified archive published at $out but manifest append failed; reconcile before retrying." >&2
  exit 1
fi
record=$(jq -nc --arg operator "${OPS_BY:-Claude (operator)}" --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg f "$(basename "$out")" --arg l "$label" --arg m "$mode" --argjson t "$trial" --arg s "$sha" \
  '{ts_utc:$ts,kind:"backup",reason:("world backup ("+$l+")"),changes:[("backups/"+$f)],sha256:$s,study_mode:$m,trial:$t,by:$operator,trial_validity:null}')
if ! ops_append_ledger ops/interventions.jsonl "$record"; then
  echo "ERROR: Verified archive published at $out but intervention ledger append failed; reconcile before retrying." >&2
  exit 1
fi
echo "[backup] ok $out ($((size/1024/1024)) MB, sha256 $sha)"
