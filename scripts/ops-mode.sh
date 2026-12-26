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
