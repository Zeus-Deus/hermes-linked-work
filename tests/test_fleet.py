import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from coordinator import Coordinator


class FleetTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name)
        self.hub = Coordinator(self.home, 'owner', [], None)
        self.parent = 'local-main'
        self.job = {'install':'west', 'profile':'build', 'title':'Build', 'task':'Compile', 'via':'relay'}
        self.request = dict(batch='one', parent_install='owner', digest='c'*64, jobs=[self.job])

    def begin(self, n=1):
        self.assertTrue(hasattr(self.hub,'begin'), 'durable cross-client queue is missing')
        self.request['jobs']=[dict(self.job,title='Task '+str(i)) for i in range(n)]
        rows=self.hub.begin(self.parent,self.request)
        self.assertTrue(all(x['state']=='reserved' for x in rows))
        self.hub.activate(self.parent,'one','c'*64)
        self.key=rows[0]['key']
        return rows

    def test_batch_survives_reload_and_requires_exact_authorization(self):
        rows=self.begin(16)
        again=Coordinator(self.home,'owner',[],None)
        self.assertEqual(len(again.index()),16)
        self.assertNotIn('Compile',str(again.index()))
        self.assertNotIn('task',again.index()[0])
        self.assertEqual(again.begin(self.parent,self.request)[0]['key'],self.key)
        with self.assertRaises(ValueError):
            again.begin(self.parent,{**self.request,'digest':'b'*64})
        self.assertEqual(len({j['key'] for j in rows}),16)
        self.assertEqual(again.manage(self.parent,'one',14,'stop'),'cancelled')

    def test_one_relay_lease_and_stale_device_cannot_advance_renamed_routes(self):
        with patch('time.time',return_value=1000):
            self.begin()
            lease=self.hub.lease(self.parent,self.key,'client1')
            self.assertEqual(lease['task'],'Compile')
            self.assertEqual(self.hub.lease(self.parent,self.key,'client2'),None)
            with self.assertRaises(ValueError):
                self.hub.lease('local-foreign',self.key,'client1')
            with self.assertRaises(ValueError):
                self.hub.relay(self.parent,dict(key=self.key,turn=1,admission='wrong',stored='local-id'))
        new=self.hub.lease(self.parent,self.key,'client2')
        self.assertGreater(new['epoch'],lease['epoch'])
        evt=dict(key=self.key,turn=1,stored='local-worker',admission='receipt1')
        def dispatch(who, token, **extra):
            return self.hub.report(self.parent,dict(evt, client=who,epoch=token,**extra))
        with self.assertRaises(ValueError):
            dispatch('client1',lease['epoch'])
        dispatch('client2',new['epoch'],actual={'provider':'test','model':'m'})
        restored=Coordinator(self.home,'owner',[],None)
        self.assertEqual(restored.index()[0]['actual']['model'],'m')
        next_lease=restored.lease(self.parent,self.key,'client2')
        self.assertEqual(next_lease['admission'],'receipt1')
        with self.assertRaises(ValueError):
            dispatch('client2',next_lease['epoch'],admission='sibling',outcome='completed',reply='Wrong')
        dispatch('client2',next_lease['epoch'],outcome='completed',reply='Done')
        self.assertEqual(restored.db.due(),[self.key])
        with self.assertRaises(ValueError):
            dispatch('client2',next_lease['epoch'],outcome='completed',reply='Done')

    def test_block_applies_to_present_new_and_already_reserved_jobs(self):
        self.begin()
        self.hub.policy({'install':'west','blocked':True})
        with self.assertRaises(ValueError):
            self.hub.begin(self.parent,{**self.request,'batch':'two'})
        self.assertIsNone(self.hub.lease(self.parent,self.key,'client1'))
        self.assertEqual(self.hub.index()[0]['state'],'blocked')
        self.hub.policy({'install':'west','blocked':False})
        self.assertEqual(self.hub.lease(self.parent,self.key,'client1')['turn'],1)

    def test_capability_for_worker_is_bound_to_the_reviewed_authority_and_job(self):
        self.begin()
        worker=Coordinator(self.home/'other','west',[],None)
        stamp=dict(key=self.key,owner='owner',owner_profile='default',parent=self.parent,
                   install='west',target='build',digest='c'*64)
        self.assertFalse(worker.witness(stamp,'build'))
        self.assertTrue(worker.witness(stamp,'build',create=True))
        self.assertTrue(worker.witness(stamp,'build'))
        self.assertTrue(hasattr(worker,'binding'))
        binding={'stored':'local-test','turn':1,'admission':'r1'}
        worker.binding(stamp,'build',{'stored':'local-test'})
        worker.binding(stamp,'build',binding)
        self.assertEqual(worker.binding(stamp,'build'),binding)
        with self.assertRaises(ValueError):
            worker.binding(stamp,'build',dict(binding,stored='local-swapped'))
        with self.assertRaises(ValueError):
            worker.binding(stamp,'build',dict(binding,admission='r2'))
        with self.assertRaises(ValueError):
            worker.binding(stamp,'build',dict(binding,turn=3,admission='r3'))
        with self.assertRaises(ValueError):
            worker.witness(dict(stamp,parent='local-another'),'build',create=True)
        with self.assertRaises(ValueError):
            worker.witness(stamp,'another',create=True)
        # Also consult the receiving profile's policy for the coordinator,
        # even if it went offline before the operator revoked access here.
        worker.policy(dict(install='owner',target='default',blocked=True))
        with self.assertRaises(ValueError):worker.binding(stamp,'build')
        with self.assertRaises(ValueError):worker.witness(stamp,'build',create=True)
        worker.policy(dict(install='owner',target='default',blocked=False))
        self.assertEqual(worker.binding(stamp,'build'),binding)

    def test_inert_long_proposals_need_review_and_cannot_override_permissions(self):
        self.assertTrue(hasattr(self.hub,'propose'))
        tasks=[dict(machine='Studio',task='test '+str(i),profile='build') for i in range(13)]
        self.hub.propose(self.parent,'a',tasks)
        self.assertEqual(self.hub.proposal(self.parent,'a'),tasks)
        self.assertEqual(self.hub.proposal('local-other','a'),None)
        self.assertFalse(self.hub.index())
        with self.assertRaises(ValueError):
            self.hub.propose(self.parent,'a',[dict(tasks[0],task='changed')])
        with self.assertRaises(ValueError):
            self.hub.propose(self.parent,'b',[dict(tasks[0],yolo=True)])

    def test_workspace_explicit_strategy_and_metadata_only(self):
        w={'strategy':'clone','repository':'example/repo','snapshot':'b'*64}
        self.job.update(workspace=w,needs_receiver=True)
        self.begin()
        for change in [{'repository':'http://example.insecure/'},{'strategy':'snapshot'},{'source':'/some/path'}]:
            job={**self.job,'workspace':{**w,**change}}
            with self.assertRaises(ValueError):
                self.hub.begin(self.parent,{**self.request,'batch':'other','jobs':[job]})


    def test_return_problem_is_visible_and_retry_does_not_run_the_worker_or_wake_twice(self):
        self.job.update(workspace={'strategy':'snapshot','snapshot':'b'*64},needs_receiver=True)
        self.begin()
        def report(**details):
            lease=self.hub.lease(self.parent,self.key,'client')
            return self.hub.report(self.parent,dict(key=self.key,epoch=lease['epoch'],client='client',turn=1,
                stored='local-worker',admission='receipt1',**details))
        report()
        with self.assertRaises(ValueError):report(outcome='completed',reply='Done',file_issue='arbitrary text')
        row=report(outcome='completed',reply='Done',file_issue='unsafe')
        self.assertEqual(row['state'],'returning');self.assertEqual(row.get('file_issue'),'unsafe')
        with self.hub.db.write() as db:
            from flow import job_in,store_job
            job=job_in(db,self.parent,self.key);job.update(state='delivered',wake='parent-wake');job.pop('reply')
            store_job(db,job)
        with self.assertRaises(ValueError):self.hub.retry_files(self.parent,self.key,2)
        self.hub.retry_files(self.parent,self.key,1)
        self.assertEqual(self.hub.index()[0]['state'],'collecting')
        row=report(outcome='completed',reply='Done',result='d'*64)
        self.assertEqual(row['state'],'delivered');self.assertEqual(row['result'],'d'*64)
        self.assertNotIn('file_issue',row);self.assertEqual(row['turn'],1)
        self.assertNotIn('reply',self.hub.db.list(self.parent)[0]);self.assertEqual(self.hub.db.due(),[])
        self.assertIn('return_notice',self.hub.db.list(self.parent)[0])
        self.hub.manage(self.parent,'one',1,'follow_up','Another check')
        self.assertNotIn('result',self.hub.index()[0])
        self.assertNotIn('return_notice',self.hub.db.list(self.parent)[0])


    def test_international_briefs_allow_printing_spaces_but_not_bidirectional_or_control_text(self):
        from flow import plain
        for text in ('Corrige le bug\u00a0: x','東\u3000西','Review 5.45\u202fPM', 'Révision'):
            self.assertTrue(plain(text,200))
        for text in ('one\ntwo','no\u2067pe','a\ufeffb','a\u061cb','x\u2028y','a\ud800x','\u00a0'):
            self.assertFalse(plain(text,200))

    def test_paginated_index_is_not_truncated_by_legacy_rows(self):
        self.begin(7)
        with self.hub.db.write() as db:
            for i in range(6):
                db.execute('INSERT INTO work(key,parent,batch,slot,digest,data,due) VALUES(?,?,?,?,?,?,NULL)',
                           ('old'+str(i),'other','legacy',i,'digest','{}'))
        self.assertEqual(len(self.hub.index(size=4)),4)
        self.assertEqual(len(self.hub.index(offset=4,size=4)),3)


    def test_status_distinguishes_waiting_for_a_relay_and_recovers_on_a_new_heartbeat(self):
        with patch('time.time',return_value=1000):
            self.begin()
            self.assertNotIn('issue',self.hub.index()[0])
        with patch('time.time',return_value=1120):
            stale=self.hub.index()[0]
            self.assertIn('Desktop',stale.get('issue',''))
            lease=self.hub.lease(self.parent,self.key,'client')
            self.hub.report(self.parent,dict(key=self.key,epoch=lease['epoch'],client='client',turn=1,
                progress='Checking project files'))
            self.assertNotIn('issue',self.hub.index()[0])


    def test_reset_unstarted_review_refuses_late_activation_and_never_resets_a_live_assignment(self):
        rows=self.hub.begin(self.parent,self.request); keys=[r['key'] for r in rows]
        self.assertTrue(hasattr(self.hub,'reset_review'))
        for parent,stale in [('local-other',keys),(self.parent,['wrong'])]:
            with self.assertRaises(ValueError):self.hub.reset_review(parent,'one',stale)
        self.hub.reset_review(self.parent,'one',keys)
        self.assertFalse(self.hub.index());self.assertFalse(self.hub.db.due())
        new=self.hub.begin(self.parent,self.request)
        fresh=[r['key'] for r in new]
        self.assertNotEqual(keys,fresh)
        for old in [keys,None]:
            with self.assertRaises(ValueError):self.hub.activate(self.parent,'one','c'*64,old)
        self.hub.activate(self.parent,'one','c'*64,fresh)
        with self.assertRaises(ValueError):self.hub.reset_review(self.parent,'one',fresh)
        self.assertEqual(self.hub.index()[0]['state'],'sending')

    def test_partial_stop_before_activation_can_be_reviewed_again_but_cannot_resume_stale_approval(self):
        self.request['jobs']=[self.job,dict(self.job,title='Second')]
        rows=self.hub.begin(self.parent,self.request);keys=[j['key'] for j in rows]
        self.assertEqual(self.hub.manage(self.parent,'one',1,'stop'),'cancelled')
        with self.assertRaises(ValueError):self.hub.activate(self.parent,'one',self.request['digest'],keys)
        self.assertEqual([j['state'] for j in self.hub.index(self.parent,'one')],['cancelled','reserved'])
        self.assertEqual(self.hub.db.due(),[])
        self.assertTrue(self.hub.reset_review(self.parent,'one',keys)['ok'])
        next_rows=self.hub.begin(self.parent,self.request)
        self.assertTrue(set(keys).isdisjoint(r['key'] for r in next_rows))
        with self.assertRaises(ValueError):self.hub.activate(self.parent,'one',self.request['digest'],keys)
        fresh=[j['key'] for j in next_rows]
        self.hub.activate(self.parent,'one',self.request['digest'],fresh)
        self.hub.manage(self.parent,'one',1,'stop')
        with self.assertRaises(ValueError):self.hub.reset_review(self.parent,'one',fresh)

    def test_explicit_file_retry_after_stop_does_not_reopen_the_worker_or_recharge_the_model(self):
        from flow import job_in,store_job
        self.job.update(workspace={'strategy':'snapshot','snapshot':'b'*64},needs_receiver=True)
        self.begin()
        def report(**details):
            lease=self.hub.lease(self.parent,self.key,'client')
            return self.hub.report(self.parent,dict(key=self.key,epoch=lease['epoch'],client='client',turn=1,
                stored='local-worker',admission='receipt1',**details))
        report();self.hub.manage(self.parent,'one',1,'stop')
        report(outcome='completed',reply='Done',file_issue='stopped')
        with self.hub.db.write() as db:
            job=job_in(db,self.parent,self.key);job.update(state='delivered',wake='wake1');job.pop('reply')
            store_job(db,job)
        self.hub.retry_files(self.parent,self.key,1)
        self.assertTrue(self.hub.lease(self.parent,self.key,'client')['retry_return'])
        row=report(outcome='completed',reply='',result='a'*64)
        self.assertEqual((row['state'],row['turn'],row['result']),('delivered',1,'a'*64))
        self.assertEqual(self.hub.db.due(),[])
        with self.assertRaises(ValueError):self.hub.manage(self.parent,'one',1,'follow_up','Run again')

    def test_filtered_returns_expose_only_a_count_on_the_correct_turn(self):
        self.job.update(workspace={'strategy':'snapshot','snapshot':'b'*64},needs_receiver=True)
        self.begin()
        def report(**details):
            lease=self.hub.lease(self.parent,self.key,'client')
            return self.hub.report(self.parent,dict(key=self.key,epoch=lease['epoch'],client='client',turn=1,
                stored='local-worker',admission='receipt1',**details))
        report()
        for bad in [-1,False,'skipped private names',1.25,10**40]:
            with self.assertRaises(ValueError):report(outcome='completed',reply='Done',result='d'*64,result_skipped=bad)
        with self.assertRaises(ValueError):report(outcome='completed',reply='Done',result_skipped=5)
        row=report(outcome='completed',reply='Done',result='d'*64,result_skipped=3)
        self.assertEqual(row['result_skipped'],3)
        self.assertEqual(self.hub.index()[0]['result_skipped'],3)
        self.assertIn('not applied automatically',self.hub.db.list(self.parent)[0].get('return_notice',''))
        self.assertNotIn('return_notice',row)


    def test_terminal_model_drift_is_flagged_and_does_not_authorize_another_paid_turn(self):
        from flow import job_in,store_job
        self.job.update(pick={'provider':'hub','model':'route/one','reasoning':'high'})
        self.begin()
        def report(**extra):
            lease=self.hub.lease(self.parent,self.key,'client')
            return self.hub.report(self.parent,dict(key=self.key,epoch=lease['epoch'],client='client',turn=1,
                stored='local-worker',admission='receipt1',**extra))
        report(actual={'provider':'custom:hub','model':'route/one','reasoning':'high'})
        row=report(reply='Completed on another model',outcome='completed',used={'provider':'other','model':'route/two'})
        self.assertTrue(row['route_changed']);self.assertEqual(row['actual']['model'],'route/two')
        self.assertNotIn('reasoning',row['actual'])
        with self.hub.db.write() as db:
            job=job_in(db,self.parent,self.key);job.update(state='delivered',wake='parent-wake');store_job(db,job)
        with self.assertRaises(ValueError):self.hub.manage(self.parent,'one',1,'follow_up','Do more')
        with self.hub.db.write() as db:
            job=job_in(db,self.parent,self.key);job['pick']={};store_job(db,job)
        with self.assertRaises(ValueError):self.hub.manage(self.parent,'one',1,'follow_up','Do more')

    def test_result_provider_alias_and_blank_fields_do_not_masquerade_as_fallback(self):
        import flow
        self.assertTrue(hasattr(flow,'record_route'))
        for name in ['hub','custom:hub','custom',None,'']:
            job={'actual':{'provider':'custom:hub','model':'one','reasoning':'high'}}
            flow.record_route(job,{'provider':name,'model':'one'})
            self.assertFalse(job.get('route_changed'));self.assertEqual(job['actual']['reasoning'],'high')
        job={'actual':{'provider':'p','model':'one'}}
        flow.record_route(job,{'model':'https://example.invalid/path','provider':'https://hidden','other':'private'})
        self.assertEqual(job,{'actual':{'provider':'p','model':'one'}})


    def test_generic_custom_adapter_is_not_evidence_a_profile_default_was_replaced(self):
        import flow
        job={'pick':{},'actual':{'provider':'lab','model':'demo'}}
        flow.record_route(job,{'provider':'custom','model':'demo'})
        self.assertNotIn('route_changed',job)
        self.assertEqual(job['actual'],{'provider':'lab','model':'demo'})
        flow.record_route(job,{'provider':'custom','model':'different'})
        self.assertTrue(job['route_changed']);self.assertEqual(job['actual']['model'],'different')
        pinned={'pick':{'provider':'native','model':'m'},'actual':{'provider':'native','model':'m'}}
        flow.record_route(pinned,{'provider':'different','model':'m'})
        self.assertTrue(pinned['route_changed'])
