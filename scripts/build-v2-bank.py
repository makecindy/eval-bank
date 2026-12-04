"""Build a portable cross-platform (platform='any') Eval Bank v2 offline distribution."""
import hashlib, json, pathlib, shutil, sys

def sha256_file(p: pathlib.Path) -> str:
    h = hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()

def main():
    if len(sys.argv) < 3:
        raise SystemExit('Usage: python3 scripts/build-v2-bank.py <suite.json> <output-dir>')
    repo = pathlib.Path(__file__).resolve().parent.parent
    suite_path = pathlib.Path(sys.argv[1]).resolve()
    dst = pathlib.Path(sys.argv[2]).resolve()
    if dst.exists():
        raise SystemExit(f'Output directory already exists: {dst}')
    dst.mkdir(parents=True, exist_ok=False)
    suite = json.loads(suite_path.read_text())
    rows = []
    for entry in suite['questions']:
        qid, rev = entry['id'], entry['revision']
        rel = pathlib.Path('questions') / qid / rev
        src_q = repo / rel
        dst_q = dst / rel
        dst_q.mkdir(parents=True)
        shutil.copy2(src_q / 'question.json', dst_q / 'question.json')
        shutil.copytree(src_q / 'candidate', dst_q / 'candidate', symlinks=False)
        shutil.copytree(src_q / 'author', dst_q / 'author', symlinks=False)
        spec = json.loads((dst_q / 'question.json').read_text())
        if spec['id'] != qid or spec['revision'] != rev:
            raise ValueError(f'Question identity mismatch for {qid}@{rev}')
        hashes = {}
        for p in sorted(dst_q.rglob('*')):
            if p.is_symlink():
                raise ValueError(f'Symlink forbidden: {p}')
            if p.is_file():
                if '__pycache__' in p.parts or p.suffix == '.pyc':
                    p.unlink()
                    continue
                hashes[p.relative_to(dst_q).as_posix()] = sha256_file(p)
        source_manifest_sha = hashlib.sha256(
            json.dumps(hashes, sort_keys=True, separators=(',', ':')).encode()
        ).hexdigest()
        rows.append({
            'key': f'{qid}@{rev}',
            'title': spec['title'],
            'revision': rev,
            'environment': spec.get('environment', 'any'),
            'path': rel.as_posix(),
            'sourceManifestSha256': source_manifest_sha,
            'files': hashes,
        })
        print(f"{qid}@{rev}: {len(hashes)} files, {sum((dst_q / k).stat().st_size for k in hashes) / 1024:.1f} KiB")

    dist = {
        'format': 'eval-lab-bank-v1',
        'suite': suite['id'],
        'platform': 'any',
        'questions': rows,
    }
    (dst / 'distribution.json').write_text(json.dumps(dist, ensure_ascii=False, indent=2) + '\n')
    (dst / 'README.txt').write_text(
        'Cindy Eval Bank v2 跨平台离线题包（platform: any，纯 Node.js >= 18 + Python 3，零外部依赖）。\n'
        '含 4 道连续数值结果优化题（内存/耗时/API配额）与 3 道复杂协议与路由根因题；不含参考答案、控制组或私人聊天。\n'
    )
    print(json.dumps({'suite': suite['id'], 'platform': 'any', 'questions': len(rows), 'output': str(dst)}, ensure_ascii=False))

if __name__ == '__main__':
    main()
