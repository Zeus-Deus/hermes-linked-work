"""Disposable Hermes gateway lab. No Desktop credentials, physical profiles or remote provider.

Launched by journey.mjs. Each process sees only its *own* scratch home, immutable
interpreter and stock Hermes tree. The test runner proxies already authenticated
RPCs over pipes; it never exposes an HTTP control server or forwards tickets.
"""
import asyncio
import contextlib
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from urllib.parse import urlparse

import yaml
from hermes_cli.gateway_runtime_attach import attach_gateway
from hermes_cli.gateway_client import GatewayClient, GatewayRPCError, gateway_ws_target
from websockets.asyncio.client import connect

if not __debug__:
    raise SystemExit('Run the verifier without -O')

SOURCE = Path(__file__).resolve().parents[2]
PLUGIN = Path(os.environ.get('TEST_PACKAGE') or SOURCE)
ENTRIES = runpy.run_path(str(SOURCE/'scripts/package.py'))['checked_runtime'](PLUGIN)
STOCK = Path(os.environ['HERMES_CHECKOUT']).resolve(strict=True)
assert (STOCK/'gateway/run.py').is_file() and (STOCK/'hermes_cli/gateway_client.py').is_file()
provider = sys.argv[1]
assert urlparse(provider).hostname=='127.0.0.1' and urlparse(provider).scheme=='http'
assert os.environ.get('TMPDIR') and shutil.which('bwrap'), 'Needs a private TMPDIR and bubblewrap'
assert sys.prefix!=sys.base_prefix, 'Use the Hermes venv'


def start_args(folder, peer=None, *, ssh=False, argv=None):
    cmd=['bwrap','--die-with-parent','--unshare-user','--unshare-pid','--unshare-ipc','--unshare-uts',
         '--new-session','--ro-bind','/usr','/usr','--proc','/proc','--dev','/dev','--tmpfs','/tmp']
    for link in ['lib','bin','lib64','sbin']:
        src=Path('/')/link
        if src.is_symlink():cmd.extend(['--symlink',os.readlink(src),str(src)])
        elif src.is_dir():cmd.extend(['--ro-bind',str(src),str(src)])
    for path in [Path(sys.base_prefix),Path(sys.prefix),Path(sys.executable).resolve().parents[1],STOCK,
                 Path('/etc/ld.so.cache'),Path('/etc/ssl/certs')]:
        if path.exists() and not path.is_relative_to('/usr'):
            cmd.extend(['--ro-bind',str(path),str(path)])
    if ssh:
        assert peer is None and folder.name=='origin'
        cmd.extend(['--ro-bind',str(folder/'passwd'),'/etc/passwd'])
    if peer is not None:
        # Only the explicitly selected disposable control socket is visible;
        # no configuration, project files or logins from the peer's home.
        node=peer/'gateway.sock'
        assert peer.parent.name=='studio' and peer.parent.parent==folder.parent and node.is_socket()
        cmd.extend(['--perms','0700','--dir',str(peer),'--ro-bind',str(node),str(node)])
    cmd.extend(['--bind',str(folder),str(folder),'--chdir',str(folder)])
    cmd.extend(argv or [sys.executable,'-c',
                'import asyncio;from gateway.run import start_gateway;asyncio.run(start_gateway(sessions_only=True))'])
    return cmd


def config(folder):
    models={'local-default':{},'claude/opus':{'reasoning_efforts':['low','high']},'venice/opus':{},
            'codex/gpt-6.3-astra':{},'codex/gpt-6.3-astra-900k':{'reasoning_efforts':['low','high']}}
    return {'model':{'default':'local-default','provider':'hub'},
            'providers':{'hub':{'name':'AI Gateway','api':provider+'/v1','api_mode':'chat_completions',
                                'key_env':'MOCK_API_KEY','models':models}},
            'auxiliary':{'title_generation':{'enabled':False}},
            'plugins':{'enabled':['hermes-linked-work']},
            'terminal':{'cwd':str(folder/'project'),'backend':'local'},'display':{'show_cost':False},
            'approvals':{'mode':'manual'}}


