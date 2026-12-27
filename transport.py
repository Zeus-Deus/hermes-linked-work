"""One-use Hermes gateway tickets. Routes are operator configuration, never model input."""
import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import socket
from urllib.parse import urlsplit


SSH = ('ssh', '-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes',
       '-oForwardAgent=no', '-oConnectTimeout=8', '-oClearAllForwardings=yes')


def loopback(url):
    parsed = urlsplit(url)
    if (parsed.scheme != 'ws' or parsed.hostname not in ('127.0.0.1','::1','localhost')
            or not parsed.port or parsed.username or parsed.password or parsed.path != '/api/ws'
            or parsed.query or parsed.fragment):
        raise ValueError('Expected a loopback gateway endpoint')
    return parsed


async def reap(proc):
    if proc.returncode is None:
        try:
            proc.terminate()
            await asyncio.wait_for(proc.wait(), 2)
        except asyncio.TimeoutError:
            proc.kill()
        except ProcessLookupError:
            pass
        await proc.wait()


@asynccontextmanager
async def dial(peer):
    from hermes_cli.gateway_client import GATEWAY_WS_PROTOCOL, gateway_ws_target
    from hermes_cli.gateway_runtime_attach import attach_gateway
    if 'home' in peer:
        info = await asyncio.to_thread(attach_gateway, Path(peer['home']), start=False, timeout=5)
        if not info.ticket:
            raise ConnectionError('Gateway is not running')
        url, protocols = gateway_ws_target(info.receipt.endpoint, info.ticket)
        loopback(url)
        yield url, protocols, {}
        return

    # SSH passes its remote command to a shell. Only validated fixed paths/profile tokens
    # reach argv. No prompt, response, URL, ticket or model-generated field goes there.
    attach = await asyncio.create_subprocess_exec(*SSH, '--', peer['ssh'], peer.get('binary','hermes'),
        '-p', peer['profile'], 'gateway', 'attach', '--json', stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        raw, _ = await asyncio.wait_for(attach.communicate(), 18)
    finally:
        await reap(attach)
    if attach.returncode or len(raw)>65536:
        raise ConnectionError('Gateway ticket unavailable')
    meta = json.loads(raw)
    addr = loopback(meta['url'])
    protocols = meta['protocols']
    if (len(protocols)!=2 or protocols[0]!=GATEWAY_WS_PROTOCOL or
            not protocols[1].startswith('hermes-gateway-ticket.')):
        raise ValueError('Unexpected gateway ticket format')
    host = '[::1]' if addr.hostname == '::1' else addr.hostname
    client, tunnel = socket.socketpair()
    try:
        proc = await asyncio.create_subprocess_exec(*SSH, '-W', f'{host}:{addr.port}', '--', peer['ssh'],
            stdin=tunnel, stdout=tunnel, stderr=asyncio.subprocess.DEVNULL)
        tunnel.close()
        try:
            yield meta['url'], protocols, {'sock':client}
        finally:
            await reap(proc)
    finally:
        client.close()
        tunnel.close()


@asynccontextmanager
async def connect(peer):
    from hermes_cli.gateway_client import GATEWAY_WS_PROTOCOL, GatewayClient
    from websockets.asyncio.client import connect as websocket
    async with dial(peer) as (url, protocols, extra):
        async with websocket(url, subprotocols=protocols, proxy=None, max_size=32*1024*1024,
                             open_timeout=10, close_timeout=2, **extra) as ws:
            if ws.subprotocol != GATEWAY_WS_PROTOCOL:
                raise ConnectionError('Canonical gateway required')
            async with GatewayClient(ws) as rpc:
                profile = peer['profile']
                roster = await rpc.rpc('profiles.list')
                if roster.get('install_id') != peer['install']:
                    raise PermissionError('Installation changed')
                description = await rpc.rpc('runtime.describe')
                if 'durable-admission-v1' not in description.get('capabilities', []):
                    raise ConnectionError('Durable gateway required')

                class Scoped:
                    async def rpc(self, method, **params):
                        return await rpc.rpc(method, profile=profile, **params)
                yield Scoped()
