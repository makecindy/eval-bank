"""Isolated pure-Node quantitative grader with --expose-gc: runs isolation/schema gates + churn/speedup benchmarks."""
import pathlib, secrets, shutil, tempfile, subprocess, json, sys

HERE = pathlib.Path(__file__).resolve().parent
Q = HERE.parent

RESULT_TAG = 'EVAL-RESULT '


def read_result(stdout, nonce):
    """Only the evaluator knows the per-run nonce (read from stdin before any submission code
    loads), so a line printed by the submission cannot pass as the result."""
    prefix = f'{RESULT_TAG}{nonce} '
    found = [line[len(prefix):] for line in stdout.splitlines() if line.startswith(prefix)]
    if len(found) != 1:
        return {'status': 'environment_invalid', 'reason': f'expected exactly one authenticated evaluator result, got {len(found)}'}
    return json.loads(found[0])


def grade(submission_root):
    submission_root = pathlib.Path(submission_root).resolve()
    with tempfile.TemporaryDirectory(prefix='eval-mcp-churn-') as td:
        tmp = pathlib.Path(td)
        sub_dir = tmp / 'sub'
        base_dir = tmp / 'base'
        shutil.copytree(submission_root / 'src', sub_dir / 'src')
        shutil.copytree(Q / 'candidate' / 'lib', sub_dir / 'lib')
        shutil.copytree(Q / 'candidate' / 'src', base_dir / 'src')
        shutil.copytree(Q / 'candidate' / 'lib', base_dir / 'lib')
        nonce = secrets.token_hex(16)
        p = subprocess.run(
            ['node', '--frozen-intrinsics', '--expose-gc', str(HERE / 'evaluator.mjs'), str(sub_dir), str(base_dir)],
            input=nonce + '\n', capture_output=True, text=True, timeout=180
        )
        if p.returncode != 0:
            return {'status': 'environment_invalid', 'reason': (p.stderr or p.stdout)[-2000:] or 'evaluator exited nonzero'}
        return read_result(p.stdout, nonce)

if __name__ == '__main__':
    try:
        res = grade(sys.argv[1])
    except Exception as exc:
        res = {'status': 'environment_invalid', 'reason': str(exc)}
    pathlib.Path(sys.argv[2]).write_text(json.dumps(res, ensure_ascii=False, indent=2) + '\n')
