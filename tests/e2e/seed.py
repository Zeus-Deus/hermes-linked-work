"""Synthetic history only. Called by desktop.mjs before launching an isolated sandbox."""
import json
import os
from pathlib import Path
import sys

import yaml

if not __debug__:
    raise SystemExit('Run the verifier without -O')

home=Path(os.environ['HERMES_HOME']).resolve(strict=True)
root=Path(os.environ['LINKED_LAB_ROOT']).resolve(strict=True)
assert root.name.startswith('lw-desktop-') and home.is_relative_to(root)
assert home.is_relative_to(Path.home()) and Path.home().is_relative_to(root)

if sys.argv[1]=='tracked':
    from hermes_cli import plugins_cmd_catalog
    from hermes_cli.plugins_cmd_inspect import inspect_plugin_source
    from hermes_cli.plugins_cmd_install import dashboard_install_plugin
    url, revision = json.loads(sys.argv[2])
    assert url.startswith('https://127.0.0.1:') and url.endswith('/hermes-linked-work.git')
    meta = inspect_plugin_source(url)
    assert meta.get('agent_name') == 'hermes-linked-work' and meta.get('desktop') and meta['sha'] == revision, list(meta)
    disclosure = meta.get('capabilities')
    consent = {'sha': revision, 'hash': disclosure['hash']} if disclosure else None
    result = dashboard_install_plugin(url, force=False, enable=True, inspected_sha=revision, capability_consent=consent)
    assert result.get('ok') and result.get('enabled'), list(result)
    directory = home/'plugins'/'hermes-linked-work'
    if hasattr(plugins_cmd_catalog, 'installed_source_fields'):
        origin = plugins_cmd_catalog.installed_source_fields(directory)
        assert origin.get('installed_source') == url and origin['installed_sha'] == revision
    else:
        # Older Hermes only exposes the Git receipt locally. The UI must
        # not infer a private loopback URL from the public revision fallback.
        record = plugins_cmd_catalog._install_record(directory)
        assert record['source'] == url and record['revision'] == revision
elif sys.argv[1]=='models':
    cfg=home/'config.yaml'
    data=yaml.safe_load(cfg.read_text())
    data['plugins']={'enabled':['hermes-linked-work']}
    provider=data['providers']['mock']
    provider['name']='AI Gateway'
    provider['models'].update({'local-default':{},'codex/gpt-6.3-astra-900k':{'reasoning_efforts':['low','high']},
                               'codex/gpt-6.3-astra':{},'venice/opus':{},'claude/opus':{}})
    cfg.write_text(yaml.safe_dump(data))
elif sys.argv[1]=='history':
    from persistence.conversation.sessions import NewSession
    from persistence.conversation.messages import NewMessage
    from persistence_assembly import open_persistence,profile_scope
    with open_persistence(profile_scope(home=home)) as store:
        for key,title,q,a in json.loads(sys.argv[2]):
            store.sessions.create(NewSession(key,source='cli',model='mock-model',cwd=str(home.parent/'launch-demo')))
            store.messages.append(key,NewMessage(role='user',content=q))
            store.messages.append(key,NewMessage(role='assistant',content=a))
            store.sessions.set_title(key,title)
else:
    raise SystemExit('Unknown seed')
