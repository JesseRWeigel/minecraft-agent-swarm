#!/usr/bin/env bash
# Swarm health check — one-shot snapshot for the hourly monitoring loop.
#
# Emits KEY=VALUE lines so a caller can diff successive runs cheaply.
# Exit 0 = healthy, 1 = degraded (see ALERTS), 2 = invalid study state.
#
# Watches the two regressions fixed 2026-07-25:
#   MS_SOCKETS  — Edge TTS socket leak (5f7f45a). Must stay at 0 or 1.
#                 It reached 4,880 and stalled the event loop for 2.5 days.
#   IDLE_PCT    — critic/planner action-list drift (cb5edfc). Sustained high
#                 idle means bots are falling back instead of deciding.

set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

ALERTS=()

# Study/operations mode (ops/state.json): live | maintenance | evaluation.
source scripts/ops-mode.sh
if ! OPS_MODE=$(ops_mode); then
  echo "OPS_MODE=invalid"
  echo "ALERTS=ops_state_invalid"
  exit 2
fi
echo "OPS_MODE=$OPS_MODE"

# ── Process ────────────────────────────────────────────────────────────────
# Match the two identifying strings INDEPENDENTLY, not adjacently. The old
# pattern required "tsx/dist/loader.mjs src/index.ts" side by side, so adding
# --max-old-space-size to the start script inserted a flag between them and the
# monitor reported SWARM=down while the swarm ran normally. Coupling detection
# to argument ORDER means any future flag breaks it the same way.
WORKER=$(ps -eo pid,args | grep "tsx/dist/loader.mjs" | grep "src/index.ts" | grep -v grep | awk '{print $1}' | head -1)

if [[ -z "$WORKER" ]]; then
  echo "SWARM=down"
  echo "ALERTS=swarm_process_missing"
  exit 1
fi

echo "SWARM=up"
echo "WORKER_PID=$WORKER"
echo "UPTIME=$(ps -o etime= -p "$WORKER" | tr -d ' ')"
echo "CPU_PCT=$(ps -o pcpu= -p "$WORKER" | tr -d ' ')"

RSS_MB=$(awk '/VmRSS/{print int($2/1024)}' "/proc/$WORKER/status" 2>/dev/null || echo 0)
echo "RSS_MB=$RSS_MB"
# Pre-fix the leak drove this to 3,286MB. Node settles well under 1.5GB.
(( RSS_MB > 2000 )) && ALERTS+=("rss_high_${RSS_MB}mb")

# Heap trend from the in-process watchdog. RSS alone missed an OOM crash: the
# hourly check read 875MB and the heap hit Node's ~4GB ceiling twelve minutes
# later. The last few samples show direction, which a single reading cannot.
# Stdout may be redirected to a named pipe or device, or its former
# path may now identify a directory.
# Never pass a non-regular target to grep: a named pipe with no writer blocks
# the whole hourly monitor. Use the same resolved path for both probes.
LOG=$(readlink "/proc/$WORKER/fd/1" 2>/dev/null)
if [[ -n "$LOG" && -e "$LOG" && ! -f "$LOG" ]]; then
  ALERTS+=("worker_log_not_regular")
fi
if [[ -n "$LOG" && -f "$LOG" && -r "$LOG" ]]; then
  HEAP_TREND=$(grep -oE "\[Heap\] used=[0-9]+MB" "$LOG" 2>/dev/null | tail -3 | grep -oE "[0-9]+" | tr '\n' ' ')
  [[ -n "$HEAP_TREND" ]] && echo "HEAP_TREND_MB=${HEAP_TREND% }"
  HEAP_LAST=$(grep -oE "\[Heap\] used=[0-9]+MB" "$LOG" 2>/dev/null | tail -1 | grep -oE "[0-9]+")
  # 3GB of a ~4GB ceiling leaves roughly one sampling interval to react.
  [[ -n "$HEAP_LAST" ]] && (( HEAP_LAST > 3000 )) && ALERTS+=("heap_near_limit_${HEAP_LAST}mb")
fi