class Gateway:
    def __init__(self,root,name):
        self.name=name;self.folder=root/name;self.home=self.folder/'.hermes'
        self.peer=None; self.install=None; self.ssh=None
        self.proc=None;self.clients={};self.stack=contextlib.AsyncExitStack()
        for path in [self.home,self.folder/'tmp',self.folder/'run',self.folder/'project']:
            path.mkdir(mode=0o700,parents=True)
        settings=config(self.folder)
        if name=='studio' and '--worker-only' in sys.argv[2:]:
            settings.pop('plugins')
        else:
            dest=self.home/'plugins'/'hermes-linked-work';dest.mkdir(parents=True)
            for entry in ENTRIES:
                (dest/entry).parent.mkdir(exist_ok=True,parents=True)
                shutil.copyfile(PLUGIN/entry,dest/entry)
        (self.home/'config.yaml').write_text(yaml.safe_dump(settings))
        self.clients_lock=asyncio.Lock()

    async def client(self,client):
        async with self.clients_lock:
            if client not in self.clients:
                info=await asyncio.to_thread(attach_gateway,self.home,start=False,timeout=4)
                if not info.ticket:raise ConnectionError('Gateway not ready')
                url,protocols=gateway_ws_target(info.receipt.endpoint,info.ticket)
                assert urlparse(url).hostname in ['127.0.0.1','localhost','::1']
                self.endpoint=urlparse(url)
                ws=await self.stack.enter_async_context(connect(url,subprotocols=protocols,proxy=None,max_size=32*1024*1024))
                self.clients[client]=await self.stack.enter_async_context(GatewayClient(ws))
            return self.clients[client]

    async def start(self):
        folder=self.folder
        if self.peer:
            assert self.name=='origin' and self.peer.name=='studio' and self.peer.install
            settings=config(folder)
            route={'ssh':'studio-fixture'} if self.ssh else {'home':str(self.peer.home)}
            grant={'install':self.peer.install,'profile':'default',**route}
            settings['plugins']['entries']={'hermes-linked-work':{'settings':{'peers':[grant]}}}
            (self.home/'config.yaml').write_text(yaml.safe_dump(settings))
        env={'HOME':str(folder),'PATH':os.defpath,'LANG':'C.UTF-8','TMPDIR':str(folder/'tmp'),
             'HERMES_HOME':str(self.home),'HERMES_RUNTIME_DIR':str(folder/'run'),'PYTHONPATH':str(STOCK),
             'MOCK_API_KEY':uuid.uuid4().hex,'PYTHONDONTWRITEBYTECODE':'1',
             'XDG_CONFIG_HOME':str(folder/'.config'),'XDG_CACHE_HOME':str(folder/'.cache'),
             'XDG_STATE_HOME':str(folder/'.state')}
        self.env=env
        if self.ssh:await self.ssh.open(self,self.peer,env,start_args,PLUGIN)
        mounted=self.peer.home if self.peer and not self.ssh else None
        with (folder/'gateway.log').open('ab') as log:
            self.proc=subprocess.Popen(start_args(folder,mounted,ssh=bool(self.ssh)),cwd=folder,env=env,stdout=log,stderr=subprocess.STDOUT,
                                       stdin=subprocess.DEVNULL)
        deadline=time.monotonic()+80
        while time.monotonic()<deadline and self.proc.poll() is None:
            try:
                client=await self.client('inventory')
                install=(await client.rpc('profiles.list'))['install_id']
                assert install
                self.install=install
                return {'install':install,'pid':self.proc.pid,'pinned':bool(self.ssh)}
            except (ConnectionError,OSError,TimeoutError):await asyncio.sleep(.2)
        # Do not log gateway credentials or raw process arguments on failure.
        lines=(folder/'gateway.log').read_text(errors='ignore').splitlines()
        reasons=[line[:140] for line in lines if line.startswith(('ModuleNotFoundError','ImportError','bwrap:','PermissionError','FileNotFoundError'))]
        raise RuntimeError('No gateway: '+self.name+' '+str(reasons[-2:]))

    async def detach(self):
        self.clients.clear()
        with contextlib.suppress(Exception):await asyncio.wait_for(self.stack.aclose(),6)
        self.stack=contextlib.AsyncExitStack()

    async def close(self):
        await self.detach()
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:await asyncio.to_thread(self.proc.wait,10)
            except subprocess.TimeoutExpired:
                self.proc.kill();self.proc.wait()
        if self.ssh:await self.ssh.close()


def git(root,*args):
    return subprocess.check_output(['git','-C',str(root),*args],stderr=subprocess.DEVNULL,
            env={'PATH':os.defpath,'GIT_CONFIG_GLOBAL':os.devnull,'GIT_CONFIG_NOSYSTEM':'1'})


