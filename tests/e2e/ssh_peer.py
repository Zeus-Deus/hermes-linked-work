"""Optional loopback-only transport proof. No user login, shell, or system SSH service."""
import asyncio
import json
import os
from pathlib import Path
import runpy
import sys
from urllib.parse import urlparse

if not __debug__:
    raise SystemExit('Run the verifier without -O')

if os.environ.get('TEST_SSH_DEPS'):
    sys.path.append(str(Path(os.environ['TEST_SSH_DEPS']).resolve(strict=True)))
import asyncssh


async def child(args, env):
    p=await asyncio.create_subprocess_exec(*args,env=env,cwd=env['HOME'],stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.PIPE)
    try:
        out,err=await asyncio.wait_for(p.communicate(),15)
        return p.returncode,out,err
    finally:
        if p.returncode is None:
            p.kill();await p.wait()


class LoopbackPeer:
    def __init__(self):
        self.stats={'tickets':0,'forwards':0,'unexpected':0}
        self.server=None
        self.connections=set()

    async def open(self,origin,studio,env,command,plugin):
        assert origin.name=='origin' and studio.name=='studio'
        assert origin.folder.parent==studio.folder.parent and studio.proc.poll() is None
        assert studio.endpoint.hostname=='127.0.0.1' and studio.endpoint.port
        root=origin.folder
        # OpenSSH uses getpwuid, not just HOME. Only this bwrap process sees the
        # synthetic passwd entry; the host account and its keyring are never used.
        assert not any(c in str(root) for c in ':\n\r')
        (root/'passwd').write_text(f'fixture:x:{os.getuid()}:{os.getgid()}::'+str(root)+':/bin/sh\n')
        d=root/'.ssh';d.mkdir(mode=0o700)
        key=asyncssh.generate_private_key('ssh-ed25519')
        identity=d/'id_ed25519'
        identity.touch(mode=0o600,exist_ok=False)
        key.write_private_key(identity)
        allowed=key.convert_to_public()
        host_key=asyncssh.generate_private_key('ssh-ed25519')
        stats=self.stats
        connections=self.connections
        class Server(asyncssh.SSHServer):
            def connection_made(self,conn):
                self.conn=conn;connections.add(conn)
            def connection_lost(self,exc):
                connections.discard(self.conn)
            def public_key_auth_supported(self):return True
            def validate_public_key(self,username,candidate):
                return username=='fixture' and candidate==allowed
            def connection_requested(self,host,port,orig_host,orig_port):
                if (host,port)!=(studio.endpoint.hostname,studio.endpoint.port):
                    stats['unexpected']+=1;return False
                stats['forwards']+=1
                return True

        args=['-p','default','gateway','attach','--json']
        async def attach(proc):
            # Fixed command only: never evaluate an SSH client's command line.
            if proc.command!='hermes '+' '.join(args):
                stats['unexpected']+=1;proc.exit(1);return
            cli=[sys.executable,'-m','hermes_cli.main',*args]
            status,data,_=await child(command(studio.folder,argv=cli),studio.env)
            if status or not data or len(data)>65536:
                stats['unexpected']+=1;proc.exit(1);return
            response=json.loads(data)
            if not response.get('ticket') or urlparse(response['url'])!=studio.endpoint:
                stats['unexpected']+=1;proc.exit(1);return
            stats['tickets']+=1
            proc.stdout.write(data.decode('utf-8'));proc.exit(0)

        self.server=await asyncssh.create_server(Server,'127.0.0.1',0,server_host_keys=[host_key],
            process_factory=attach,allow_pty=False,agent_forwarding=False,x11_forwarding=False)
        port=self.server.get_port()
        (d/'config').write_text('Host studio-fixture\n    HostName 127.0.0.1\n    Port '+str(port)+'\n'
            '    User fixture\n    IdentitiesOnly yes\n    IdentityFile ~/.ssh/id_ed25519\n'
            '    UserKnownHostsFile ~/.ssh/known_hosts\n    GlobalKnownHostsFile /dev/null\n')
        def pin(k):
            (d/'known_hosts').write_bytes(f'[127.0.0.1]:{port} '.encode('ascii')+k.export_public_key())
        pin(asyncssh.generate_private_key('ssh-ed25519'))
        ssh=runpy.run_path(str(plugin/'transport.py'))['SSH']
        probe=command(root,ssh=True,argv=[*ssh,'--','studio-fixture','hermes',*args])
        rc,stdout,stderr=await child(probe,env)
        assert rc and not stdout and b'Host key verification failed' in stderr,'Missing changed-host refusal'
        assert not any(stats.values())
        pin(host_key)

    async def close(self):
        if self.server:
            self.server.close();await self.server.wait_closed()
        active=list(self.connections)
        for conn in active:conn.close()
        await asyncio.gather(*(conn.wait_closed() for conn in active),return_exceptions=True)
