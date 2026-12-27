import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from coordinator import Coordinator
from packets import BLOCK

if importlib.util.find_spec('exchange'):
    from exchange import Exchange
else:
    Exchange=None


class ExchangeCase(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(Exchange,'Project handoff RPCs not implemented')
        box=tempfile.TemporaryDirectory();self.addCleanup(box.cleanup)
        self.root=Path(box.name)
        self.owner=Coordinator(self.root/'a','alpha',[],None)
        self.worker=Coordinator(self.root/'b','beta',[],None)
        self.project=self.root/'game';self.project.mkdir()
        self.sid='local-home';self.remote='local-away'
        self.payload=os.urandom(BLOCK*3+33)
        (self.project/'level.bin').write_bytes(self.payload)
        (self.project/'local.txt').write_text('not on the worker')
        for i in range(13):(self.project/('note'+str(i))).write_text('Small file '+str(i))
        self.here=Exchange(self.owner,'default',lambda sid:self.project)
        self.there=Exchange(self.worker,'tester',lambda sid:self.workspace)
        self.ticket=self.here.handle(self.sid,{'action':'scan'})
        self.assertEqual(self.ticket['count'],15)
        self.base=self.here.handle(self.sid,{'action':'freeze','review':self.ticket['review'],'exclude':['local.txt']})['ref']
        self.workspace_spec=dict(snapshot=self.base,strategy='snapshot')
        self.job=dict(install='beta',profile='tester',via='relay',title='Work',task='Do it',needs_receiver=True,grant='d'*64,workspace=self.workspace_spec)
        self.row=self.owner.begin(self.sid,dict(parent_install='alpha',jobs=[self.job],digest='a'*64,batch='one'))[0]
        self.key=self.row['key']
        self.stamp={'key':self.key,'owner':'alpha','owner_profile':'default','parent':self.sid,'install':'beta','target':'tester','digest':'d'*64}
        self.worker.witness(self.stamp,'tester',True)
        self.there.handle(None,dict(action='authorize',stamp=self.stamp,workspace=self.workspace_spec))
        self.owner.activate(self.sid,'one','a'*64)

    def send(self,direction='send',partial=False,turn=1):
        replies=[]
        def request(side,action,**kw):
            args={'action':action,'side':side,'direction':direction,'key':self.key,'turn':turn,**kw}
            if side=='origin':return self.here.handle(self.sid,args)
            return self.there.handle(self.remote if direction=='return' else None,{**args,'stamp':self.stamp})
        source,dest=('origin','worker') if direction=='send' else ('worker','origin')
        head=request(source,'describe')
        descriptor=dict(ref=head['ref'],length=head['length'])
        state=request(dest,'receive',**descriptor)
        for n in state['pages']:
            part=request(source,'page',index=n)
            request(dest,'page_put',index=n,blob=part['blob'],**descriptor)
        request(dest,'commit_manifest',**descriptor)
        missing=request(dest,'missing',offset=0,**descriptor)
        for batch in missing['batches']:
            packet=request(source,'read',hashes=batch)
            request(dest,'put',hashes=batch,blob=packet['blob'],**descriptor)
            replies+=batch
            if partial:return replies
        done=request(dest,'materialize',**descriptor)
        return replies,done

    def test_same_project_rebinds_after_device_renumbering_but_not_folder_replacement(self):
        import exchange
        from packets import identity
        handle=self.here.entry('source',self.sid,self.base)
        saved=exchange.read_json(handle)
        self.assertIn('volume',saved)
        old=saved['root'][:]
        old[0]+=123
        saved['root']=old
        exchange.atomic(handle,exchange.canonical(saved))
        fresh=Exchange(self.owner,'default',lambda _:self.project)
        fresh.snapshot(self.sid,'freeze',dict(review=self.ticket['review'],exclude=['local.txt']))
        current=exchange.read_json(handle)
        self.assertEqual(current['root'],identity(self.project.stat()))
        saved['volume']='unrelated-volume'
        exchange.atomic(handle,exchange.canonical(saved))
        with self.assertRaises(ValueError):
            fresh.snapshot(self.sid,'freeze',dict(review=self.ticket['review'],exclude=['local.txt']))
        saved['volume']=current['volume'];saved['root'][1]+=1
        exchange.atomic(handle,exchange.canonical(saved))
        with self.assertRaises(ValueError):
            fresh.snapshot(self.sid,'freeze',dict(review=self.ticket['review'],exclude=['local.txt']))

    def test_space_for_git_and_worktree_checked_before_transferring_the_first_block(self):
        from packets import MARGIN
        with patch('packets.free_space',return_value=MARGIN+len(self.payload)*2),self.assertRaisesRegex(ValueError,'space'):
            self.send(partial=True)
        self.assertEqual(len(self.there.store.missing(self.base)),len(self.there.store.sizes(self.base)))

    def test_lost_activation_only_recovers_exact_already_recorded_file_consent(self):
        query=dict(action='covered',stamp=self.stamp,workspace=self.workspace_spec)
        self.assertTrue(self.there.handle(None,query)['ok'])
        self.assertFalse(self.there.handle(None,{**query,'workspace':dict(strategy='snapshot',snapshot='f'*64)})['ok'])
        record=self.there.entry('grant', self.stamp)
        record.unlink()
        self.assertFalse(self.there.handle(None,query)['ok'])
        self.assertFalse(record.exists())

    def first_return(self,extra=False,*,deliver=True):
        from flow import job_in,store_job
        _,checkout=self.send();self.workspace=Path(checkout['cwd'])
        (self.workspace/'note0').write_text('v1\n')
        if extra:
            (self.workspace/'Saved').mkdir();(self.workspace/'Saved'/'cache').write_text('local')
            (self.workspace/'alias').symlink_to('note0')
        bound=dict(stored=self.remote,admission='receipt1',turn=1)
        self.worker.binding(self.stamp,'tester',bound)
        def report(**event):
            lease=self.owner.lease(self.sid,self.key,'client')
            self.owner.report(self.sid,dict(key=self.key,epoch=lease['epoch'],client='client',**bound,**event))
        report();_,head=self.send('return')
        details={}
        if extra:
            described=self.there.handle(self.remote,dict(action='describe',direction='return',side='worker',
                key=self.key,stamp=self.stamp,turn=1))
            self.assertEqual(described.get('skipped'),2)
            self.assertNotIn('alias',str(described));self.assertNotIn('Saved',str(described))
            details['result_skipped']=described['skipped']
        report(outcome='completed',reply='Done',result=head['ref'],**details)
        if not deliver:return dict(key=self.key,result=head['ref'])
        with self.owner.db.write() as db:
            job=job_in(db,self.sid,self.key);job.update(state='delivered',wake='wake1');store_job(db,job)
        return dict(key=self.key,result=head['ref'])

    def test_verified_files_can_be_reviewed_before_parent_wake_without_consuming_it(self):
        args=self.first_return(deliver=False)
        before=self.owner.index()[0]
        self.assertEqual(before['state'],'returning')
        self.assertEqual(before['result'],args['result'])
        data=self.here.handle(self.sid,dict(action='changes',**args))
        self.assertEqual(data['count'],1)
        self.assertIn('v1',self.here.handle(self.sid,dict(action='preview',path='note0',**args))['text'])
        self.assertEqual(self.owner.index()[0],before)

    def test_return_skip_count_excludes_git_control_file_and_never_discloses_names(self):
        args=self.first_return(extra=True)
        data=self.here.handle(self.sid,dict(action='changes',**args))
        self.assertEqual(data['skipped'],2);self.assertEqual(data['count'],1)
        self.assertNotIn('alias',str(data));self.assertNotIn('Saved',str(data))
        self.owner.manage(self.sid,'one',1,'follow_up','Please revise')
        self.assertNotIn('result_skipped',self.owner.index()[0])
        self.assertEqual(self.here.handle(self.sid,dict(action='changes',**args))['skipped'],2)

    def test_removed_review_copy_cannot_break_inline_review_and_can_be_recreated(self):
        import shutil
        args=self.first_return()
        def here(action,**extra):return self.here.handle(self.sid,dict(action=action,**args,**extra))
        first=here('review_copy');folder=Path(first['cwd']).parent
        shutil.rmtree(folder)
        changes=here('changes');self.assertEqual(changes['count'],1)
        self.assertIsNone(changes['cwd']);self.assertIsNone(changes['patch'])
        self.assertEqual(here('apply',approval=changes['approval'])['applied'],1)
        self.assertEqual((self.project/'note0').read_text(),'v1\n')
        recreated=here('review_copy');self.assertNotEqual(first['cwd'],recreated['cwd'])
        self.assertEqual(recreated['commit'],first['commit']);self.assertTrue(Path(recreated['patch']).is_file())

    def test_vanished_worker_folder_is_a_terminal_file_problem_not_a_retry_loop(self):
        _,checkout=self.send();self.workspace=Path(checkout['cwd'])
        self.worker.binding(self.stamp,'tester',dict(stored=self.remote,admission='receipt1',turn=1))
        self.workspace.rename(self.workspace.with_name('offline'))
        with self.assertRaisesRegex(ValueError,'Workspace moved'):
            self.there.handle(self.remote,dict(action='describe',direction='return',side='worker',
                key=self.key,stamp=self.stamp,turn=1))
        self.assertFalse(self.workspace.exists())

    def test_interrupted_follow_up_keeps_the_last_verified_return_reviewable(self):
        args=self.first_return()
        self.owner.manage(self.sid,'one',1,'follow_up','Please revise')
        self.owner.manage(self.sid,'one',1,'stop')
        lease=self.owner.lease(self.sid,self.key,'client')
        self.owner.report(self.sid,dict(key=self.key,epoch=lease['epoch'],client='client',turn=2,cancelled=True))
        row=self.owner.index()[0]
        self.assertEqual(row['state'],'cancelled');self.assertNotIn('result',row)
        self.assertEqual(row.get('previous_result'),dict(turn=1,ref=args['result']))
        self.assertNotIn('result',self.owner.db.list(self.sid)[0])
        data=self.here.handle(self.sid,dict(action='changes',**args))
        self.assertEqual(self.here.handle(self.sid,dict(action='apply',approval=data['approval'],**args))['applied'],1)
        self.assertEqual((self.project/'note0').read_text(),'v1\n')
        with self.assertRaises(ValueError):self.here.handle('local-else',dict(action='changes',**args))

    def test_two_returns_from_same_worker_compare_with_last_local_apply_across_remounts(self):
        import exchange
        from flow import job_in,store_job
        from packets import identity
        # A persisted record can outlive a mount number, never a new directory.
        def renumber(path):
            record=exchange.read_json(path)
            self.assertTrue(record.get('volume'))
            record['identity'][0]+=200
            exchange.atomic(path,exchange.canonical(record))
        def commit(turn):
            bound=dict(stored=self.remote,admission='admission-'+str(turn),turn=turn)
            self.worker.binding(self.stamp,'tester',bound)
            def report(**event):
                epoch=self.owner.lease(self.sid,self.key,'client')['epoch']
                self.owner.report(self.sid,dict(key=self.key,epoch=epoch,client='client',**bound,**event))
            report()
            _,head=self.send('return',turn=turn)
            report(outcome='completed',reply='Done',result=head['ref'])
            with self.owner.db.write() as db:
                stored=job_in(db,self.sid,self.key)
                stored.update(state='delivered',wake='wake-'+str(turn));store_job(db,stored)
            return dict(action='changes',key=self.key,result=head['ref'])
        def local(query,**params):return self.here.handle(self.sid,{**query,**params})
        storage=self.root/'Storage';storage.mkdir(mode=0o700)
        self.there.work.set_root(storage)
        renumber(self.there.work.state/'location')
        _,checkout=self.send();self.workspace=Path(checkout['cwd'])
        renumber(self.there.work.state/self.key)
        self.there=Exchange(self.worker,'tester',lambda sid:self.workspace)
        (self.workspace/'note0').write_text('v1\n')
        (self.workspace/'extra').write_text('created in first turn\n')
        one=commit(1)
        local(one,action='review_copy')
        renumber(self.here.work.state/(self.key+'-'+one['result']))
        review=local(one);self.assertEqual(review['count'],2)
        self.assertEqual(local(one,action='apply',approval=review['approval'])['applied'],2)
        self.assertTrue(local(one)['integrated'])
        self.assertEqual(local(one,action='apply',approval=review['approval'])['applied'],0)
        renumber(next(self.here.work.state.glob(self.key+'.applied-*')))
        self.here=Exchange(self.owner,'default',lambda _:self.project)
        self.owner.manage(self.sid,'one',1,'follow_up','Please revise')
        (self.workspace/'note0').write_text('v2\n');(self.workspace/'extra').unlink()
        two=commit(2)
        with self.assertRaises(ValueError):local(one,action='apply',approval=review['approval'])
        review=local(two)
        self.assertEqual(review['conflicts'],0)
        self.assertEqual([(r['path'],r['change']) for r in review['files']],[('extra','delete'),('note0','modify')])
        self.assertIn('-v1',local(two,action='preview',path='note0')['text'])
        self.assertIn('-created in first turn',local(two,action='preview',path='extra')['text'])
        self.assertEqual(local(two,action='apply',approval=review['approval'])['applied'],2)
        self.assertFalse((self.project/'extra').exists())
        self.assertEqual((self.project/'note0').read_text(),'v2\n')
        self.assertEqual((self.project/'local.txt').read_text(),'not on the worker')
        saved=exchange.read_json(self.there.work.state/self.key)
        saved['volume']='other-volume';saved['identity']=identity(self.workspace.stat())
        exchange.atomic(self.there.work.state/self.key,exchange.canonical(saved))
        with self.assertRaisesRegex(ValueError,'Workspace moved'):self.there.work.checkout(self.key,self.base)

    def test_return_and_inline_review_do_not_duplicate_the_project(self):
        from packets import MARGIN, git
        _,checkout=self.send();self.workspace=Path(checkout['cwd'])
        (self.workspace/'note0').write_text('small edit')
        binding=dict(stored=self.remote,admission='receipt',turn=1)
        self.worker.binding(self.stamp,'tester',binding)
        def report(**data):
            lease=self.owner.lease(self.sid,self.key,'client')
            self.owner.report(self.sid,dict(key=self.key,epoch=lease['epoch'],client='client',**binding,**data))
        report()
        # There is enough room to verify and apply the one changed block, not
        # for another copy of the large binary or a permanent Git checkout.
        with patch('packets.free_space',return_value=MARGIN+500000):
            blocks,returned=self.send('return')
            self.assertEqual(len(blocks),1)
            ref=returned['ref'];report(outcome='completed',reply='Done',result=ref)
            query=dict(key=self.key,result=ref)
            def local(action,**fields):return self.here.handle(self.sid,dict(query,action=action,**fields))
            review=local('changes')
            self.assertEqual(returned['commit'],review['commit'])
            self.assertFalse(review.get('cwd'));self.assertFalse(review.get('patch'))
            self.assertIn('+small edit',local('preview',path='note0')['text'])
            with self.assertRaisesRegex(ValueError,'space'):local('review_copy')
            self.assertEqual(local('apply',approval=review['approval'])['applied'],1)
            self.assertEqual((self.project/'note0').read_text(),'small edit')
        self.assertFalse(list(self.here.store.root.rglob('objects')))
        with self.assertRaises(ValueError):
            self.here.handle('local-unrelated',dict(query,action='review_copy'))
        with self.assertRaises(ValueError):local('review_copy',path=str(self.project))
        copy=local('review_copy')
        self.assertEqual(local('review_copy'),copy)
        self.assertEqual(local('changes')['cwd'],copy['cwd'])
        self.assertEqual(git(copy['cwd'],'rev-parse','HEAD').decode().strip(),returned['commit'])
        self.assertEqual((Path(copy['cwd'])/'level.bin').read_bytes(),self.payload)
        self.assertTrue(Path(copy['patch']).is_file())
        self.assertEqual(len(list(self.here.store.root.rglob('objects'))),1)

    def test_compact_verification_checks_commit_and_all_content_descriptors(self):
        _,checkout=self.send();self.workspace=Path(checkout['cwd'])
        (self.workspace/'note1').write_bytes((self.workspace/'note0').read_bytes())
        ref=self.there.work.collect(self.key,self.base,1)
        result=self.there.store.manifest(ref)
        self.assertTrue(hasattr(self.here.work,'verify_return'))
        def verify(files,commit):
            test=self.here.store.seal(files,base=self.base,commit=commit)
            return self.here.work.verify_return(self.key,self.base,test)
        self.assertEqual(verify(result['files'],result['commit']),result['commit'])
        with self.assertRaisesRegex(ValueError,'Return commit did not match'):
            verify(result['files'],'0'*40)
        # Two files may advertise the same full hash but reference different bytes.
        rows=[dict(r) for r in result['files']]
        files={r['path']:r for r in rows}
        files['note1']['chunks']=files['note2']['chunks']
        with self.assertRaisesRegex(ValueError,'Damaged file'):
            verify(rows,result['commit'])
        self.assertFalse(list(self.here.store.root.rglob('objects')))

    def test_missing_submodule_is_disclosed_and_must_be_explicitly_left_out(self):
        from packets import git
        git(self.project,'init','--quiet')
        git(self.project,'update-index','--add','--cacheinfo','160000,'+'1'*40+',libs/fonts')
        ticket=self.here.handle(self.sid,dict(action='scan'))
        self.assertEqual(ticket.get('submodules'),['libs/fonts'])
        self.assertEqual(ticket['submodule_count'],1)
        args=dict(action='freeze',review=ticket['review'],exclude=['local.txt'])
        for extra in ({},{'omit_submodules':False},{'omit_submodules':1}):
            with self.assertRaisesRegex(ValueError,'submodules'):
                self.here.handle(self.sid,{**args,**extra})
        saved=self.here.handle(self.sid,{**args,'omit_submodules':True})
        self.assertEqual(saved['count'],self.ticket['count']-1)
        self.assertNotIn('libs/fonts',str(self.here.store.manifest(saved['ref'])))

    def test_disconnect_resume_and_exact_result_apply(self):
        started=self.send(partial=True)
        self.assertTrue(started)
        self.there=Exchange(self.worker,'tester',lambda sid:self.workspace)
        resumed,done=self.send()
        self.assertFalse(set(started).intersection(resumed));self.assertEqual(len(started+resumed),17)
        self.workspace=Path(done['cwd'])
        self.assertFalse((self.workspace/'local.txt').exists())
        self.assertEqual((self.workspace/'level.bin').read_bytes(),self.payload)
        (self.workspace/'report.txt').write_text('Checks passed')
        admitted={'turn':1,'stored':self.remote,'admission':'ok'}
        self.worker.binding(self.stamp,'tester',admitted)
        def report(**extra):
            lease=self.owner.lease(self.sid,self.key,'client')
            self.owner.report(self.sid,dict(key=self.key,epoch=lease['epoch'],client='client',**admitted,**extra))
        report()
        results,done=self.send('return');self.assertEqual(len(results),1)
        self.assertFalse((self.project/'report.txt').exists())
        result=done['ref'];report(outcome='completed',reply='Done',result=result)
        request=dict(action='changes',key=self.key,result=result)
        review=self.here.handle(self.sid,request)
        self.assertEqual(len(review['files']),1)
        self.assertIn('Checks passed',self.here.handle(self.sid,dict(request,action='preview',path='report.txt'))['text'])
        with self.assertRaises(ValueError):
            self.here.handle(self.sid,dict(request,action='apply',approval='d'*64))
        outcome=self.here.handle(self.sid,dict(request,action='apply',approval=review['approval']))
        self.assertEqual(outcome['applied'],1)
        self.assertEqual((self.project/'report.txt').read_text(),'Checks passed')
        self.assertEqual((self.project/'local.txt').read_text(),'not on the worker')

    def test_no_root_or_manifest_substitution_and_no_cross_session_read(self):
        msg=dict(action='describe',direction='send',side='origin',key=self.key,turn=1)
        for arg in [dict(msg,root=str(self.project)),dict(msg,action='read',hashes=['b'*64]),dict(msg,turn=3)]:
            with self.assertRaises(ValueError):self.here.handle(self.sid,arg)
        with self.assertRaises(ValueError):self.here.handle('local-other',msg)
        with self.assertRaises(ValueError):self.here.handle('local-other',dict(action='freeze',review=self.ticket['review'],exclude=[]))
        with self.assertRaises(ValueError):self.there.handle(None,dict(msg,side='worker',action='receive',stamp=self.stamp,ref='b'*64,length=220))
        self.owner.policy({'install':'beta','blocked':True})
        with self.assertRaises(ValueError):self.here.handle(self.sid,msg)

    def test_corrupt_manifest_page_and_unsupported_git_sources_are_closed(self):
        with self.assertRaises(ValueError):
            self.there.handle(None,dict(action='authorize',stamp=self.stamp,workspace=dict(strategy='clone',snapshot=self.base,repository='file:///etc')))
        with self.assertRaises(ValueError):
            self.there.handle(None,dict(action='page_put',direction='send',side='worker',key=self.key,turn=1,stamp=self.stamp,ref=self.base,length=3,index=0,blob={'encoding':'raw','data':'AAAA'}))



    def test_worker_must_reconfirm_the_actual_terminal_before_the_first_submission(self):
        _,done=self.send()
        self.workspace=Path(done['cwd'])
        args=dict(action='verify_folder',key=self.key,stamp=self.stamp)
        self.assertEqual(self.there.handle(self.remote,args)['cwd'],str(self.workspace))
        original=self.workspace
        self.workspace=self.project
        with self.assertRaises(ValueError):self.there.handle(self.remote,args)
        self.workspace=original
        (self.there.work.state/self.key).unlink()
        with self.assertRaisesRegex(ValueError,'Workspace moved'):self.there.handle(self.remote,args)
        self.assertEqual(list(original.parent.parent.iterdir()),[original.parent])

    def test_long_operation_delivers_its_original_result_even_after_retention_interval(self):
        import exchange
        import threading
        entered=threading.Event();finish=threading.Event()
        calls=[]
        def action(sid,p):
            calls.append(1);entered.set();finish.wait(3)
            return {'ok':True}
        manager=exchange.Deferred(self.here)
        self.addCleanup(manager.close);self.addCleanup(finish.set)
        def request():return manager.call(self.sid,dict(action='apply',operation='long-operation'))
        with patch.object(self.here,'handle',action),patch('exchange.time.monotonic',return_value=0) as clock:
            self.assertTrue(request()['pending']);self.assertTrue(entered.wait(2))
            clock.return_value=900
            finish.set();next(iter(manager.tasks.values()))[1].result(timeout=3)
            self.assertEqual(request(),{'ok':True});self.assertEqual(len(calls),1)
            self.assertEqual(request(),{'ok':True});self.assertEqual(len(calls),1)

class FrozenFolder(unittest.TestCase):
    def test_require_the_session_backend_not_the_current_global_setting(self):
        import exchange
        self.assertTrue(hasattr(exchange,'checked_session_folder'))
        sid='local-chat'; cwd=Path.cwd(); profile='default'; home=cwd/'profile-test'
        info={'cwd':str(cwd),'profile_name':profile,'profile_id':str(home)}
        def legacy(h,s,path):
            self.assertEqual((h,s,path),(home,sid,cwd));return 'local'
        self.assertEqual(exchange.checked_session_folder(info,home,profile,sid,legacy),cwd)
        for change in [{'profile_id':str(cwd)}, {'profile_name':'tester'}, {'terminal_backend':'ssh'},
                       {'terminal_backend':'docker'}, {'cwd':'../etc'}]:
            with self.assertRaises(ValueError):
                exchange.checked_session_folder({**info,**change},home,profile,sid,legacy)
        with self.assertRaises(ValueError):
            exchange.checked_session_folder(info,home,profile,sid,lambda *a:None)
        self.assertEqual(exchange.checked_session_folder({**info,'terminal_backend':'local'},home,profile,sid,lambda *a:None),cwd)
