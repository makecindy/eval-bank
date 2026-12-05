"""Isolated pure-Node quantitative grader for opt-cshare-compression."""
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
    src_dir = submission_root / 'src'
    if not src_dir.is_dir():
        return {'status': 'environment_invalid', 'reason': 'submission src/ directory missing'}

    with tempfile.TemporaryDirectory(prefix='eval-cshare-opt-') as td:
        tmp = pathlib.Path(td)
        sub_src = tmp / 'sub_src'
        shutil.copytree(src_dir, sub_src)
        loader = Q / 'candidate' / 'lib' / 'corpus.mjs'
        public = Q / 'candidate' / 'corpus' / 'public.json.br'
        heldout = HERE / 'heldout' / 'heldout.json.br'
        nonce = secrets.token_hex(16)
        p = subprocess.run(
            ['node', '--frozen-intrinsics', str(HERE / 'evaluator.mjs'), str(sub_src), str(loader), str(public), str(heldout)],
            input=nonce + '\n', capture_output=True, text=True, timeout=270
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
