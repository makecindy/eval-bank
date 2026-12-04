"""Isolated pure-Node quantitative grader with --expose-gc: runs isolation/schema gates + churn/speedup benchmarks."""
import pathlib, shutil, tempfile, subprocess, json, sys

HERE = pathlib.Path(__file__).resolve().parent
Q = HERE.parent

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
        p = subprocess.run(
            ['node', '--expose-gc', str(HERE / 'evaluator.mjs'), str(sub_dir), str(base_dir)],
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
