"""Isolated pure-Node quantitative grader: runs correctness gates + deterministic & interleaved A/B benchmarks."""
import pathlib, shutil, tempfile, subprocess, json, sys

HERE = pathlib.Path(__file__).resolve().parent
Q = HERE.parent

def grade(submission_root):
    submission_root = pathlib.Path(submission_root).resolve()
    with tempfile.TemporaryDirectory(prefix='eval-mobile-heat-') as td:
        tmp = pathlib.Path(td)
        sub_src = tmp / 'sub_src'
        base_src = tmp / 'base_src'
        shutil.copytree(submission_root / 'src', sub_src)
        shutil.copytree(Q / 'candidate' / 'src', base_src)
        p = subprocess.run(
            ['node', str(HERE / 'evaluator.mjs'), str(sub_src), str(base_src)],
            capture_output=True, text=True, timeout=180
        )
        if p.returncode != 0:
            return {'status': 'environment_invalid', 'reason': (p.stderr or p.stdout)[-2000:] or 'evaluator exited nonzero'}
        lines = [line for line in p.stdout.splitlines() if line.strip()]
        if not lines:
            return {'status': 'environment_invalid', 'reason': 'evaluator produced no output'}
        return json.loads(lines[-1])

if __name__ == '__main__':
    try:
        res = grade(sys.argv[1])
    except Exception as exc:
        res = {'status': 'environment_invalid', 'reason': str(exc)}
    pathlib.Path(sys.argv[2]).write_text(json.dumps(res, ensure_ascii=False, indent=2) + '\n')