# A short uptime means the swarm restarted since the last check. The OOM crash
# was only noticed because a background task reported exit 134; the health check
# itself would have called a freshly respawned swarm healthy.
# The numeric uptime controls every startup-grace and rate check below.
# Empty output is treated as zero by bash arithmetic; a vanished process
# could otherwise look like a newly started, healthy swarm with no bots.
if ! UPTIME_RAW=$(ps -o etimes= -p "$WORKER" | tr -d ' ') ||
   [[ ! "$UPTIME_RAW" =~ ^(0|[1-9][0-9]{0,11})$ ]]; then
  echo "UPTIME_SECONDS=unavailable"
  echo "ALERTS=worker_uptime_unavailable"
  exit 1
fi
(( UPTIME_RAW < 900 )) && echo "RECENTLY_RESTARTED=yes (${UPTIME_RAW}s)"

# ── Minecraft server ───────────────────────────────────────────────────────
if pgrep -f "paper.jar" >/dev/null; then
  echo "SERVER=up"
else
  echo "SERVER=down"
  ALERTS+=("minecraft_server_down")
fi

# ── Sockets (leak regression guard) ────────────────────────────────────────
SOCKETS=$(ls -l "/proc/$WORKER/fd" 2>/dev/null | grep -c socket)
echo "SOCKETS=$SOCKETS"
(( SOCKETS > 200 )) && ALERTS+=("socket_count_high_${SOCKETS}")

# Capture a single socket snapshot so both counts refer to the same instant.
# A failed probe is not zero connections (especially during startup grace).
if SOCKET_SNAPSHOT=$(ss -tanp 2>/dev/null); then
  # Match the complete PID token, not a prefix such as pid=1 in pid=10.
  # Inspect peer endpoints, not port-like strings in process metadata.
  MS_SOCKETS=$(awk -v pid="$WORKER" '$0 ~ ("pid=" pid "([,)]|$)") && $5 ~ /150\.171\./ {n++} END {print n+0}' <<< "$SOCKET_SNAPSHOT")
  MC_SOCKETS=$(awk -v pid="$WORKER" '$0 ~ ("pid=" pid "([,)]|$)") && $1 == "ESTAB" && $5 ~ /:25565$/ {n++} END {print n+0}' <<< "$SOCKET_SNAPSHOT")

  echo "MS_SOCKETS=$MS_SOCKETS"
  echo "BOTS_CONNECTED=$MC_SOCKETS"

  # One shared TTS connection is correct. Anything more means close() regressed.
  (( MS_SOCKETS > 2 )) && ALERTS+=("tts_socket_leak_${MS_SOCKETS}")
  # Grace period. Bots launch 10s apart, so any check landing in the first
  # ~2 minutes sees a partial roster and cries wolf.
  if (( UPTIME_RAW > 120 )); then
    (( MC_SOCKETS < 5 )) && ALERTS+=("bots_disconnected_${MC_SOCKETS}_of_5")
  elif (( MC_SOCKETS < 5 )); then
    echo "BOTS_STILL_CONNECTING=${MC_SOCKETS}_of_5"
  fi
else
  echo "MS_SOCKETS=unavailable"
  echo "BOTS_CONNECTED=unavailable"
  ALERTS+=("socket_probe_unavailable")
fi

