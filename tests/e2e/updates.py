"""Exercise stock Hermes install, cadence and hold rules on a throwaway Git origin.

Never uses the user's gateway, home, Git identity or keys. Each invocation gets a
new client process so profile lookups and import caches cannot cross test rows.
"""
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import time

if not __debug__:
    raise SystemExit('Run the verifier without -O')

NAME = 'hermes-linked-work'
ROOT = Path(__file__).resolve().parents[2]
STOCK = Path(os.environ['HERMES_CHECKOUT']).resolve(strict=True)
assert (STOCK/'hermes_cli/plugins_auto_update.py').is_file()


def git(root,*args):
    return subprocess.check_output(['git','-C',str(root),*args],text=True,stderr=subprocess.DEVNULL,
            env={'PATH':os.defpath,'GIT_CONFIG_GLOBAL':os.devnull,'GIT_CONFIG_NOSYSTEM':'1'}).strip()


def commit(repo,subject):
    git(repo,'add','--all')
    git(repo,'-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--quiet','-m',subject)
    return git(repo,'rev-parse','HEAD')


def check(stage,folder,mode,revision):
    root=Path(folder).resolve(strict=True)
    target=root/mode
    assert target.resolve()==Path.home() and target.parent==root and root.name.startswith('lw-update-')
    assert mode in ('tracked','disabled','held','review')
    home=target/'.hermes'
    assert str(home)==os.environ.get('HERMES_HOME')
    from hermes_constants import get_hermes_home
    assert get_hermes_home()==home
    from hermes_cli.plugins_auto_update import auto_update_state
    from hermes_cli.plugins_cmd_catalog import installed_source_fields
    from hermes_cli.plugins_cmd_inspect import inspect_plugin_source
    from hermes_cli.plugins_cmd_install import dashboard_install_plugin
    from hermes_cli.plugins_cadence import maybe_run_gateway_check
    from hermes_cli.plugins_updates import run_checks
    source=(root/NAME).as_uri()
    plugin=home/'plugins'/NAME
    if stage=='install':
        review=inspect_plugin_source(source)
        assert review.get('agent_name')==NAME and review['sha']==revision and review.get('desktop')
        disclosure=review.get('capabilities')
        result=dashboard_install_plugin(source,force=False,enable=True,inspected_sha=review['sha'],
              ref=revision if mode=='held' else None,
              capability_consent={'sha':revision,'hash':disclosure['hash']} if disclosure else None)
        assert result.get('ok') and result.get('enabled'),list(result)
    else:
        prefs=auto_update_state()
        assert prefs['auto_apply']==(mode!='disabled')
        # Same background path as the real gateway. Advance the clock only here and
        # restrict discovery to the installed Git fixture, never the pip environment.
        rows=maybe_run_gateway_check(plugins_dir=home/'plugins',now=time.time()+172800,
                                      run_checks_fn=lambda p: run_checks(p,include_pip=False))
        assert rows is not None
        patch=next(r for r in rows if r.name==NAME)
        if mode!='held':assert patch.update_available,(mode,patch.klass,patch.reason)
        print(mode,'Hermes auto_apply:',prefs['auto_apply'],'available:',patch.update_available,flush=True)
    installed=installed_source_fields(plugin)
    disk=git(plugin,'rev-parse','HEAD')
    assert disk==revision and installed.get('installed_sha')==disk,(mode,disk,revision)
    print(mode,stage,'verified',disk[:12],flush=True)


def run():
    assert os.environ.get('TMPDIR') and sys.prefix!=sys.base_prefix
    if shutil.disk_usage(os.environ['TMPDIR']).free < 4*1024**3:
        raise SystemExit('Set TMPDIR to private scratch space with at least 4 GiB available for the test runtimes.')
    with tempfile.TemporaryDirectory(prefix='lw-update-') as name:
        root=Path(name).resolve(strict=True)
        repo=root/NAME;repo.mkdir()
        package=Path(os.environ.get('TEST_PACKAGE') or ROOT)
        for name in runpy.run_path(str(ROOT/'scripts/package.py'))['checked_runtime'](package):
            (repo/name).parent.mkdir(exist_ok=True,parents=True)
            shutil.copyfile(package/name,repo/name)
        git(repo,'init','--quiet','-b','main','--template=')
        initial=commit(repo,'Baseline fixture')
        def execute(stage,mode,rev):
            target=root/mode
            home=target/'.hermes'
            if stage=='install':
                home.mkdir(parents=True,mode=0o700)
                (target/'tmp').mkdir();(target/'runtime').mkdir()
                if mode=='disabled':(home/'config.yaml').write_text('plugins:\n  auto_apply: false\n')
            env={'HOME':str(target),'HERMES_HOME':str(home),'TMPDIR':str(target/'tmp'),
                 'PATH':os.defpath,'HERMES_CHECKOUT':str(STOCK),'HERMES_RUNTIME_DIR':str(target/'runtime'),
                 'PYTHONDONTWRITEBYTECODE':'1','PYTHONPATH':str(STOCK),'LANG':'C.UTF-8',
                 'GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':os.devnull,'GIT_TERMINAL_PROMPT':'0'}
            subprocess.run([sys.executable,str(Path(__file__).resolve()),stage,str(root),mode,rev],
                           cwd=target,env=env,check=True,timeout=140)
        for mode in ('tracked','disabled','held','review'):execute('install',mode,initial)
        with (repo/'README.md').open('a') as f:f.write('\nReviewed fixture update.\n')
        updated=commit(repo,'Compatible fixture update')
        for mode in ('tracked','disabled','held'):
            execute('tick',mode,updated if mode=='tracked' else initial)
        with (repo/'plugin.yaml').open('a') as f:f.write('  - extra_test_tool\n')
        commit(repo,'Widen the fixture declaration only')
        execute('tick','review',initial)
        print('PASS: compatible update, disabled and pinned holds, expanded permissions held.')


if __name__=='__main__':
    if len(sys.argv)==1:run()
    else:check(*sys.argv[1:])