def seed(folder):
    path=folder/'project'
    size=1024 if '--large-asset' in sys.argv[2:] else 55
    (path/'main.txt').write_text('release\n')
    (path/'old.txt').write_text('remove this\n')
    git(path,'init','--quiet');git(path,'add','.')
    git(path,'-c','user.name=Tester','-c','user.email=test@example.invalid','commit','-qm','Baseline')
    (path/'main.txt').write_text('staged\n');git(path,'add','main.txt')
    (path/'main.txt').write_text('dirty version\n')
    (path/'do-not-share.txt').write_text('excluded')
    (path/'.gitignore').write_text('local-only\n')
    (path/'local-only').write_text('ignored')
    with (path/'level.bin').open('wb') as f:
        for _ in range(size):f.write(os.urandom(1024*1024))
        f.write(b'last bytes')
    with (path/'level.bin').open('rb') as binary:
        digest=hashlib.file_digest(binary,'sha256').hexdigest()
    return {'head':git(path,'rev-parse','HEAD').decode().strip(),'index':hashlib.sha256(git(path,'diff','--cached')).hexdigest(),
            'digest':digest,'bytes':(path/'level.bin').stat().st_size}


def result(folder):
    root=folder/'project'
    return {'head':git(root,'rev-parse','HEAD').decode().strip(),
            'index':hashlib.sha256(git(root,'diff','--cached')).hexdigest(),
            'text':(root/'main.txt').read_text(),'deleted':not (root/'old.txt').exists(),
            'private':(root/'do-not-share.txt').read_text(),'ignored':(root/'local-only').read_text(),
            'artifact':hashlib.sha256((root/'artifacts'/'payload.bin').read_bytes()).hexdigest() if (root/'artifacts'/'payload.bin').exists() else None}


async def main():
    with tempfile.TemporaryDirectory(prefix='linked-') as name:
        root=Path(name).resolve(strict=True)
        group={key:Gateway(root,key) for key in ['origin','studio','tester']}
        active=set()
        async def run(req):
            key=req['gateway'];g=group[key];op=req['op']
            if op=='start':
                if req.get('mixed'):g.peer=group['studio']
                if req.get('ssh'):
                    from ssh_peer import LoopbackPeer
                    assert key=='origin' and g.peer is group['studio']
                    g.ssh=LoopbackPeer()
                return await g.start()
            if op=='ssh_counts':
                assert key=='origin' and g.ssh
                return g.ssh.stats
            if op=='seed':return {**seed(g.folder),'cwd':str(g.folder/'project')}
            if op=='probe':return result(g.folder)
            if op=='return_storage':
                assert key=='origin'
                private=g.home/'linked-work'
                receipts=[p for p in (private/'workspace-state').glob('*.verified-*') if not p.name.endswith('.lock')]
                return {'checkouts':len(list(private.rglob('.git'))),'repos':len(list(private.rglob('objects'))),
                        'receipts':len(receipts),'size':sum(p.stat().st_size for p in private.rglob('*') if p.is_file())}
            if op=='remove_fixture_pointer':
                assert key=='studio'
                # Simulate the operator resolving a missing asset on their own worker.
                folders=g.home/'linked-work'/'workspaces'/'workers'
                files=list(folders.glob('*/project/unresolved.bin'))
                assert len(files)==1 and files[0].resolve()==files[0] and files[0].is_file()
                assert files[0].read_text()=='version https://git-lfs.github.com/spec/v1\noid sha256:'+'1'*64+'\nsize 1000000000\n'
                files[0].unlink()
                return True
            if op=='restart':
                await g.close();return await g.start()
            if op=='detach':
                await asyncio.gather(*(gw.detach() for gw in group.values()));return True
            if op=='rpc':
                rpc=await g.client(req['client'])
                method=req['method'];params=req['params']
                if method=='session.create':params['source']='gui'
                if method=='session.title':
                    snap=await rpc.rpc('session.resume',session_id=params['session_id'],profile='default',omit_messages=True)
                    return await rpc.rpc('session.mutate',session_id=params['session_id'],profile='default',
                        operation='rename',request_id=uuid.uuid4().hex,expected_revision=snap['revision'],payload={'title':params['title']})
                return await rpc.rpc(method,_timeout=45,**params)
            raise ValueError('unknown lab operation')
        async def answer(req):
            try:out={'value':await run(req)}
            except Exception as e:
                msg=type(e).__name__
                if isinstance(e,RuntimeError) and str(e).startswith('No gateway:'):msg+=' '+str(e)
                if isinstance(e,GatewayRPCError):msg+=' '+str(e)+' '+str(e.code)
                reason=getattr(e,'reason',None)
                if reason:msg+=' '+str(reason)[:90]
                out={'error':msg}
            print(json.dumps({'id':req['id'],**out}),flush=True)
        try:
            while raw:=await asyncio.to_thread(sys.stdin.readline):
                req=json.loads(raw)
                if req['op']=='quit':break
                task=asyncio.create_task(answer(req));active.add(task);task.add_done_callback(active.discard)
        finally:
            await asyncio.gather(*active,return_exceptions=True)
            await asyncio.gather(*(gw.close() for gw in group.values()))


asyncio.run(main())