# ── Log-derived activity ───────────────────────────────────────────────────
# The worker's stdout is redirected to a task output file; read it off fd 1
# rather than guessing the path.
if [[ -n "$LOG" && -f "$LOG" && -r "$LOG" ]]; then
  # grep -c prints 0 AND exits 1 on no matches, so `|| echo 0` would emit two
  # lines and break the arithmetic below. Default the empty case instead.
  count() {
    local n
    n=$(grep -c "$1" "$LOG" 2>/dev/null | head -1)
    echo "${n:-0}"
  }

  CYCLES=$(count 'Brain\] Result:')
  IDLE=$(count 'Just vibing')
  TIMEOUTS=$(count 'UND_ERR_CONNECT_TIMEOUT')
  TTS_ERR=$(count '\[TTS\] Error')

  echo "CYCLES=$CYCLES"
  echo "IDLE=$IDLE"
  echo "TIMEOUTS=$TIMEOUTS"
  echo "TTS_ERRORS=$TTS_ERR"
  echo "LOG_MB=$(( $(stat -c%s "$LOG") / 1048576 ))"

  if (( CYCLES > 20 )); then
    IDLE_PCT=$(( IDLE * 100 / CYCLES ))
    echo "IDLE_PCT=$IDLE_PCT"
    # Healthy measured at 7%. Sustained 50%+ means the brain is falling back.
    (( IDLE_PCT > 50 )) && ALERTS+=("idle_rate_${IDLE_PCT}pct")
  fi

  # Rates, not totals — found by auditing every threshold after deaths_high
  # misfired at 62 deaths across a 17h session. Both of these count matches in a
  # log that only grows, so on a long enough run they false-positive too. They
  # read 0 today; they were just waiting for the uptime.
  #
  # Reference points: the LLM timeout disaster ran ~1,400/hr, and the TTS socket
  # leak produced constant errors. Healthy is zero for both.
  if (( UPTIME_RAW > 3600 )); then
    TIMEOUTS_PER_HR=$(( TIMEOUTS * 3600 / UPTIME_RAW ))
    TTS_ERR_PER_HR=$(( TTS_ERR * 3600 / UPTIME_RAW ))
    (( TIMEOUTS_PER_HR > 20 )) && ALERTS+=("llm_timeouts_${TIMEOUTS_PER_HR}_per_hr")
    (( TTS_ERR_PER_HR > 30 )) && ALERTS+=("tts_errors_${TTS_ERR_PER_HR}_per_hr")
  else
    # Under an hour, a raw count is still the honest measure.
    (( TIMEOUTS > 10 )) && ALERTS+=("llm_timeouts_${TIMEOUTS}")
    (( TTS_ERR > 50 )) && ALERTS+=("tts_errors_${TTS_ERR}")
  fi

  # Top actions, for the digest.
  echo -n "TOP_ACTIONS="
  grep -oE '"action":"[a-z_]+"' "$LOG" 2>/dev/null \
    | sed 's/.*:"//;s/"//' | sort | uniq -c | sort -rn | head -5 \
    | awk '{printf "%s:%s ", $2, $1}'
  echo ""
else
  echo "CYCLES=unavailable"
fi

