"""Build the two Linked Work ZIPs in a new directory, without Git or a working-tree walk."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
NAME = 'hermes-linked-work'
RUNTIME = '''README.md GUIDE.md plugin.yaml plugin.js __init__.py coordinator.py exchange.py
flow.py locations.py packets.py projects.py service.py transport.py skills/linked-work/SKILL.md
docs/screens/review.png docs/screens/progress.png docs/screens/changes.png'''.split()
SOURCE = [
    *RUNTIME, '.gitignore', 'build.mjs', 'scripts/package.py', 'tests/e2e/README.md',
    *('src/' + stem + '.mjs' for stem in
      'auto chat core desktop dispatch handoff launch links models panel project-ui relay runtime settings setup transfer'.split()),
    *('tests/e2e/' + name for name in
      'catalog.mjs desktop.mjs gateways.py git_fixture.py journey.mjs reuse.py review.mjs seed.py ssh_peer.py updates.py'.split()),
    *('tests/test_' + stem + '.py' for stem in
      'coordinator exchange fleet package packets projects relay service'.split()),
    *('tests/' + stem + '.test.mjs' for stem in
      'auto dispatch handoff links models relay routes runtime setup skill transfer'.split()),
]


def collect():
    files = {}
    for name in SOURCE:
        src = ROOT / name
        if src.resolve(strict=True) != src or not src.is_file() or name in files:
            raise ValueError(f'Expected a unique regular file: {name}')
        files[name] = src.read_bytes()
    manifest = files['plugin.yaml'].decode()
    version = re.search(r'^version: (\d+\.\d+\.\d+)$', manifest, re.M)
    if f'name: {NAME}' not in manifest.splitlines() or not version:
        raise ValueError('Check the package name and version')
    # Check the immutable input set, not a possibly changing working directory.
    with tempfile.TemporaryDirectory(prefix='linked-verify-') as name:
        root = Path(name)
        for path, data in files.items():
            if path.endswith(('.mjs', '.js')):
                (root / path).parent.mkdir(parents=True, exist_ok=True)
                (root / path).write_bytes(data)
        for args in (['build.mjs', '--check'], ['--check', 'plugin.js']):
            subprocess.run(['node', *args], cwd=root, check=True, timeout=30)
    return version.group(1), files


def archive(path, files, names):
    with zipfile.ZipFile(path, 'x') as out:
        for name in sorted(names):
            info = zipfile.ZipInfo(NAME + '/' + name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            out.writestr(info, files[name], compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(path) as check:
        if check.namelist() != [NAME + '/' + name for name in sorted(names)]:
            raise ValueError('Unexpected archive member')
        for name in names:
            if check.read(NAME + '/' + name) != files[name]:
                raise ValueError(f'Archive verification failed: {name}')
    return hashlib.sha256(path.read_bytes()).hexdigest() + '  ' + path.name


def checked_runtime(folder):
    """Return only reviewed runtime paths; do not stage unrelated files in fixtures."""
    root = Path(folder).absolute()
    for name in RUNTIME:
        path, reference = root / name, ROOT / name
        if (path.resolve() != path or reference.resolve() != reference or not path.is_file()
                or not reference.is_file() or path.read_bytes() != reference.read_bytes()):
            raise ValueError(f'Runtime mismatch: {name}')
    return sorted(RUNTIME)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check-runtime', action='store_true', help='Compare an extracted preview to this source')
    parser.add_argument('directory', type=Path, help='New output directory, or existing extracted runtime to check')
    args = parser.parse_args()
    dest = args.directory
    if args.check_runtime:
        print(json.dumps(checked_runtime(dest)))
        return
    version, files = collect()
    dest.mkdir(mode=0o700, exist_ok=False)
    hashes = [archive(dest / f'Linked-Work-{version}-{suffix}.zip', files, names)
              for suffix, names in [('preview', RUNTIME), ('source', SOURCE)]]
    report = '\n'.join(hashes) + '\n'
    (dest / 'SHA256SUMS').write_text(report, encoding='ascii', newline='\n')
    print(report, end='')


if __name__ == '__main__':
    main()
