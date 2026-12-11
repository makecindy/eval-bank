"""Isolated pure-Node quantitative grader: runs isolation/schema gates + deterministic churn & speedup benchmarks."""
import pathlib, secrets, shutil, tempfile, subprocess, json, sys

HERE = pathlib.Path(__file__).resolve().parent
Q = HERE.parent

RESULT_TAG = 'EVAL-RESULT '
STARTED_TAG = 'EVAL-SUBMISSION-STARTED '


def _to_text(value):
    if value is None:
        return ''
    if isinstance(value, bytes):
        return value.decode('utf-8', errors='replace')
    return str(value)


def zero_graded_result(reason):
    spec = json.loads((Q / 'question.json').read_text(encoding='utf-8'))
    items = {}
    metrics = {}
    for g in spec.get('groups', []):
        if g.get('mode') == 'metric':
            for k in g.get('gate', []) or []:
                items[k] = False
            m = g['metric']
            metrics[m['id']] = m['baseline']
        else:
            for k in g.get('items', []) or []:
                items[k] = False
    res = {'status': 'graded'}
    if items:
        res['items'] = items
    if metrics:
        res['metrics'] = metrics
    res['details'] = {'submissionCrash': _to_text(reason)[-2000:]}
    return res


def read_result(stdout, stderr, nonce, returncode, timed_out=False):
    """Only the evaluator knows the per-run nonce (read from stdin before any submission code
    loads), so a line printed by the submission cannot pass as the result. If the evaluator
    emitted the authenticated submission-started sentinel before crashing or timing out, the
    fault belongs to the submission and is graded as a 0-score failure instead of
    environment_invalid."""
    out = _to_text(stdout)
    err = _to_text(stderr)
    prefix = f'{RESULT_TAG}{nonce} '
    found = [line[len(prefix):] for line in out.splitlines() if line.startswith(prefix)]
    if len(found) == 1 and returncode == 0 and not timed_out:
        return json.loads(found[0])
    started_line = f'{STARTED_TAG}{nonce}'
    submission_started = any(line == started_line for line in out.splitlines())
    if submission_started:
        if timed_out:
            return zero_graded_result('submission timed out during evaluation')
        if len(found) == 1:
            return json.loads(found[0])
        detail = (err or out)[-2000:] or f'submission process exited with code {returncode}'
        return zero_graded_result(detail)
    if timed_out:
        return {'status': 'environment_invalid', 'reason': 'evaluator timed out before submission started'}
    if returncode != 0:
        return {'status': 'environment_invalid', 'reason': (err or out)[-2000:] or 'evaluator exited nonzero'}
    return {'status': 'environment_invalid', 'reason': f'expected exactly one authenticated evaluator result, got {len(found)}'}


def run_evaluator(cmd, nonce, timeout):
    try:
        p = subprocess.run(
            cmd,
            input=nonce + '\n', capture_output=True, text=True, timeout=timeout
        )
        return read_result(p.stdout, p.stderr, nonce, p.returncode, timed_out=False)
    except subprocess.TimeoutExpired as exc:
        return read_result(exc.stdout, exc.stderr, nonce, returncode=124, timed_out=True)


def grade(submission_root):
    submission_root = pathlib.Path(submission_root).resolve()
    src_dir = submission_root / 'src'
    if not src_dir.is_dir():
        return zero_graded_result('submission src/ directory missing')
    with tempfile.TemporaryDirectory(prefix='eval-mcp-churn-') as td:
        tmp = pathlib.Path(td)
        sub_dir = tmp / 'sub'
        base_dir = tmp / 'base'
        shutil.copytree(src_dir, sub_dir / 'src')
        shutil.copytree(Q / 'candidate' / 'lib', sub_dir / 'lib')
        shutil.copytree(Q / 'candidate' / 'src', base_dir / 'src')
        shutil.copytree(Q / 'candidate' / 'lib', base_dir / 'lib')
        nonce = secrets.token_hex(16)
        return run_evaluator(
            ['node', '--frozen-intrinsics', str(HERE / 'evaluator.mjs'), str(sub_dir), str(base_dir)],
            nonce, timeout=180
        )


if __name__ == '__main__':
    try:
        res = grade(sys.argv[1])
    except Exception as exc:
        res = {'status': 'environment_invalid', 'reason': str(exc)}
    pathlib.Path(sys.argv[2]).write_text(json.dumps(res, ensure_ascii=False, indent=2) + '\n')