# ── Session stats ──────────────────────────────────────────────────────────
SESSION=$(ls -td -- logs/sessions/*.json 2>/dev/null | head -1)
if [[ -n "$SESSION" ]]; then
  echo "SESSION=$(basename "$SESSION" .json)"
  # Sum deaths and deposits across bots without needing jq.
  if ! STATS=$(python3 - "$SESSION" <<'PY' 2>/dev/null
import json, os, re, stat, sys

MAX_SESSION_BYTES = 16 * 1024 * 1024

def reject_duplicates(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate session key")
        value[key] = item
    return value

def reject_constant(token):
    raise ValueError("nonfinite session value")

# Never follow a misleading scoreboard link or wait on a named pipe.
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
with os.fdopen(fd, "rb") as handle:
    metadata = os.fstat(handle.fileno())
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > MAX_SESSION_BYTES:
        raise ValueError("invalid session snapshot file")
    raw = handle.read(MAX_SESSION_BYTES + 1)
if len(raw) > MAX_SESSION_BYTES:
    raise ValueError("session snapshot too large")
d = json.loads(raw, object_pairs_hook=reject_duplicates, parse_constant=reject_constant)
# A failed or partial session read must not masquerade as zero activity.
if not isinstance(d, dict) or not isinstance(d.get("perBot"), dict):
    raise ValueError("invalid session stats")
bots = d["perBot"]
if not isinstance(d.get("milestones", []), list):
    raise ValueError("invalid milestones")
for name, bot in bots.items():
    if name != name.strip() or not re.fullmatch(r"[A-Za-z0-9_. -]{1,128}", name):
        raise ValueError("invalid bot name")
    if not isinstance(bot, dict):
        raise ValueError("invalid bot stats")
    for key in ("actions", "successes", "deaths", "deposits", "itemsDeposited"):
        value = bot.get(key, 0)
        if type(value) is not int or not 0 <= value <= 10**12:
            raise ValueError("invalid bot counter")
tot = lambda k: sum(b.get(k, 0) for b in bots.values())
if any(tot(k) > 10**12 for k in ("actions", "successes", "deaths", "deposits", "itemsDeposited")):
    raise ValueError("session counter total exceeds supported range")
acts, succ = tot("actions"), tot("successes")
print(f"DEATHS={tot('deaths')}")
print(f"DEPOSITS={tot('deposits')}")
print(f"ITEMS_DEPOSITED={tot('itemsDeposited')}")
print(f"ACTION_SUCCESS_PCT={round(succ * 100 / acts) if acts else 0}")
print(f"SESSION_ACTIONS={acts}")
worst = max(bots.items(), key=lambda kv: kv[1].get("deaths", 0), default=None)
if worst and worst[1].get("deaths", 0):
    print(f"MOST_DEATHS={worst[0]}:{worst[1]['deaths']}")
# EVERY bot, so the per-hour check below can rate them all. Picking the
# session leader here is what hid Flora dying three times in an hour.
by_bot = ",".join(f"{n}:{b.get('deaths', 0)}" for n, b in sorted(bots.items()))
if by_bot:
    print(f"DEATHS_BY_BOT={by_bot}")
print(f"MILESTONES={len(d.get('milestones', []))}")
PY
); then
    # Keep the preceding good sample intact so the next successful check
    # compares against real counters, not invented zeros.
    echo "SESSION_STATS=unavailable"
    ALERTS+=("session_stats_invalid")
    echo "ALERTS=$(IFS=,; echo "${ALERTS[*]}")"
    exit 1
  fi
  echo "$STATS"

  # A swarm that only withdraws drains its own stash. deposit_stash bounced 66
  # times in a 5h session with zero successful deposits because auto-expansion
  # required carried planks while bots carry logs (fixed 1cdbb15). Alert if the
  # session has done real work and still banked nothing.
  DEPOSITS=$(sed -n 's/^DEPOSITS=//p' <<<"$STATS")
  SESSION_ACTIONS=$(sed -n 's/^SESSION_ACTIONS=//p' <<<"$STATS")
  ITEMS_NOW=$(sed -n 's/^ITEMS_DEPOSITED=//p' <<<"$STATS")
  ITEMS_NOW=${ITEMS_NOW:-0}
  if [[ -n "${DEPOSITS:-}" && -n "${SESSION_ACTIONS:-}" ]]; then
    (( SESSION_ACTIONS > 2000 && DEPOSITS == 0 )) && ALERTS+=("no_deposits_in_${SESSION_ACTIONS}_actions")
  fi

  # RATE, not total — the same lesson as the deposits alert, learned twice.
  #
  # This was "more than 60 deaths", which fired at 62 deaths across a 16h55m
  # session. That is 3.7/hr, among the healthiest rates of the whole run, on a
  # swarm with zero new drownings or falls that hour. An absolute threshold on a
  # monotonically increasing counter is a guaranteed future false positive: it
  # is only a question of how long the process runs.
  #
  # I converted the deposits alert to deltas earlier and did not audit the rest
  # for the same flaw, so this one waited 17 hours to misfire.
  #
  # Observed range this run: 2-6/hr healthy, ~14/hr at the worst spike.
  DEATHS=$(sed -n 's/^DEATHS=//p' <<<"$STATS")
  if [[ -n "${DEATHS:-}" && -n "${UPTIME_RAW:-}" ]] && (( UPTIME_RAW > 3600 )); then
    DEATHS_PER_HR=$(( DEATHS * 3600 / UPTIME_RAW ))
    echo "DEATHS_PER_HR=$DEATHS_PER_HR"
    (( DEATHS_PER_HR > 12 )) && ALERTS+=("death_rate_${DEATHS_PER_HR}_per_hr")
  fi

  # ONE BOT dying is invisible to the swarm-wide rate. Forge died 29 times in a
  # single session -- a respawn loop that took two deploys to fix -- while
  # MOST_DEATHS=Forge:29 sat in this very output and ALERTS said none, because 43
  # deaths across 3h46m averages out to a survivable-looking number.
  #
  # Rate, not total, for the same reason the swarm-wide check uses one: a long
  # healthy session accumulates deaths honestly. Healthy is ~1/hr per bot (2-6/hr
  # across five).
  #
  # That rate was a SESSION average over the SESSION-worst bot, and both halves
  # of that hid a loop. In a 6h25m session Flora died 6 times, three inside the
  # last hour, and Mason 5, three in the same hour; this line printed "Atlas:1"
  # and ALERTS said none. Deaths in the newest hour were divided by every quiet
  # hour before them, and only the session leader was ever rated at all.
  #
  # The same lesson as the swarm-wide check, one level down: an average over a
  # long window cannot see a spike inside it. WORST_BOT_DEATHS_PER_HR now comes
  # from the window BETWEEN checks, for every bot, and moved below to where the
  # elapsed time is known. Logic and thresholds live in src/monitor/death-rate.ts
  # under test, because a copy in bash would be the untested copy.
  DEATHS_BY_BOT=$(sed -n 's/^DEATHS_BY_BOT=//p' <<<"$STATS")

  # RATE, not total. Cumulative counters cannot see a stall: deposits sat at 9
  # for a full hour while the stash filled and expansion silently broke, and the
  # zero-deposits alert stayed quiet because 9 is not 0. Compare against the
  # previous run so a swarm that STOPS banking is caught even after a good start.
  STATE_FILE="${TMPDIR:-/tmp}/swarm-health-prev.txt"
  PREV_SESSION=""; PREV_DEPOSITS=""; PREV_DEATHS=""; PREV_ACTIONS=""; PREV_ITEMS="0"; PREV_TS=""
  PREV_DEATHS_BY_BOT=""
  # The cache lives in a temporary directory and is data, not shell code.
  # Preserve the existing format for valid prior samples; reject malformed
  # samples atomically before any arithmetic or delta comparison.
  if [[ -e "$STATE_FILE" || -L "$STATE_FILE" ]]; then
    if PREV_SAMPLE=$(python3 - "$STATE_FILE" <<'PY_SAMPLE'
import os, re, stat, sys

keys = ("PREV_SESSION", "PREV_DEPOSITS", "PREV_DEATHS", "PREV_ACTIONS",
        "PREV_ITEMS", "PREV_DEATHS_BY_BOT", "PREV_TS")
number = r"(?:0|[1-9][0-9]{0,12})"
def counter(value):
    return re.fullmatch(number, value) and int(value) <= 10**12

try:
    fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError()
        raw = handle.read(4097)
    if len(raw) > 4096:
        raise ValueError()
    lines = raw.decode("ascii").splitlines()
    if len(lines) != len(keys):
        raise ValueError()
    values = []
    for key, line in zip(keys, lines):
        match = re.fullmatch(key + r'="([^"]*)"', line)
        if not match:
            raise ValueError()
        values.append(match[1])
    session, deposits, deaths, actions, items, per_bot, timestamp = values
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,160}", session):
        raise ValueError()
    if not all(counter(v) for v in (deposits, deaths, actions, items, timestamp)):
        raise ValueError()
    seen = set()
    for entry in per_bot.split(",") if per_bot else []:
        match = re.fullmatch(r"([A-Za-z0-9_. -]{1,128}):(" + number + ")", entry)
        if not match or match[1] != match[1].strip() or match[1] in seen or not counter(match[2]):
            raise ValueError()
        seen.add(match[1])
    print("\n".join(values))
except (OSError, ValueError):
    sys.exit(1)
PY_SAMPLE
); then
      mapfile -t previous <<< "$PREV_SAMPLE"
      PREV_SESSION=${previous[0]}
      PREV_DEPOSITS=${previous[1]}
      PREV_DEATHS=${previous[2]}
      PREV_ACTIONS=${previous[3]}
      PREV_ITEMS=${previous[4]}
      PREV_DEATHS_BY_BOT=${previous[5]}
      PREV_TS=${previous[6]}
    else
      ALERTS+=("session_sample_invalid")
    fi
  fi

  SESSION_ID=$(basename "$SESSION" .json)
  if [[ ! "$SESSION_ID" =~ ^[A-Za-z0-9._-]{1,160}$ ]]; then
    ALERTS+=("session_stats_invalid")
    echo "ALERTS=$(IFS=,; echo "${ALERTS[*]}")"
    exit 1
  fi
  if [[ "$PREV_SESSION" == "$SESSION_ID" && -n "$PREV_DEPOSITS" && -n "$PREV_ACTIONS" ]]; then
    # These counters belong to one scoreboard session and only increase.
    # A stale/restored snapshot is not evidence of calmer activity; keep the
    # last good baseline instead of publishing negative deltas and counting
    # the same actions/deaths twice when the newer snapshot reappears.
    REGRESSED=0
    if (( SESSION_ACTIONS < PREV_ACTIONS || DEPOSITS < PREV_DEPOSITS ||
          DEATHS < PREV_DEATHS || ITEMS_NOW < PREV_ITEMS )); then
      REGRESSED=1
    fi
    # Increasing totals can still conceal a missing bot or its counter
    # resetting. Both lists have validated names and non-negative counters.
    declare -A current_bot_deaths=()
    IFS=',' read -r -a current_entries <<< "${DEATHS_BY_BOT:-}"
    for entry in "${current_entries[@]}"; do
      current_bot_deaths["${entry%:*}"]="${entry##*:}"
    done
    IFS=',' read -r -a previous_entries <<< "$PREV_DEATHS_BY_BOT"
    for entry in "${previous_entries[@]}"; do
      bot_name=${entry%:*}
      if [[ -z "${current_bot_deaths[$bot_name]+present}" ]] ||
         (( current_bot_deaths[$bot_name] < ${entry##*:} )); then
        REGRESSED=1
        break
      fi
    done
    if (( REGRESSED )); then
      echo "SESSION_DELTA=unavailable"
      ALERTS+=("session_counters_regressed")
      echo "ALERTS=$(IFS=,; echo "${ALERTS[*]}")"
      exit 1
    fi
    ACTION_DELTA=$(( SESSION_ACTIONS - PREV_ACTIONS ))
    DEPOSIT_DELTA=$(( DEPOSITS - PREV_DEPOSITS ))
    DEATH_DELTA=$(( DEATHS - PREV_DEATHS ))
    echo "DELTA_ACTIONS=$ACTION_DELTA DELTA_DEPOSITS=$DEPOSIT_DELTA DELTA_DEATHS=$DEATH_DELTA"

    # How long since the last check. The delta thresholds below were written
    # assuming this script runs hourly, and compared raw counts. When the checks
    # were queued and 5h24m elapsed instead of 1h, a healthy 5.7 deaths/hr
    # accumulated 31 deaths and tripped a threshold meaning "10 in an hour".
    #
    # This is the same bug a7fc8d5 fixed for the cumulative fields ("make every
    # accumulating threshold a rate, not a total"). That fix was applied to the
    # session totals and never to the deltas, which have the identical flaw: a
    # count is only meaningful next to the time it took to accumulate.
    #
    # Thresholds below are unchanged in intent, just expressed per hour, so
    # behaviour at the designed hourly cadence is identical. They are now also
    # correct at any other cadence, which matters because the checks queue up
    # whenever the session is busy.
    NOW_TS=$(date +%s)
    ELAPSED_S=$(( NOW_TS - ${PREV_TS:-0} ))
    # A gap shorter than 10 minutes carries too little signal to rate-scale
    # without wild swings (2 deaths in 90s reads as 80/hr), and a missing or
    # corrupt PREV_TS must not silently disable every delta alert.
    if [[ -n "${PREV_TS:-}" ]] && (( ELAPSED_S >= 600 )); then
      DELTA_RATES_VALID=1
      echo "SINCE_LAST_MIN=$(( ELAPSED_S / 60 ))"
    else
      DELTA_RATES_VALID=0
    fi

    # Real work happened but nothing was banked: the economy is stalled.
    (( ACTION_DELTA > 400 && DEPOSIT_DELTA == 0 )) && ALERTS+=("deposits_stalled_0_in_${ACTION_DELTA}_actions")
    # Deaths outpacing deposits badly means the swarm is losing ground.
    #
    # This was an AND of both conditions and stayed silent through 13 deaths in
    # one hour, the worst rate of the run, because 13 was not greater than
    # 6 deposits x 3. Requiring a spike to be BOTH large and lopsided means a
    # large-but-not-lopsided spike reports healthy. Either signal alone is worth
    # a look, so they are now independent.
    if (( DELTA_RATES_VALID )); then
      # Tenths, because bash integer division truncates and always rounds DOWN.
      # At a 6h gap that turned 10.3 deaths/hr into 10 and silently withheld an
      # alert that should have fired. Compare on tenths, display whole numbers.
      DEATH_RATE_T=$(( DEATH_DELTA * 36000 / ELAPSED_S ))
      DEATH_RATE=$(( DEATH_RATE_T / 10 ))
      echo "DEATHS_PER_HR_SINCE_LAST=$DEATH_RATE"
      (( DEATH_RATE_T > 100 )) && ALERTS+=("death_spike_${DEATH_RATE}_per_hr_since_last")

      # ONE bot dying is invisible to the swarm-wide rate above: 8 deaths in an
      # hour reads as 8/hr against a 10/hr bar whether that is every bot once or
      # one bot eight times. Rate each bot over this same window.
      if [[ -n "${DEATHS_BY_BOT:-}" && -n "${PREV_DEATHS_BY_BOT:-}" ]]; then
        if ! PER_BOT=$(node --import tsx src/monitor/death-rate-cli.ts \
          "$PREV_DEATHS_BY_BOT" "$DEATHS_BY_BOT" "$ELAPSED_S" 2>/dev/null); then
          # Missing dependencies or a failed probe are not a healthy window.
          # Keep the previous sample so the next successful run can assess it.
          echo "WORST_BOT_DEATHS_PER_HR=unavailable"
          ALERTS+=("bot_death_rate_probe_unavailable")
          echo "ALERTS=$(IFS=,; echo "${ALERTS[*]}")"
          exit 1
        fi
        sed -n 's/^WORST_BOT_DEATHS_PER_HR=/WORST_BOT_DEATHS_PER_HR=/p' <<<"$PER_BOT"
        BOT_ALERT=$(sed -n 's/^ALERT=//p' <<<"$PER_BOT")
        [[ -n "$BOT_ALERT" ]] && ALERTS+=("$BOT_ALERT")
      fi
    fi
    # Compare deaths against ITEMS banked, not deposit EVENTS.
    #
    # This fired deaths_outpacing_deposits_9v2 on an hour that banked 407 items.
    # Deposit count varies with inventory-fill timing: two trips carrying 200
    # items each is productive, and the old rule read it as failing. Events were
    # a proxy; items are the outcome.
    ITEM_DELTA=$(( ITEMS_NOW - PREV_ITEMS ))
    echo "DELTA_ITEMS=$ITEM_DELTA"
    if (( DELTA_RATES_VALID )); then
      ITEM_RATE=$(( ITEM_DELTA * 3600 / ELAPSED_S ))
      echo "ITEMS_PER_HR_SINCE_LAST=$ITEM_RATE"
      (( DEATH_RATE_T > 40 && ITEM_RATE < 50 )) &&
        ALERTS+=("dying_without_banking_${DEATH_RATE}deaths_${ITEM_RATE}items_per_hr")
    fi
  fi

  # Save a complete sample beside the previous one before replacing it.
  # A failed write must not truncate the comparison baseline or report healthy.
  if SAMPLE_TMP=$(mktemp "${STATE_FILE}.XXXXXX"); then
    if cat > "$SAMPLE_TMP" <<STATE
PREV_SESSION="$SESSION_ID"
PREV_DEPOSITS="$DEPOSITS"
PREV_DEATHS="$DEATHS"
PREV_ACTIONS="$SESSION_ACTIONS"
PREV_ITEMS="$ITEMS_NOW"
PREV_DEATHS_BY_BOT="${DEATHS_BY_BOT:-}"
PREV_TS="$(date +%s)"
STATE
    then
      if ! mv -fT -- "$SAMPLE_TMP" "$STATE_FILE"; then
        ALERTS+=("session_sample_write_failed")
        rm -f -- "$SAMPLE_TMP"
      fi
    else
      ALERTS+=("session_sample_write_failed")
      rm -f -- "$SAMPLE_TMP"
    fi
  else
    ALERTS+=("session_sample_write_failed")
  fi
fi

# ── Verdict ────────────────────────────────────────────────────────────────
if (( ${#ALERTS[@]} )); then
  echo "ALERTS=$(IFS=,; echo "${ALERTS[*]}")"
  exit 1
fi

echo "ALERTS=none"
exit 0
