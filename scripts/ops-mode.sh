#!/usr/bin/env bash
# One strict operations-state reader for all operational paths.
ops_context() {
  python3 - "${1:-ops/state.json}" "${2:-context}" <<'PY'
import json, os, re, stat, sys

MAX_STATE_BYTES = 64 * 1024

def reject_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f'duplicate key: {key}')
        result[key] = value
    return result

try:
    descriptor = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    metadata = os.fstat(descriptor)
    if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > MAX_STATE_BYTES:
        os.close(descriptor)
        raise ValueError('operations state must be a regular file no larger than 64 KiB')
    with os.fdopen(descriptor, 'rb') as handle:
        raw = handle.read(MAX_STATE_BYTES + 1)
    if len(raw) > MAX_STATE_BYTES:
        raise ValueError('operations state exceeds 64 KiB')
    value = json.loads(raw, object_pairs_hook=reject_duplicates,
                       parse_constant=lambda token: (_ for _ in ()).throw(ValueError(f'invalid number: {token}')))
    if not isinstance(value, dict) or value.get('mode') not in ('live', 'maintenance', 'evaluation'):
        raise ValueError('invalid operations state')
    trial = value.get('trial')
    if trial is not None and (not isinstance(trial, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}', trial)):
        raise ValueError('trial must match [A-Za-z0-9][A-Za-z0-9._-]{0,127} or be null')
    if value['mode'] == 'evaluation' and trial is None:
        raise ValueError('evaluation requires a trial')
    full = json.dumps(value, allow_nan=False)
    if sys.argv[2] == 'mode':
        print(value['mode'])
    elif sys.argv[2] == 'full':
        print(full)
    else:
        print(json.dumps({'mode': value['mode'], 'trial': trial}, separators=(',', ':')))
except (OSError, ValueError, RecursionError) as error:
    print(f'[Supervisor] Invalid operations state: {error}', file=sys.stderr)
    sys.exit(1)
PY
}
ops_mode() {
  ops_context "${1:-ops/state.json}" mode
}

# All operations writers use a regular, newline-delimited append target. Do
# not follow links, block on a FIFO, or concatenate onto an interrupted record.
# Lock the opened file so backup and mode/log writers serialize the tail check.
ops_append_ledger() {
  python3 - "$1" "$2" <<'PYCODE'
import fcntl, json, os, stat, sys
try:
    record = sys.argv[2]
    if '\n' in record or '\r' in record or not isinstance(json.loads(record), dict):
        raise ValueError('expected a single JSON object')
    data = (record + '\n').encode('utf-8')
    fd = os.open(sys.argv[1], os.O_RDWR | os.O_APPEND | os.O_CREAT |
                 os.O_NONBLOCK | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'r+b', buffering=0) as ledger:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('ledger must be a regular file')
        fcntl.flock(fd, fcntl.LOCK_EX)
        if os.fstat(fd).st_size:
            ledger.seek(-1, os.SEEK_END)
            if ledger.read(1) != b'\n':
                raise ValueError('ledger has an incomplete final record; reconcile before retrying')
        if ledger.write(data) != len(data):
            raise OSError('short ledger append; reconcile before retrying')
except (OSError, ValueError) as error:
    print(f'Cannot append intervention ledger: {error}', file=sys.stderr)
    sys.exit(1)
PYCODE
}
