import tempfile
import unittest
from pathlib import Path
from importlib.util import find_spec

if find_spec('coordinator'):
    import coordinator as lw


class Coordination(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.request = dict(batch='build', parent_install='local', jobs=[dict(
            install='studio', profile='render', title='Preview', task='Render a preview')])

    async def test_reservation_survives_reload_without_cross_chat_access(self):
        self.assertIn('lw', globals(), 'coordinator backend missing')
        store = lw.Ledger(self.root)
        a, = store.reserve('p', self.request)
        self.assertEqual(lw.Ledger(self.root).reserve('p', self.request), [a])
        self.assertEqual(store.list('another'), [])
        self.assertEqual(store.list('p')[0]['key'], a)
        with self.assertRaises(ValueError):
            store.reserve('p', {**self.request, 'jobs':[dict(self.request['jobs'][0], task='Different')]})

    async def test_receipt_not_latest_chat_and_idempotent_wake(self):
        from contextlib import asynccontextmanager
        self.assertTrue(hasattr(lw, 'Coordinator'))
        calls = []
        class Fixture:
            async def rpc(self, method, **params):
                calls.append((method, params))
                if method == 'session.create':
                    return {'session_id':'new', 'stored_session_id':'new', 'revision':1}
                if method == 'session.resume':
                    return {'session_id':params['session_id'],'stored_session_id':params['session_id'],
                            'pending':[], 'running':False, 'messages':[{'role':'assistant','text':'later chat'}]}
                if method == 'prompt.submit':
                    if params['session_id'] == 'p' and not getattr(self,'lost',False):
                        self.lost=True
                        raise OSError('interrupted')
                    return {'admission_id':'worker-turn', 'status':'queued'}
                if method == 'prompt.receipt':
                    return {'status':'terminal','admission_id':'worker-turn','outcome':'completed',
                            'result':{'final_response':'actual result'}}
                if method == 'session.mutate': return {}
                raise AssertionError(method)
        client=Fixture()
        @asynccontextmanager
        async def connect(peer):
            yield client
        peers=[dict(install='studio',profile='render',ssh='studio-host')]
        runner = lw.Coordinator(self.root, 'local', peers, connect)
        key, = runner.db.reserve('p',self.request)
        for _ in range(6):
            with runner.db.write() as db:
                db.execute('UPDATE work SET due=0 WHERE due IS NOT NULL')
            await runner.step(key)
        submits=[p for m,p in calls if m=='prompt.submit']
        self.assertEqual(len(submits),3)
        self.assertEqual(submits[-1],submits[-2])
        self.assertIn('actual result',submits[-1]['text'])
        self.assertNotIn('later chat',submits[-1]['text'])
        self.assertEqual(runner.db.due(),[])
        with self.assertRaises(ValueError):
            runner.manage('unrelated','build',1,'follow_up','Not authorized')
        runner.manage('p','build',1,'follow_up','Check it again')
        with self.assertRaises(ValueError):
            runner.manage('p','build',1,'follow_up','Duplicate')
        await runner.step(key)
        self.assertEqual([p['text'] for m,p in calls if m=='prompt.submit'][-1],'Check it again')
        self.assertEqual(len([m for m,p in calls if m=='session.create']),1)

    async def test_cancel_only_the_linked_admission(self):
        calls = []
        class Client:
            async def rpc(self, method, **params):
                calls.append((method, params))
                if method=='prompt.receipt':
                    return {'status':'started', 'admission_id':'original', 'execution_generation':9}
                return {}
        runner = lw.Coordinator(self.root, 'local', [], None)
        job = dict(state='stopping',key='test',stored='conversation',admission='original')
        await runner._advance(Client(),job)
        self.assertEqual(calls[-1],('prompt.cancel',dict(session_id='conversation',admission_id='original')))
        self.assertEqual(job['state'],'stop_requested')

    async def test_recheck_before_dispatch_after_waiting_for_a_gateway(self):
        from contextlib import asynccontextmanager
        for transition in ('stop','pause','unload','wake'):
            with self.subTest(transition=transition):
                sent=[]
                class Remote:
                    async def rpc(self,method,**params):
                        if method=='session.resume':
                            if transition=='stop':runner.manage('p','build',1,'stop')
                            elif transition=='unload':runner.stop.set()
                            else:runner.policy({'install':'studio','blocked':True})
                            return dict(session_id=params['session_id'],stored_session_id=params['session_id'])
                        if method=='prompt.submit':
                            sent.append(params['text']);return {'admission_id':'late'}
                        raise AssertionError(method)
                @asynccontextmanager
                async def connect(peer):yield Remote()
                peers=[dict(install='studio',profile='render',ssh='studio-host')]
                runner=lw.Coordinator(self.root/transition,'local',peers,connect)
                key,=runner.db.reserve('p',self.request)
                job,version=runner.db.claim(key)
                job.update(state='sending',stored='local-worker')
                if transition=='wake':job.update(state='returning',reply='Fixture reply',outcome='completed')
                runner.db.save(job,version)
                await runner.step(key)
                self.assertEqual(sent,[])
                stored=runner.db.list('p')[0]
                self.assertNotIn('wake',stored);self.assertNotIn('admission',stored)
                if transition=='stop':self.assertTrue(stored['stop'])

    async def test_followups_survive_days_and_many_turns_but_stop_on_unknown(self):
        runner = lw.Coordinator(self.root,'local',[],None)
        key, = runner.db.reserve('p',self.request)
        for fields in [dict(turn=17),dict(created=0),dict(outcome='unknown')]:
            job,version=runner.db.claim(key)
            job.update(state='delivered',stored='local-thread',turn=1,outcome='completed',created=lw.time.time())
            job.update(fields)
            runner.db.save(job,version)
            if job['outcome']=='unknown':
                with self.assertRaises(ValueError):
                    runner.manage('p','build',1,'follow_up','Do more')
            else:
                self.assertEqual(runner.manage('p','build',1,'follow_up','Do more'),'sending')

    async def test_guard_against_busy_parent_and_late_writes(self):
        for field in ('running','pending','pending_submissions','queue_held','prompts','open_requests'):
            self.assertFalse(lw.ready({field:True}),field)
        db=lw.Ledger(self.root)
        key, = db.reserve('p',self.request)
        first,v=db.claim(key)
        self.assertIsNone(db.claim(key))
        db.save(first,v)
        current,next_v=db.claim(key)
        current['state']='delivered'
        db.save(current,next_v,None)
        db.save(first,v,0)
        self.assertEqual(db.due(),[])
        self.assertEqual(db.list('p')[0]['state'],'delivered')

    async def test_ssh_urls_are_loopback_only(self):
        from transport import loopback
        self.assertEqual(loopback('ws://127.0.0.1:8080/api/ws').port,8080)
        for bad in ['ws://remote:8080/api/ws','ws://127.0.0.1:8080/api/ws?token=bogus',
                    'ws://localhost:98/not-a-gateway','ws://example@localhost:80/api/ws']:
            with self.assertRaises(ValueError):
                loopback(bad)

    async def test_peer_pins_and_authority_fields(self):
        self.assertIn('lw', globals())
        peers = [dict(install='studio', profile='render', ssh='studio-host')]
        lw.validate(self.request, peers)
        for extra in [dict(profile='default'), dict(install='new'), dict(ssh='elsewhere'),
                      dict(task=''), dict(yolo=True), dict(session_id='mine')]:
            with self.assertRaises(ValueError):
                lw.validate({**self.request, 'jobs':[dict(self.request['jobs'][0], **extra)]}, peers)
        for bad in [dict(ssh='-oProxyCommand=bad'), dict(ssh='machine; extra'), dict(profile='../../admin')]:
            with self.assertRaises(ValueError):
                lw.peer_config([dict(peers[0], **bad)])


    async def test_direct_ack_recovered_while_exact_prompt_is_still_running(self):
        runner = lw.Coordinator(self.root, 'local', [], None)
        job = dict(state='sending',key='test',stored='local-thread',profile='render',turn=2,task='Review again')
        item = dict(input_id='lw-test-2',ref={'session_id':'local-thread'},status='started',
                    admission_id='a2',text='Review again')
        class Busy:
            async def rpc(self,method,**params):
                if method!='session.resume':raise AssertionError(method)
                return {'session_id':'local-thread','stored_session_id':'local-thread','running':True,
                        'prompts':[{'kind':'approval'}], 'pending':[item]}
        item['text']='Different'
        with self.assertRaises(ValueError):await runner._advance(Busy(),job)
        self.assertEqual(job['state'],'sending')
        item['text']='Review again'
        await runner._advance(Busy(),job)
        self.assertEqual((job['state'],job['admission']),('running','a2'))
        self.assertNotIn('task',job)

    async def test_direct_runtime_reports_the_worker_waiting_for_approval(self):
        runner = lw.Coordinator(self.root, 'local', [], None)
        job = dict(state='running',key='k',stored='local-remote',profile='render',turn=1,admission='a')
        class Worker:
            async def rpc(self,method,**params):
                if method=='prompt.receipt':return {'admission_id':'a','ref':{'session_id':'local-remote'},'status':'started','execution_generation':3}
                if method=='session.resume':return {'session_id':'local-remote','stored_session_id':'local-remote',
                    'execution_generation':3, 'prompts':[{'kind':'approval','command':'private'}]}
                raise AssertionError(method)
        await runner._advance(Worker(),job)
        self.assertEqual(job.get('progress'),'Needs you')
        self.assertNotIn('private',str(job))


    async def test_creation_checkpoints_before_the_first_direct_submission(self):
        calls=[]
        class Destination:
            async def rpc(self,method,**params):
                calls.append(method)
                if method=='session.create':return {'session_id':'local-a','stored_session_id':'local-a','revision':1}
                if method=='session.resume':return {'session_id':'local-a','stored_session_id':'local-a'}
                return {'admission_id':'too-soon'}
        runner = lw.Coordinator(self.root, 'local', [], None)
        job=dict(key='key',state='launching',title='Test',turn=1,task='Review again',profile='default')
        await runner._advance(Destination(),job)
        self.assertNotIn('prompt.submit',calls)
        self.assertEqual((job['state'],job['stored']),('sending','local-a'))

    async def test_direct_receiver_must_still_allow_the_exact_origin_before_new_work(self):
        runner=lw.Coordinator(self.root,'alpha',[],None)
        with runner.db.write() as db:
            from flow import remember
            remember(db,'local','endpoint',['alpha','default'])
        job=dict(key='key',state='launching',title='Test',turn=1,task='Review again',profile='render',
                 needs_receiver=True,install='studio',parent='local-chat',parent_install='alpha',protocol=2,grant='d'*64)
        calls=[]
        class Destination:
            permitted=False
            async def rpc(self,method,**params):
                calls.append(method)
                if method=='plugin.hermes-linked-work.witness':
                    assert not params.get('create')
                    assert params['stamp']==dict(key='key',owner='alpha',owner_profile='default',parent='local-chat',
                                                 install='studio',target='render',digest='d'*64)
                    return {'ok':self.permitted}
                if method=='session.create':return {'session_id':'local-a','stored_session_id':'local-a','revision':1}
                if method=='session.resume':return {'session_id':'local-a','stored_session_id':'local-a'}
                if method=='prompt.submit':return {'admission_id':'r','ref':{'session_id':'local-a'}}
                if method=='session.mutate':return {}
                raise AssertionError(method)
        remote=Destination()
        with self.assertRaises(ValueError):await runner._advance(remote,job)
        self.assertNotIn('session.create',calls)
        remote.permitted=True;await runner._advance(remote,job)
        remote.permitted=False
        with self.assertRaises(ValueError):await runner._advance(remote,job)
        self.assertNotIn('prompt.submit',calls)
        remote.permitted=True;await runner._advance(remote,job)
        self.assertEqual(calls.count('prompt.submit'),1)

    async def test_recover_secondary_pending_form_and_reject_contradictory_evidence(self):
        receipt={'admission_id':'r','ref':{'session_id':'local-a'},'status':'started','input_id':'input','text':'Brief'}
        snap={'pending':[],'pending_submissions':[receipt]}
        self.assertEqual(lw.admitted(snap,'local-a','input','Brief'),receipt)
        snap['pending']=[dict(receipt)]
        self.assertEqual(lw.admitted(snap,'local-a','input','Brief'),receipt)
        snap['pending_submissions']=[dict(receipt,admission_id='other')]
        with self.assertRaises(ValueError):lw.admitted(snap,'local-a','input','Brief')

    async def test_direct_progress_uses_verified_checklist_counts_not_private_contents(self):
        runner=lw.Coordinator(self.root,'local',[],None)
        job=dict(state='running',key='k',stored='local-remote',profile='render',turn=1,admission='a')
        class Worker:
            generation=3
            async def rpc(self,method,**params):
                if method=='prompt.receipt':return {'admission_id':'a','ref':{'session_id':'local-remote'},'status':'started','execution_generation':3}
                if method=='session.resume':return {'session_id':'local-remote','stored_session_id':'local-remote',
                    'execution_generation':self.generation,'todo_state':{'todos':[{'status':'completed','content':'private'},
                        {'status':'in_progress','content':'private'},{'status':'cancelled','content':'private'}]}}
                raise AssertionError(method)
        agent=Worker()
        await runner._advance(agent,job)
        self.assertEqual(job.get('progress'),'Worker checklist · 1 of 2 complete')
        self.assertNotIn('private',str(job))
        agent.generation=4
        await runner._advance(agent,job);self.assertEqual(job['progress'],'Working')

    async def test_stop_after_lost_direct_ack_tracks_actual_admission_even_if_completed(self):
        runner=lw.Coordinator(self.root,'alpha',[],None)
        class Worker:
            async def rpc(self,method,**params):
                if method=='session.resume':return {'session_id':'local-a','stored_session_id':'local-a'}
                if method=='prompt.cancel':
                    assert params['input_id']=='lw-test-1'
                    return response
                if method=='prompt.receipt':return {**response,'result':{'final_response':'Work finished'}}
                raise AssertionError(method)
        template=dict(state='sending',key='test',stored='local-a',turn=1,task='Work',stop=True)
        response=dict(ref={'session_id':'other'},status='terminal',admission_id='r',outcome='completed')
        with self.assertRaises(ValueError):await runner._advance(Worker(),dict(template))
        response['ref']['session_id']='local-a'
        job=dict(template);await runner._advance(Worker(),job)
        self.assertEqual(job.get('admission'),'r')
        await runner._advance(Worker(),job)
        self.assertEqual((job['state'],job['reply'],job['outcome']),('returning','Work finished','completed'))
        response.update(admission_id='',outcome='cancelled')
        job=dict(template);await runner._advance(Worker(),job)
        self.assertEqual((job['state'],job['outcome']),('cancelled','cancelled'))

    async def test_lost_wake_ack_can_recover_while_the_parent_runs(self):
        from contextlib import asynccontextmanager
        class Parent:
            pending=[]
            async def rpc(self,method,**params):
                if method=='session.resume':return {'session_id':'local-main','stored_session_id':'local-main',
                    'pending':self.pending,'running':bool(self.pending)}
                if method=='prompt.submit':
                    if self.pending:raise AssertionError('Do not resend')
                    self.pending.append({'input_id':params['submission_id'],'text':params['text'],'status':'started',
                      'admission_id':'wake1','ref':{'session_id':'local-main'}})
                    raise OSError('lost')
                raise AssertionError(method)
        parent=Parent()
        @asynccontextmanager
        async def connect(peer):yield parent
        runner=lw.Coordinator(self.root,'local',[],connect)
        job=dict(state='returning',key='test',parent='local-main',turn=1,profile='default',batch='one',
                 slot=1,outcome='completed',reply='Done',result='f'*64,result_skipped=3,
                 return_notice='Returned for review; not applied automatically.')
        with self.assertRaises(OSError):await runner._wake(job)
        self.assertIn('Skipped 3',parent.pending[0]['text'])
        # A user can review and apply before a busy parent accepts this wake.
        self.assertNotIn('NOT applied',parent.pending[0]['text'])
        self.assertIn('not applied automatically',parent.pending[0]['text'])
        self.assertNotIn(job['result'],parent.pending[0]['text'])
        await runner._wake(job)
        self.assertEqual(job['state'],'delivered');self.assertEqual(job['wake'],'wake1')
        # A pre-upgrade pending wake must keep the original payload for exact admission recovery.
        earlier=parent.pending[0]
        earlier['text']=earlier['text'].replace(job['return_notice'],'Returned for user review, NOT applied to the project.')
        job.update(state='returning',reply='Done');job.pop('return_notice');job.pop('wake')
        await runner._wake(job)
        self.assertEqual(job['wake'],'wake1')
