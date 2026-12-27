import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


class ServiceTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home=Path(root.name)
        self.rpc={}; self.tools={}; self.skills={}; self.unload=[]
        spec=importlib.util.spec_from_file_location('fixture_linked_work',Path(__file__).parents[1]/'__init__.py')
        plugin=importlib.util.module_from_spec(spec);sys.modules[spec.name]=plugin;spec.loader.exec_module(plugin)
        ctx=SimpleNamespace(get_config=lambda k,d:d, register_rpc=self.rpc.__setitem__,
            register_tool=lambda **kw:self.tools.update({kw['name']:kw}), on_unload=self.unload.append,
            register_skill=lambda name,path:self.skills.update({name:path}))
        inventory={'HERMES_SESSION_PLATFORM':'local','HERMES_SESSION_CHAT_ID':'local-origin'}
        self.ctx=ctx
        self.context=inventory
        patcher=patch.dict(sys.modules,{
            'hermes_constants':SimpleNamespace(get_hermes_home=lambda:self.home,profile_name_for_home=lambda path:'main'),
            'hermes_cli.install_identity':SimpleNamespace(get_install_id=lambda:'origin'),
            'gateway.session_context':SimpleNamespace(bound_session_env=inventory.get),
            'agent.delegation_context':SimpleNamespace(is_delegated_child_context=lambda:False),
        })
        patcher.start();self.addCleanup(patcher.stop)
        with patch.dict('os.environ',{'_HERMES_GATEWAY':'0'}):plugin.register(ctx)
        for callback in self.unload:self.addCleanup(callback)

    def test_only_the_public_installer_receipt_can_supply_legacy_provenance(self):
        from unittest.mock import Mock
        sha='a'*40
        read=Mock()
        public='https://github.com/Zeus-Deus/hermes-linked-work.git'
        with patch.dict(sys.modules,{'hermes_cli.plugins_cmd_catalog':SimpleNamespace(_install_record=read)}):
            caps=self.rpc['capabilities']
            self.assertNotIn('public_revision',caps({}))
            read.assert_not_called()
            read.return_value={'source':public,'revision':sha}
            self.assertEqual(caps({'installation':True}).get('public_revision'),sha)
            read.assert_called_once_with(Path(__file__).resolve().parents[1])
            for source in [public+'?x=1',public+'#nested',public.replace('github.com','other.invalid'),
                           public.replace('https://','https://fixture@'),'file:///other',None]:
                read.return_value={'source':source,'revision':sha}
                self.assertEqual(caps({'installation':True}),caps({}))
            for rev in [None,'branch',sha[:8],sha+'\n',{}]:
                read.return_value={'source':public,'revision':rev}
                self.assertEqual(caps({'installation':True}),caps({}))
            read.side_effect=OSError('unavailable')
            self.assertEqual(caps({'installation':True}),caps({}))

    def test_composer_reference_only_correlates_a_stored_proposal(self):
        tool=self.tools['linked_worker']['handler']
        ref='b'*32
        tasks=[dict(machine='Studio',profile='default',task='Report uptime.')]
        result=json.loads(tool(dict(action='propose',tasks=tasks,request_ref=ref)))
        self.assertNotIn(ref,result['card'])
        read=self.rpc['proposal']
        self.assertEqual(read({'batch':result['batch']},session_id='local-origin'),
                         {'items':tasks,'request_ref':ref})
        self.assertNotIn('request_ref',read({'batch':result['batch']},session_id='local-other'))
        plain=json.loads(tool(dict(action='propose',tasks=tasks)))
        self.assertNotIn('request_ref',read({'batch':plain['batch']},session_id='local-origin'))
        self.assertFalse(self.rpc['index']({})['jobs'])

    def test_registration_tools_proposals_exclusions_and_index(self):
        self.assertIn('linked-work',self.skills)
        self.assertTrue(self.skills['linked-work'].is_file())
        self.assertEqual(self.rpc['capabilities']({})['protocol'],2)
        call=self.tools['linked_worker']['handler']
        def tool(**args):return json.loads(call(args))
        sid='local-origin';params=dict(session_id=sid)
        tasks=[dict(machine='Studio',task='Do it',model='Sample',provider='Hub',reasoning='high')]
        offered=tool(action='propose',tasks=tasks)
        self.assertIn('::linked-work{',offered['card'])
        self.assertEqual(self.rpc['proposal']({'batch':offered['batch']},**params)['items'],tasks)
        self.assertFalse(self.rpc['index']({})['jobs'])
        self.rpc['roster']({'devices':[dict(label='Studio',install='target',profiles=['tester'])]},**params)
        self.assertIn('Studio',str(tool(action='devices')))
        spec={'install':'target','profile':'tester','title':'Example','via':'relay','task':'Check this'}
        req={'parent_install':'origin','batch':'batch','digest':'a'*64,'jobs':[spec]}
        with self.assertRaises(ValueError):self.rpc['begin'](req)
        result=self.rpc['begin'](req,**params)
        self.assertEqual(result['jobs'][0]['state'],'reserved')
        self.rpc['activate'](dict(batch='batch',digest=req['digest']),**params)
        self.assertEqual(tool(action='status',batch='batch')[0]['state'],'sending')
        self.assertNotIn('Check this',str(self.rpc['index']({})))
        self.assertEqual(self.rpc['batch']({'batch':'batch'},session_id='local-other')['jobs'],[])
        self.rpc['policy']({'change':{'install':'target','blocked':True}})
        self.assertNotIn('Studio',str(tool(action='devices')))
        self.assertEqual(tool(action='status')[0]['state'],'blocked')
        self.context['HERMES_SESSION_CHAT_ID']='local-other'
        self.assertEqual(tool(action='list'),[])
        self.assertIn('error',tool(action='stop',slot=1,batch='batch'))
        self.context['HERMES_SESSION_PLATFORM']='external'
        self.assertIn('error',tool(action='propose',tasks=tasks))

    def test_first_request_can_propose_an_unlisted_label_or_use_the_desktop_picker(self):
        tool=self.tools['linked_worker']
        call=tool['handler']
        for answer in (None,[]):
            self.ctx.request_client=lambda *a,**kw:answer
            result=json.loads(call({'action':'devices'}))
            self.assertEqual(result['devices'],[])
            self.assertIn('propose',result['note'])
            self.assertIn('picker',result['note'])
        schema=tool['schema']['parameters']['properties']['tasks']['items']
        self.assertNotIn('machine',schema['required'])
        for task in [dict(machine='Studio',profile='default',task='Reply READY.'),dict(task='Reply READY.')]:
            result=json.loads(call({'action':'propose','tasks':[task]}))
            self.assertIn('::linked-work{',result['card'])
            self.assertEqual(self.rpc['proposal']({'batch':result['batch']},session_id='local-origin')['items'],[task])
            self.assertFalse(self.rpc['index']({})['jobs'])
        self.assertIn('error',json.loads(call({'action':'propose','tasks':[{'task':' '}] })))

    def test_workspace_methods_are_scoped_and_advertised(self):
        self.assertIn('files',self.rpc)
        self.assertEqual(self.rpc['capabilities']({})['workspace'],1)
        self.assertIn('error',self.rpc['files']({'action':'read','path':'not allowed'}))
        self.assertIn('error',self.rpc['files']({'action':'inventory','review':'a'*64,'offset':0}))

    def test_device_request_is_bound_to_the_actual_parent_and_falls_back_offline(self):
        call=self.tools['linked_worker']['handler']
        requests=[]
        def answer(sid,name,payload,timeout):
            requests.append((sid,name,payload));return [{'label':'Studio','profiles':['tester'] }]
        self.ctx.request_client=answer
        response=json.loads(call({'action':'devices'}))
        self.assertIn('Studio',str(response))
        self.assertEqual(requests,[('local-origin','devices',{'install':'origin','profile':'main'})])
        self.ctx.request_client=lambda *a,**kw: [{}]
        self.assertEqual(json.loads(call({'action':'devices'}))['devices'],[])

    def test_device_addresses_do_not_become_model_visible_labels(self):
        call=self.tools['linked_worker']['handler']
        for label in ('https://gateway.invalid/path','127.0.0.1:8000','person@example.invalid','ssh://user@host',
                      '192.0.2.1','[2001:db8::1]','web.local','Worker https://endpoint.invalid'):
            with self.subTest(label=label):
                row={'label':label,'profiles':['tester']}
                self.ctx.request_client=lambda *a,**kw:[row]
                self.assertEqual(json.loads(call({'action':'devices'}))['devices'],[])
                self.rpc['roster']({'devices':[dict(row,install='remote')]},session_id='local-origin')
                self.ctx.request_client=lambda *a,**kw:None
                self.assertEqual(json.loads(call({'action':'devices'}))['devices'],[])


    def test_file_rpc_sanitizes_unexpected_exception_details(self):
        from subprocess import TimeoutExpired
        from sqlite3 import OperationalError
        for problem in (TimeoutExpired('private-user-path',1),OperationalError('private-user-path')):
            with patch('fixture_linked_work.exchange.Deferred.call',side_effect=problem):
                reply=self.rpc['files']({'action':'location'})
                self.assertTrue(reply['error']);self.assertNotIn('private-user-path',str(reply))


    def test_decision_reference_scoped_to_active_turn_and_parent(self):
        sid='local-origin'; invoke={'session_id':sid}
        spec=dict(install='target',profile='tester',title='Test',via='relay',task='Do it')
        req={'parent_install':'origin','batch':'batch','digest':'a'*64,'jobs':[spec]}
        key=self.rpc['begin'](req,**invoke)['jobs'][0]['key']
        self.rpc['activate'](dict(batch='batch',digest=req['digest']),**invoke)
        lease=self.rpc['lease'](dict(client='agent',key=key),**invoke)['job']
        self.rpc['report'](dict(key=key,client='agent',epoch=lease['epoch'],turn=1,admission='receipt1',stored='local-id'),**invoke)
        self.assertIn('control_ref',self.rpc)
        check=self.rpc['control_ref']
        row=check(dict(key=key,turn=1),**invoke)
        self.assertEqual(row,dict(install='target',profile='tester',stored='local-id',admission='receipt1'))
        self.assertNotIn('receipt1',str(self.rpc['index']({})))
        with self.assertRaises(ValueError):check(dict(key=key,turn=2),**invoke)
        with self.assertRaises(ValueError):check(dict(key=key,turn=1),session_id='local-another')
        self.rpc['stop'](dict(slot=1,batch='batch'),**invoke)
        with self.assertRaises(ValueError):check(dict(key=key,turn=1),**invoke)


    def test_excluding_origin_blocks_new_outgoing_work_even_for_an_already_connected_client(self):
        sid='local-origin';invoke=dict(session_id=sid)
        spec=dict(install='other',profile='tester',title='Test',via='relay',task='Do it')
        req={'parent_install':'origin','batch':'batch','digest':'a'*64,'jobs':[spec]}
        key=self.rpc['begin'](req,**invoke)['jobs'][0]['key']
        self.rpc['activate'](dict(batch='batch',digest=req['digest']),**invoke)
        rule=dict(install='origin',blocked=True,target='main')
        self.rpc['policy']({'change':rule})
        self.assertFalse(self.rpc['capabilities']({})['available'])
        self.assertIsNone(self.rpc['lease'](dict(client='agent',key=key),**invoke)['job'])
        with self.assertRaises(ValueError):self.rpc['begin']({**req,'batch':'new'},**invoke)
        proposal=json.loads(self.tools['linked_worker']['handler']({'action':'propose','tasks':[{'machine':'Other','task':'try'}]}))
        self.assertIn('error',proposal)
        self.rpc['policy']({'change':{**rule,'blocked':False}})
        self.assertEqual(self.rpc['lease'](dict(client='agent',key=key),**invoke)['job']['turn'],1)


    def test_operator_can_restart_review_but_model_cannot_activate_a_reservation(self):
        self.assertIn('reset_review',self.rpc)
        sid='local-origin';invoke=dict(session_id=sid)
        req={'parent_install':'origin','batch':'batch','digest':'a'*64,
             'jobs':[dict(install='other',profile='tester',title='Test',via='relay',task='Do it')]}
        key=self.rpc['begin'](req,**invoke)['jobs'][0]['key']
        call=self.tools['linked_worker']['handler']
        for action in ('activate','reset_review'):
            self.assertIn('error',json.loads(call(dict(action=action,batch='batch',slot=1))))
        self.assertTrue(self.rpc['reset_review'](dict(batch='batch',keys=[key]),**invoke)['ok'])
        self.assertEqual(self.rpc['batch']({'batch':'batch'},**invoke)['jobs'],[])


    def test_agent_status_omits_transport_authority_and_private_repository_identity(self):
        call=self.tools['linked_worker']['handler']
        spec=dict(install='private-id',profile='tester',label='Studio',title='Test',via='relay',task='Do it',
                  needs_receiver=True,grant='e'*64,workspace={'strategy':'reuse','snapshot':'b'*64,'repository':'owner/private'})
        req={'parent_install':'origin','batch':'batch','digest':'a'*64,'jobs':[spec]}
        self.rpc['begin'](req,session_id='local-origin')
        row=json.loads(call({'action':'status'}))[0]
        for k in ('grant','task_hash','proposal','key','install','parent_install','parent'):
            self.assertNotIn(k,row)
        self.assertNotIn('private',str(row))
        self.assertEqual(row['label'],'Studio');self.assertEqual(row['workspace'],True)


    def test_unanswered_client_request_and_nonstandard_discovery_failures_use_safe_local_fallback(self):
        class Unanswered(Exception):pass
        def fail(*args,**kwargs):raise Unanswered('private client details')
        self.ctx.request_client=fail
        call=self.tools['linked_worker']['handler']
        reply=call({'action':'devices'})
        self.assertNotIn('private client',reply)
        self.assertEqual(json.loads(reply)['devices'],[])


    def test_asset_warnings_show_only_reviewed_relative_paths_and_classify_return_failures(self):
        from fixture_linked_work.packets import UnresolvedLFS
        for problem,code in [(UnresolvedLFS(['art/a.bin','art/b.bin']),'assets'),
                  (ValueError('Unreviewable path in result'),'unsafe'),
                  (ValueError('Project inventory unavailable'),'failed'),
                  (ValueError('Cannot read Git exclusions'),'failed'),
                  (ValueError('Workspace moved'),'unsafe'),
                  (ValueError('Project base did not match'),'unsafe'),
                  (PermissionError('private-user-path'),'failed'),
                  (OSError(28,'private-user-path'),'space')]:
            with self.subTest(problem=type(problem)),patch('fixture_linked_work.exchange.Deferred.call',side_effect=problem):
                result=self.rpc['files']({'action':'freeze'})
                self.assertEqual(result.get('file_problem'),code)
                self.assertNotIn('private-user-path',str(result))
                if code=='assets':
                    self.assertEqual(result.get('missing'),['art/a.bin','art/b.bin'])
                    self.assertEqual(result.get('missing_count'),2)
                    self.assertIn('LFS',result['error'])
                    self.assertNotIn('missing',self.rpc['files']({'action':'describe'}))
