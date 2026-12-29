#!/usr/bin/env bash
# Consistent server backup: pause autosave, flush, archive all three dimensions
# plus the server's identity files, resume autosave, verify, and log it.
# Output: backups/world-<UTC>.tar.zst (+ .sha256 and a manifest line in backups/MANIFEST.tsv).
# Safe to run while the server is up; the swarm may keep playing (the pause is seconds).
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1
source scripts/ops-mode.sh
# Record validated mode at backup start; do not fabricate live provenance.
mode=$(ops_mode)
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
printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$ts" "$(basename "$out")" "$size" "$sha" "$git_head" "$label/$mode" >> backups/MANIFEST.tsv
record=$(jq -nc --arg operator "${OPS_BY:-Claude (operator)}" --arg ts "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg f "$(basename "$out")" --arg l "$label" --arg m "$mode" --arg s "$sha" \
  '{ts_utc:$ts,kind:"backup",reason:("world backup ("+$l+")"),changes:[("backups/"+$f)],sha256:$s,study_mode:$m,by:$operator,trial_validity:null}')
if ! ops_append_ledger ops/interventions.jsonl "$record"; then
  echo "ERROR: Verified archive published at $out but intervention ledger append failed; reconcile before retrying." >&2
  exit 1
fi
echo "[backup] ok $out ($((size/1024/1024)) MB, sha256 $sha)"
