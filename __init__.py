"""Linked Work gateway half: profile-scoped coordinator and optional file receiver."""
import os
from pathlib import Path
import re

from .coordinator import Coordinator, require, validate, word
from .service import register_service
from .exchange import register_files
from .transport import connect


def _public_revision():
    """Older gateways omit Git provenance from plugins.manage. Never return a private URL."""
    try:
        from hermes_cli.plugins_cmd_catalog import _install_record
        record = _install_record(Path(__file__).resolve().parent)
    except (ImportError, OSError, ValueError, RuntimeError):
        return None
    if not isinstance(record, dict) or record.get('catalog'):
        return None
    if record.get('source') != 'https://github.com/Zeus-Deus/hermes-linked-work.git':
        return None
    rev = record.get('revision')
    return rev if isinstance(rev, str) and re.fullmatch(r'[0-9a-f]{40}', rev) else None


def register(ctx):
    from hermes_constants import get_hermes_home, profile_name_for_home
    from hermes_cli.install_identity import get_install_id
    home = Path(get_hermes_home()).resolve()
    install = get_install_id()
    profile = profile_name_for_home(home) or 'default'
    peers = ctx.get_config('peers', [])
    if not install:
        return
    local = dict(home=str(home),profile=profile,install=install)
    runner = Coordinator(home,install,peers,lambda peer: connect(peer or local))
    ctx.on_unload(runner.stop.set)

    def public(job):
        return {k:job[k] for k in ('key','batch','slot','profile','install','state','turn','stored','outcome')
                if k in job}

    def linked(params, *, session_id=None, **_):
        try:
            require(word(session_id) and session_id.startswith('local-'))
            args = {k:v for k,v in params.items() if k not in ('profile','session_id')}
            relay = args.pop('relay', False)
            require(relay is False or word(relay))
            validate(args,peers,relay=relay)
            require(args['parent_install']==install)
            runner.db.reserve(session_id,args,relay=relay)
            runner.ensure()
            return read(params,session_id=session_id)
        except (ValueError,TypeError,KeyError):
            return {'ok':False,'error':'Invalid batch, changed machine, or link not configured.'}

    def read(params, *, session_id=None, **_):
        require(session_id and word(params.get('batch')))
        jobs = [public(j) for j in runner.db.list(session_id) if j['batch']==params['batch']]
        if jobs:
            runner.ensure()
        return {'ok':True, 'jobs':jobs}

    def relay_event(params, *, session_id=None, **_):
        require(word(session_id) and session_id.startswith('local-'))
        result = runner.relay(session_id, {k:v for k,v in params.items() if k not in ('profile','session_id')})
        if result['state'] == 'returning':
            runner.ensure()
        return result

    def capability(params, *, session_id=None, **_):
        revision = _public_revision() if params.get('installation') is True else None
        return {**({'public_revision': revision} if revision else {}),
                'install':install, 'profile':profile, 'relay':True, 'protocol':2, 'version':'0.10.1',
                'available':runner.permits(install,profile),
                'workspace':int(os.name=='posix' and os.open in os.supports_dir_fd and hasattr(os,'O_NOFOLLOW')),
                'peers':[{'install':i,'profile':p} for i,p in runner.peers]}

    # Keep the original API available to existing v0.3 Desktop clients during a rolling update.
    ctx.register_rpc('capabilities',capability)
    ctx.register_rpc('start',linked)
    ctx.register_rpc('status',read)
    ctx.register_rpc('relay',relay_event)
    register_service(ctx,runner,profile)
    if os.name=='posix':
        register_files(ctx,runner,profile)
    if hasattr(ctx,'register_skill'):
        ctx.register_skill('linked-work',Path(__file__).parent/'skills'/'linked-work'/'SKILL.md')
    if os.environ.get('_HERMES_GATEWAY')=='1':
        runner.ensure()
