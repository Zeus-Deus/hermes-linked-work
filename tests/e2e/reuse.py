"""Check Git optimizations against an isolated, real Hermes Projects database.

--public also fetches the public octocat/Hello-World fixture anonymously. Only
that fixed repository is contacted. No user Git configuration or key is used.
"""
import argparse
import os
from pathlib import Path
import runpy
import sys
import tempfile
import uuid

if not __debug__:
    raise SystemExit('Run the verifier without -O')


def main(root,public):
    source=Path(__file__).resolve().parents[2]
    src=Path(os.environ.get('TEST_PACKAGE') or source)
    runpy.run_path(str(source/'scripts/package.py'))['checked_runtime'](src)
    stock=Path(os.environ['HERMES_CHECKOUT']).resolve(strict=True)
    assert (stock/'hermes_cli/projects_db.py').is_file()
    os.environ.clear()
    os.environ.update(HOME=str(root),HERMES_HOME=str(root/'.hermes'),HERMES_RUNTIME_DIR=str(root/'runtime'),
                      PATH=os.defpath,LANG='C.UTF-8',TMPDIR=str(root))
    sys.path[:0]=[str(src),str(stock)]
    from hermes_cli.projects_db import create_project, connect_closing, list_profile_projects
    from coordinator import Coordinator
    from exchange import Exchange
    from packets import git, BLOCK
    from projects import Workspaces, repository
    project=root/'source';project.mkdir()
    name='octocat/Hello-World'
    git(project,'init','--quiet','--template=')
    git(project,'remote','add','origin','https://github.com/'+name+'.git')
    assert repository(project)==name
    (project/'README').write_bytes(b'Hello World!\n')
    (project/'pending.txt').write_text('only on origin')
    data=os.urandom(BLOCK*3+71)
    (project/'level.bin').write_bytes(data)
    origin=Workspaces(root/'sender')
    snapshot=origin.store.freeze(project,origin.store.scan(project))
    records={r['path']:r for r in origin.store.manifest(snapshot)['files']}
    runner=Coordinator(root/'.hermes','worker',[],None)
    worker=Exchange(runner,'default',lambda _:None)
    if public:
        worker.store.import_manifest(snapshot,origin.store.data(snapshot))
        worker.prime({'snapshot':snapshot,'strategy':'clone','repository':name},1)
        assert worker.store.has(records['README']['hash'],records['README']['size']), 'public fixture changed or unavailable'
        assert len(worker.store.missing(snapshot))==len(records['level.bin']['chunks'])+1
        print('PASS public clone: fetched exact matching README only; local data is still missing.')
    existing=root/'existing';existing.mkdir()
    git(existing,'init','--quiet','--template=')
    git(existing,'remote','add','origin','https://github.com/'+name+'.git')
    (existing/'README').write_bytes((project/'README').read_bytes())
    (existing/'level.bin').write_bytes(data)
    (existing/'pending.txt').write_text('a different checkout')
    (existing/'unrelated.txt').write_text('never import')
    with connect_closing(profile='default') as conn:
        create_project(conn,name='Fixture project',primary_path=str(existing),profile='default')
    assert [p.primary_path for p in list_profile_projects('default')]==[str(existing)]
    before=git(existing,'status','--porcelain')
    worker.store.import_manifest(snapshot,origin.store.data(snapshot))
    worker.prime({'snapshot':snapshot,'strategy':'reuse','repository':name},1)
    missing=worker.store.missing(snapshot)
    assert missing==records['pending.txt']['chunks'],missing
    for h in missing:worker.store.put(snapshot,h,origin.store.read(snapshot,h))
    folder=worker.work.checkout(uuid.uuid4().hex,snapshot)
    assert folder!=existing and not (folder/'unrelated.txt').exists()
    assert (folder/'level.bin').read_bytes()==data
    assert (folder/'pending.txt').read_text()=='only on origin'
    assert (existing/'pending.txt').read_text()=='a different checkout'
    assert git(existing,'status','--porcelain')==before
    print('PASS existing project: reused',len(data),'asset bytes. Only the changed file transferred.')


if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--public',action='store_true')
    args=cli.parse_args()
    assert os.environ.get('TMPDIR')
    with tempfile.TemporaryDirectory(prefix='lw-reuse-') as name:
        main(Path(name).resolve(strict=True),args.public)
