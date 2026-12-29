#!/usr/bin/env bash
# Study/operations state for the swarm. Modes:
#   live         ordinary campaign; operator fixes allowed and logged (observational data)
#   maintenance  planned window (e.g. GPU research): NO automatic restarts, no deploys,
#                no model use; the supervisor refuses to restart; report as maintenance
#   evaluation   controlled trial: code, prompts and policies FROZEN; only safety or
#                infrastructure interventions, each logged with its effect on validity
# Every transition is appended to ops/interventions.jsonl.
set -euo pipefail
cd "$(dirname "$0")/.." || exit 1
STATE=ops/state.json
LEDGER=ops/interventions.jsonl
OPERATOR=${OPS_BY:-Claude (operator)}
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
source scripts/ops-mode.sh
# Stage and validate both generated records before publishing a transition.
# A failed ledger append must not change the active mode (especially an exit
# from evaluation or maintenance, which would otherwise re-enable restarts).
# This is not a cross-file transaction: if the final rename fails after
# appending, report that the operator must reconcile the ledger and state.
write_transition() (
  local proposed=$1 record=$2 temporary
  ops_mode "$STATE" >/dev/null
  temporary=$(mktemp ops/.state.XXXXXX)
  trap 'rm -f -- "$temporary"' EXIT
  printf '%s\n' "$proposed" > "$temporary"
  ops_mode "$temporary" >/dev/null
  chmod 600 "$temporary"
  if ! ops_append_ledger "$LEDGER" "$record"; then
    echo "Cannot append transition ledger; previous mode retained." >&2
    exit 1
  fi
  if ! mv -fT -- "$temporary" "$STATE"; then
    echo "Transition ledger appended but state publication failed; reconcile before retrying." >&2
    exit 1
  fi
)

# Prevent an accidental mode command from erasing an active trial, or
# fabricating an evaluation-end ledger record where no trial is active.
require_transition() {
  local action=$1 mode
  mode=$(ops_mode "$STATE") || return 1
  case "$action/$mode" in
    enter-maintenance/evaluation|enter-evaluation/evaluation)
      echo "Cannot $action in evaluation; explicitly exit-evaluation first." >&2
      return 1;;
    exit-maintenance/maintenance|exit-evaluation/evaluation) ;;
    exit-maintenance/*|exit-evaluation/*)
      echo "Cannot $action in $mode mode; no matching active mode." >&2
      return 1;;
  esac
}

# Serialize transitions and context-dependent ledger writes across this CLI.
# Lock the stable directory rather than state.json, whose inode is replaced
# on each atomic write. The lock is released automatically on process exit.
case "${1:-status}" in
  enter-maintenance|exit-maintenance|enter-evaluation|exit-evaluation|log)
    exec 9<ops
    flock -x 9;;
esac

case "${1:-status}" in
  status)
    snapshot=$(ops_context "$STATE" full)
    current_mode=$(jq -r '.mode' <<< "$snapshot")
    printf '%s\n\nOPS_MODE=%s\n' "$snapshot" "$current_mode";;
  enter-maintenance)
    require_transition enter-maintenance
    reason="${2:-planned maintenance}"
    proposed=$(jq -n --arg m maintenance --arg s "$(now)" --arg r "$reason" --arg b "${OPS_BY:-Claude (operator)}" \
      '{mode:$m,since:$s,reason:$r,by:$b,trial:null}')
    record=$(jq -nc --arg operator "$OPERATOR" --arg ts "$(now)" --arg r "$reason" '{ts_utc:$ts,kind:"state",reason:("enter maintenance: "+$r),changes:["ops/state.json"],study_mode:"maintenance",by:$operator,trial_validity:null}')
    write_transition "$proposed" "$record"
    echo "maintenance entered: $reason";;
  exit-maintenance)
    require_transition exit-maintenance
    proposed=$(jq -n --arg m live --arg s "$(now)" --arg b "${OPS_BY:-Claude (operator)}" '{mode:$m,since:$s,reason:"live campaign (observational)",by:$b,trial:null}')
    record=$(jq -nc --arg operator "$OPERATOR" --arg ts "$(now)" '{ts_utc:$ts,kind:"state",reason:"exit maintenance, back to live",changes:["ops/state.json"],study_mode:"live",by:$operator,trial_validity:null}')
    write_transition "$proposed" "$record"
    echo "back to live";;
  enter-evaluation)
    require_transition enter-evaluation
    trial="${2:?trial id required}"; note="${3:-controlled evaluation}"
    proposed=$(jq -n --arg m evaluation --arg s "$(now)" --arg r "$note" --arg t "$trial" --arg b "${OPS_BY:-Claude (operator)}" '{mode:$m,since:$s,reason:$r,by:$b,trial:$t}')
    record=$(jq -nc --arg operator "$OPERATOR" --arg ts "$(now)" --arg t "$trial" --arg r "$note" '{ts_utc:$ts,kind:"state",reason:("enter evaluation "+$t+": "+$r),changes:["ops/state.json"],study_mode:"evaluation",trial:$t,by:$operator,trial_validity:"trial start"}')
    write_transition "$proposed" "$record"
    echo "evaluation $trial entered: code, prompts and policies are frozen";;
  exit-evaluation)
    require_transition exit-evaluation
    snapshot=$(ops_context "$STATE")
    trial=$(jq -r '.trial' <<< "$snapshot")
    proposed=$(jq -n --arg m live --arg s "$(now)" --arg b "${OPS_BY:-Claude (operator)}" '{mode:$m,since:$s,reason:"live campaign (observational)",by:$b,trial:null}')
    record=$(jq -nc --arg operator "$OPERATOR" --arg ts "$(now)" --arg t "$trial" '{ts_utc:$ts,kind:"state",reason:("exit evaluation "+$t),changes:["ops/state.json"],study_mode:"live",trial:$t,by:$operator,trial_validity:"trial end"}')
    write_transition "$proposed" "$record"
    echo "evaluation $trial ended, back to live";;
  log)
    snapshot=$(ops_context "$STATE")
    current_mode=$(jq -r '.mode' <<< "$snapshot")
    trial=$(jq -r '.trial // empty' <<< "$snapshot")
    # ops-state.sh log <kind> <reason> [changes] [commit] [run] [restart_utc] [validity-note]
    record=$(jq -nc --arg operator "$OPERATOR" --arg ts "$(now)" --arg k "${2:?kind}" --arg r "${3:?reason}" --arg c "${4:-}" --arg commit "${5:-}" --arg run "${6:-}" --arg rst "${7:-}" --arg v "${8:-}" --arg m "$current_mode" --arg t "$trial" \
      '{ts_utc:$ts,kind:$k,reason:$r,changes:($c|split(",")|map(select(length>0))),commit:$commit,run:($run|tonumber? // null),restart_utc:$rst,restart_source:"supervisor log",deploy_point:"hourly cycle restart",by:$operator,study_mode:$m,trial:(if $t=="" then null else $t end),trial_validity:(if $v=="" then null else $v end)}')
    ops_append_ledger "$LEDGER" "$record"
    echo "logged";;
  *) echo "usage: $0 status|enter-maintenance <reason>|exit-maintenance|enter-evaluation <trial> [note]|exit-evaluation|log <kind> <reason> [changes] [commit] [run] [restart_utc] [validity]"; exit 2;;
esac
