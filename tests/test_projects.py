import errno
import stat
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import importlib.util
import os
import subprocess
import uuid
from packets import git, MARGIN

if importlib.util.find_spec('projects'):
    import projects
else:
    projects=None


class ProjectCase(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(projects,'No project manager')
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.path=Path(temp.name)
        self.owner=projects.Workspaces(self.path/'owner')
        self.worker=projects.Workspaces(self.path/'worker')
        self.source=self.path/'source';self.source.mkdir()
        self.job=uuid.uuid4().hex
        (self.source/'main.txt').write_text('first\n')
        (self.source/'note.txt').write_text('to remove\n')
        git(self.source,'init','--quiet')
        git(self.source,'add','.')
        git(self.source,'-c','user.name=Tester','-c','user.email=test@example.invalid','commit','-m','Initial')
        (self.source/'main.txt').write_text('staged\n');git(self.source,'add','main.txt')
        (self.source/'main.txt').write_text('staged & dirty\n')
        (self.source/'untracked.txt').write_text('also dirty\n')
        (self.source/'private.txt').write_text('not reviewed\n')
        (self.source/'.gitignore').write_text('ignored\nartifacts/\n')
        (self.source/'ignored').write_text('ignored')
        self.review=self.owner.store.scan(self.source)
        self.base=self.owner.store.freeze(self.source,self.review,exclude=['private.txt'])
        self.deliver(self.owner.store,self.worker.store,self.base)

    def deliver(self,a,b,ref):
        b.import_manifest(ref,a.data(ref))
        for h in b.missing(ref):b.put(ref,h,a.read(ref,h))

    def returned(self,turn):
        result=self.worker.collect(self.job,self.base,turn)
        self.deliver(self.worker.store,self.owner.store,result)
        return result

    def test_follow_up_deletes_prior_addition_and_can_revert_to_original(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('first turn\n');(work/'tmp.txt').write_text('temporary\n')
        one=self.returned(1)
        args=(self.source,self.base,one)
        approval=self.owner.diff(*args,job=self.job)['approval']
        self.assertEqual(self.owner.apply(*args,approval,job=self.job)['applied'],2)
        self.owner=projects.Workspaces(self.path/'owner')
        (work/'tmp.txt').unlink();(work/'main.txt').write_text('next turn\n')
        two=self.returned(2)
        args=(self.source,self.base,two)
        review=self.owner.diff(*args,job=self.job)
        self.assertEqual([(r['path'],r['change'],r['status']) for r in review['files']],
                         [('main.txt','modify','clean'),('tmp.txt','delete','clean')])
        self.assertIn('-temporary',self.owner.preview(self.base,two,'tmp.txt',job=self.job,root=self.source))
        self.assertIn('-first turn',self.owner.preview(self.base,two,'main.txt',job=self.job,root=self.source))
        self.assertEqual(self.owner.apply(*args,review['approval'],job=self.job)['applied'],2)
        self.assertEqual(self.owner.apply(*args,review['approval'],job=self.job)['applied'],0)
        self.assertFalse((self.source/'tmp.txt').exists())
        (work/'main.txt').write_text('staged & dirty\n')
        args=(self.source,self.base,self.returned(3))
        approval=self.owner.diff(*args,job=self.job)['approval']
        self.assertEqual(self.owner.apply(*args,approval,job=self.job)['applied'],1)
        self.assertEqual((self.source/'main.txt').read_text(),'staged & dirty\n')

    def test_follow_up_bound_to_job_base_and_root_not_latest_review(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('one');one=self.returned(1)
        (work/'main.txt').write_text('two');two=self.returned(2)
        args=(self.source,self.base,two)
        stale=self.owner.diff(*args,job=self.job)['approval']
        first=(self.source,self.base,one)
        approval=self.owner.diff(*first,job=self.job)['approval']
        self.owner.apply(*first,approval,job=self.job)
        self.owner.review(self.job,self.base,two)
        self.assertEqual(self.owner.diff(*args)['conflicts'],['main.txt'])
        self.assertEqual(self.owner.diff(*args,job=uuid.uuid4().hex)['conflicts'],['main.txt'])
        other=self.path/'other';other.mkdir();(other/'main.txt').write_text('one')
        self.assertEqual(self.owner.diff(other,self.base,two,job=self.job)['conflicts'],['main.txt'])
        alt=self.owner.store.seal([r for r in self.owner.store.manifest(self.base)['files'] if r['path']=='main.txt'])
        self.deliver(self.owner.store,self.worker.store,alt)
        alt_job=uuid.uuid4().hex
        (self.worker.checkout(alt_job,alt)/'main.txt').write_text('two')
        alt_result=self.worker.collect(alt_job,alt,1);self.deliver(self.worker.store,self.owner.store,alt_result)
        self.assertIn('main.txt',self.owner.diff(self.source,alt,alt_result,job=self.job)['conflicts'])
        review=self.owner.diff(*args,job=self.job)
        self.assertNotEqual(review['approval'],stale)
        with self.assertRaises(ValueError):self.owner.apply(*args,stale,job=self.job)
        (self.source/'main.txt').write_text('concurrent edit')
        with self.assertRaises(ValueError):self.owner.apply(*args,review['approval'],job=self.job)
        self.assertEqual((self.source/'main.txt').read_text(),'concurrent edit')
        self.assertEqual(self.owner.diff(*args,job=self.job)['conflicts'],['main.txt'])
        self.source.rename(self.path/'original');other.rename(self.source)
        self.assertEqual(self.owner.diff(*args,job=self.job)['conflicts'],['main.txt'])

    def test_already_matching_result_needs_approval_to_advance_baseline(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'tmp.txt').write_text('temporary');one=self.returned(1)
        (work/'tmp.txt').unlink();two=self.returned(2)
        (self.source/'tmp.txt').write_text('temporary')
        args=(self.source,self.base,one)
        with self.assertRaises(ValueError):self.owner.apply(*args,'a'*64,job=self.job)
        self.assertFalse(self.owner.diff(self.source,self.base,two,job=self.job)['files'])
        approval=self.owner.diff(*args,job=self.job)['approval']
        self.assertEqual(self.owner.apply(*args,approval,job=self.job)['applied'],0)
        self.assertEqual(self.owner.diff(self.source,self.base,two,job=self.job)['files'][0]['change'],'delete')

    def test_follow_up_must_not_mistake_unsafe_prior_addition_for_deletion(self):
        work=self.worker.checkout(self.job,self.base)
        path=work/'added';path.write_text('first');self.returned(1)
        path.unlink();path.symlink_to(work/'main.txt')
        with self.assertRaisesRegex(ValueError,'Unreviewable'):self.worker.collect(self.job,self.base,2)

    def test_collect_retains_replayable_results_not_duplicate_repositories(self):
        work=self.worker.checkout(self.job,self.base)
        binary=work/'asset.bin';binary.write_bytes(os.urandom(projects.BLOCK+7))
        (work/'résumé').write_text('ok')
        original=git(work,'rev-parse','HEAD')
        with patch.object(self.worker.store,'materialize',wraps=self.worker.store.materialize) as materialize:
            one=self.returned(1)
            (work/'résumé').unlink();two=self.returned(2)
            self.assertEqual(materialize.call_count,0,'collect recopied the entire tree')
        self.assertEqual(list(self.worker.store.root.rglob('objects')),[work.parent/'git'/'objects'])
        self.assertEqual(git(work,'rev-parse','HEAD'),original)
        self.worker=projects.Workspaces(self.path/'worker')
        for turn,ref in enumerate((one,two),1):
            self.assertEqual(self.worker.collect(self.job,self.base,turn),ref)
            report=self.owner.review(self.job,self.base,ref)
            self.assertEqual(git(report['cwd'],'rev-parse','HEAD^'),original)
            self.assertEqual(git(report['cwd'],'show','HEAD:asset.bin'),binary.read_bytes())
            self.assertEqual((Path(report['cwd'])/'résumé').exists(),turn==1)

    def test_build_failures_leave_no_private_checkout_or_collect_repo(self):
        with patch.object(projects,'_worktree',side_effect=ValueError('failed')),self.assertRaises(ValueError):
            self.worker.checkout(self.job,self.base)
        self.assertFalse(list((self.worker.location()/'workers').iterdir()))
        work=self.worker.checkout(self.job,self.base)
        (work/'pending').write_text('not merged')
        with patch.object(projects,'_commit',side_effect=ValueError('failed')),self.assertRaises(ValueError):
            self.worker.collect(self.job,self.base,1)
        self.assertEqual(list(self.worker.store.root.rglob('objects')),[work.parent/'git'/'objects'])
        self.assertEqual((work/'pending').read_text(),'not merged')
        self.returned(1)

    def test_stranded_build_recovers_after_a_process_exit_without_sweeping_other_directories(self):
        import sys
        parent=self.worker.location()/'workers';parent.mkdir()
        sibling=parent/(self.job[:12]+'-unrelated');sibling.mkdir();(sibling/'note').write_text('keep')
        # A hard exit never invokes context-manager cleanup. No user's folder
        # is opened: both records and the checkout are underneath this test.
        code=('import projects,sys,os; from pathlib import Path; '
              'w=projects.Workspaces(Path(sys.argv[1])); '
              'projects._worktree=lambda *a: os._exit(37); w.checkout(*sys.argv[2:])')
        done=subprocess.run([sys.executable,'-c',code,str(self.path/'worker'),self.job,self.base],
                            cwd=Path(projects.__file__).parent,timeout=15,check=False)
        self.assertEqual(done.returncode,37)
        prior=[p for p in parent.iterdir() if p!=sibling]
        self.assertEqual(len(prior),1)
        checkout=self.worker.checkout(self.job,self.base)
        self.assertFalse(prior[0].exists())
        self.assertEqual((sibling/'note').read_text(),'keep')
        self.assertTrue((checkout/'main.txt').exists())

    def test_no_newline_diff_never_joins_the_removed_and_added_text(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('1.0');ref=self.returned(1)
        approval=self.owner.diff(self.source,self.base,ref,job=self.job)['approval']
        self.owner.apply(self.source,self.base,ref,approval,job=self.job)
        (work/'main.txt').write_text('2.0');next_ref=self.returned(2)
        preview=self.owner.preview(self.base,next_ref,'main.txt',job=self.job,root=self.source)
        self.assertIn('-1.0\n',preview);self.assertIn('+2.0\n',preview)
        self.assertEqual(preview.count('No newline at end of file'),2)

    def test_managed_storage_is_not_shared_again_inside_a_larger_project(self):
        outer=self.path/'other-project';outer.mkdir(mode=0o700)
        (outer/'normal.txt').write_text('selectable')
        self.worker.set_root(outer)
        checkout=self.worker.checkout(self.job,self.base)
        (checkout/'sensitive.txt').write_text('worker data')
        names=[row['path'] for row in self.owner.store.scan(outer)['files']]
        self.assertEqual(names,['normal.txt'])
        self.assertIn('sensitive.txt',[row['path'] for row in self.worker.store.scan(checkout,include_outputs=True)['files']])
        for root in (self.worker.location(),checkout.parent,checkout.parent/'git'/'objects'):
            with self.assertRaises(ValueError):self.owner.store.scan(root)

    def test_existing_unowned_workspace_name_is_not_claimed_or_hidden(self):
        outer=self.path/'other-project';outer.mkdir(mode=0o700)
        existing=outer/'Linked Work';existing.mkdir(mode=0o700)
        (existing/'notes').write_text('not a workspace')
        with self.assertRaisesRegex(ValueError,'different folder'):self.worker.set_root(outer)
        self.assertEqual(list(existing.iterdir()),[existing/'notes'])
        self.assertEqual(self.owner.store.scan(outer)['files'][0]['path'],'Linked Work/notes')

    def test_bare_repository_is_not_an_ordinary_asset_folder(self):
        parent=self.path/'game';parent.mkdir();(parent/'main').write_text('level')
        bare=parent/'upstream.git';bare.mkdir();git(bare,'init','--bare','--template=','--quiet')
        self.assertEqual([r['path'] for r in self.worker.store.scan(parent)['files']],['main'])
        with self.assertRaises(ValueError):self.worker.store.scan(bare)
        with self.assertRaises(ValueError):self.worker.store.scan(bare/'objects')

    def test_format_patch_timeout_is_sanitized_and_review_can_retry(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('ready');ref=self.returned(1)
        run=subprocess.run
        def timeout(command,**kwargs):
            if 'format-patch' in command:raise subprocess.TimeoutExpired(command,kwargs['timeout'])
            return run(command,**kwargs)
        with patch.object(subprocess,'run',side_effect=timeout),self.assertRaisesRegex(ValueError,'patch') as err:
            self.owner.review(self.job,self.base,ref)
        self.assertNotIn(str(self.path),str(err.exception))
        self.assertFalse(list((self.owner.location()/'reviews').iterdir()))
        record=self.owner.review(self.job,self.base,ref)
        self.assertTrue(Path(record['patch']).stat().st_size)

    def test_worktree_preflight_counts_both_git_and_project_bytes(self):
        payload=os.urandom(projects.BLOCK)
        (self.source/'large.bin').write_bytes(payload)
        ref=self.owner.store.freeze(self.source,self.owner.store.scan(self.source),exclude=['private.txt'])
        self.deliver(self.owner.store,self.worker.store,ref)
        with patch('packets.free_space',return_value=MARGIN+len(payload)+4096),self.assertRaisesRegex(ValueError,'space'):
            self.worker.checkout(self.job,ref)
        self.assertFalse(list(self.worker.location().rglob('objects')))

    def test_apply_preserves_local_permissions_despite_umask(self):
        main=self.source/'main.txt';main.chmod(0o755)
        base=self.owner.store.freeze(self.source,self.owner.store.scan(self.source),exclude=['private.txt'])
        self.deliver(self.owner.store,self.worker.store,base)
        work=self.worker.checkout(self.job,base)
        (work/'main.txt').write_text('new content')
        result=self.worker.collect(self.job,base,1);self.deliver(self.worker.store,self.owner.store,result)
        args=(self.source,base,result)
        approval=self.owner.diff(*args)['approval']
        mask=os.umask(0o077)
        try:self.owner.apply(*args,approval)
        finally:os.umask(mask)
        self.assertEqual(main.read_text(),'new content')
        self.assertEqual(stat.S_IMODE(main.stat().st_mode),0o755)

    def test_failed_marker_restores_deleted_file_mode_and_content(self):
        note=self.source/'note.txt';note.chmod(0o640)
        work=self.worker.checkout(self.job,self.base)
        (work/'note.txt').unlink();(work/'main.txt').write_text('updated')
        (work/'main.txt').chmod(0o700)
        args=(self.source,self.base,self.returned(1))
        approval=self.owner.diff(*args,job=self.job)['approval']
        with patch.object(projects,'atomic',side_effect=OSError('full')),self.assertRaises(OSError):
            self.owner.apply(*args,approval,job=self.job)
        self.assertEqual(note.read_text(),'to remove\n')
        self.assertEqual(stat.S_IMODE(note.stat().st_mode),0o640)
        self.assertEqual((self.source/'main.txt').read_text(),'staged & dirty\n')
        self.assertEqual(self.owner.diff(*args,job=self.job)['approval'],approval)

    def test_directory_sync_failure_rolls_back_published_file_and_new_directories(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'out').mkdir();(work/'out/new').write_text('added')
        args=(self.source,self.base,self.returned(1))
        approval=self.owner.diff(*args)['approval']
        sync=os.fsync
        def fail(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode) and (self.source/'out/new').exists():raise OSError('sync')
            sync(fd)
        with patch.object(os,'fsync',side_effect=fail),self.assertRaises(OSError):
            self.owner.apply(*args,approval)
        self.assertFalse((self.source/'out').exists())

    def test_interrupted_integration_still_undoes_published_changes(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('new content')
        args=(self.source,self.base,self.returned(1))
        approval=self.owner.diff(*args,job=self.job)['approval']
        with patch.object(projects,'atomic',side_effect=KeyboardInterrupt),self.assertRaises(KeyboardInterrupt):
            self.owner.apply(*args,approval,job=self.job)
        self.assertEqual((self.source/'main.txt').read_text(),'staged & dirty\n')
        self.assertEqual(self.owner.diff(*args,job=self.job)['approval'],approval)

    def test_interruption_after_marker_publication_keeps_completed_integration(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('new content')
        args=(self.source,self.base,self.returned(1))
        approval=self.owner.diff(*args,job=self.job)['approval']
        save=projects.atomic
        def interrupted(path,data):
            save(path,data)
            raise OSError('interrupted after rename')
        with patch.object(projects,'atomic',side_effect=interrupted),self.assertRaises(OSError):
            self.owner.apply(*args,approval,job=self.job)
        self.assertEqual((self.source/'main.txt').read_text(),'new content')
        self.assertEqual(self.owner.apply(*args,approval,job=self.job)['applied'],0)

    def test_no_hardlinks_fallback_never_overwrites_a_racing_addition(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'new').write_text('worker');target=self.source/'new'
        args=(self.source,self.base,self.returned(1))
        approval=self.owner.diff(*args)['approval']
        def race(*args,**kwargs):
            target.write_text('local')
            raise OSError(errno.EOPNOTSUPP,'no links')
        with patch.object(os,'link',side_effect=race),self.assertRaises(FileExistsError):
            self.owner.apply(*args,approval)
        self.assertEqual(target.read_text(),'local')
        target.unlink()
        with patch.object(os,'link',side_effect=OSError(errno.EPERM,'no links')):
            self.assertEqual(self.owner.apply(*args,approval)['applied'],1)
        self.assertEqual(target.read_text(),'worker')
        self.assertFalse(list(self.source.glob('.linked-work-*')))

    def test_no_hardlinks_fallback_does_not_leave_partial_file(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'new').write_text('worker');target=self.source/'new'
        args=(self.source,self.base,self.returned(1))
        approval=self.owner.diff(*args)['approval']
        sync=os.fsync
        def fail(fd):
            if target.exists() and os.path.samestat(target.stat(),os.fstat(fd)):raise OSError('full')
            sync(fd)
        with patch.object(os,'link',side_effect=OSError(errno.EOPNOTSUPP,'no links')),patch.object(os,'fsync',side_effect=fail):
            with self.assertRaisesRegex(OSError,'full'):self.owner.apply(*args,approval)
        self.assertFalse(target.exists())
        self.assertFalse(list(self.source.glob('.linked-work-*')))

    def test_isolated_git_worker_returns_reviewable_commit_binary_and_deletion_without_remote(self):
        before=[git(self.source,'rev-parse','HEAD'),git(self.source,'diff','--cached'),git(self.source,'diff')]
        work=self.worker.checkout(self.job,self.base)
        self.assertTrue((work/'.git').is_file())
        self.assertIn(str(work),git(work,'worktree','list','--porcelain').decode())
        self.assertEqual(git(work,'remote'),b'')
        self.assertEqual(git(work,'status','--porcelain'),b'')
        self.assertFalse((work/'private.txt').exists());self.assertFalse((work/'ignored').exists())
        self.assertEqual((work/'main.txt').read_text(),'staged & dirty\n')
        self.assertEqual(git(work,'rev-list','--count','HEAD').strip(),b'1')
        (work/'main.txt').write_text('tested\n')
        git(work,'commit','-am','Review implementation')
        committed=git(work,'rev-parse','HEAD')
        self.assertEqual(self.worker.checkout(self.job,self.base),work)
        self.assertEqual(git(work,'rev-parse','HEAD'),committed)
        (work/'note.txt').unlink();(work/'artifacts').mkdir()
        payload=os.urandom(320000);(work/'artifacts/build.bin').write_bytes(payload)
        (work/'.env.local').write_bytes(b'NO')
        (work/'test.sh').write_text('run');(work/'test.sh').chmod(0o755)
        result=self.worker.collect(self.job,self.base,1)
        self.assertEqual(self.worker.collect(self.job,self.base,1),result)
        self.assertEqual(git(work,'rev-parse','HEAD'),committed)
        self.deliver(self.worker.store,self.owner.store,result)
        report=self.owner.review(self.job,self.base,result)
        self.assertEqual(report['commit'],self.worker.store.manifest(result)['commit'])
        self.assertEqual(git(report['cwd'],'rev-parse','HEAD').decode().strip(),report['commit'])
        self.assertEqual(git(report['cwd'],'status','--porcelain'),b'')
        self.assertTrue(Path(report['patch']).stat().st_size>10000)
        git(self.source,'apply','--check',report['patch'])
        self.assertEqual((Path(report['cwd'])/'artifacts/build.bin').read_bytes(),payload)
        self.assertEqual([git(self.source,'rev-parse','HEAD'),git(self.source,'diff','--cached'),git(self.source,'diff')],before)
        changes=self.owner.diff(self.source,self.base,result)
        self.assertFalse(changes['conflicts'])
        self.assertEqual({f['path'] for f in changes['files']},{'main.txt','note.txt','test.sh','artifacts/build.bin'})
        self.assertIn('+tested', self.owner.preview(self.base,result,'main.txt'))
        self.assertIn('Binary',self.owner.preview(self.base,result,'artifacts/build.bin'))
        applied=self.owner.apply(self.source,self.base,result,changes['approval'])
        self.assertEqual(applied['applied'],4)
        self.assertEqual((self.source/'main.txt').read_text(),'tested\n')
        self.assertFalse((self.source/'note.txt').exists())
        self.assertEqual(git(self.source,'diff','--cached'),before[1]);self.assertEqual(git(self.source,'rev-parse','HEAD'),before[0])
        self.assertTrue(os.access(self.source/'test.sh',os.X_OK))
        self.assertEqual((self.source/'private.txt').read_text(),'not reviewed\n')
        self.assertFalse((self.source/'.env.local').exists())
        self.assertEqual(self.owner.apply(self.source,self.base,result,changes['approval'])['applied'],0)

    def test_two_workers_conflicts_unselected_destination_and_atomic_rollback(self):
        a=self.worker.checkout(self.job,self.base)
        (a/'main.txt').write_text('newer\n');(a/'b.txt').write_text('new\n')
        r=self.worker.collect(self.job,self.base,1);self.deliver(self.worker.store,self.owner.store,r)
        check=self.owner.diff(self.source,self.base,r)
        (self.source/'main.txt').write_text('other worker\n')
        conflict=self.owner.diff(self.source,self.base,r)
        self.assertEqual(conflict['conflicts'],['main.txt'])
        with self.assertRaises(ValueError):self.owner.apply(self.source,self.base,r,check['approval'])
        self.assertFalse((self.source/'b.txt').exists())
        (self.source/'main.txt').write_text('staged & dirty\n')
        changes=self.owner.diff(self.source,self.base,r)
        import unittest.mock as mock
        original=self.owner._write
        def fail(root,name,*args,**kwargs):
            if name=='main.txt':raise OSError('simulated disk failure')
            return original(root,name,*args,**kwargs)
        with mock.patch.object(self.owner,'_write',side_effect=fail),self.assertRaises(OSError):
            self.owner.apply(self.source,self.base,r,changes['approval'])
        self.assertFalse((self.source/'b.txt').exists())
        self.assertEqual((self.source/'main.txt').read_text(),'staged & dirty\n')
        (a/'private.txt').write_text('worker wants to overwrite this')
        collision=self.worker.collect(self.job,self.base,2);self.deliver(self.worker.store,self.owner.store,collision)
        self.assertIn('private.txt',self.owner.diff(self.source,self.base,collision)['conflicts'])

    def test_non_git_snapshot_named_custom_root_and_symlink_refusal(self):
        src=self.path/'non-git';src.mkdir();(src/'a.blend').write_bytes(b'BLENDER')
        ref=self.owner.store.freeze(src,self.owner.store.scan(src));self.deliver(self.owner.store,self.worker.store,ref)
        storage=self.path/'large disk';storage.mkdir()
        self.worker.set_root(storage)
        work=self.worker.checkout(self.job,ref)
        self.assertTrue(work.is_relative_to(storage))
        self.worker.set_root(None)
        self.assertEqual(self.worker.checkout(self.job,ref),work)
        self.assertEqual((work/'a.blend').read_bytes(),b'BLENDER')
        with self.assertRaises(ValueError):self.worker.checkout(self.job,self.base)
        with self.assertRaises(ValueError):self.worker.checkout('../../escape',ref)
        sub=self.path/'redirect';sub.symlink_to(storage)
        with self.assertRaises(ValueError):self.worker.set_root(sub)
        (work/'out').mkdir();(work/'out/test').write_text('new')
        result=self.worker.collect(self.job,ref,1);self.deliver(self.worker.store,self.owner.store,result)
        (src/'out').symlink_to(storage)
        self.assertIn('out/test',self.owner.diff(src,ref,result)['conflicts'])
        with self.assertRaises(ValueError):self.owner.review(self.job,self.base,result)

    def test_local_reuse_matches_identity_seeds_content_and_never_touches_existing_checkout(self):
        repo='https://github.com/example/space-game.git'
        git(self.source,'remote','add','origin',repo)
        identity=projects.repository(self.source)
        self.assertEqual(identity,'example/space-game')
        alt=projects.Workspaces(self.path/'new')
        alt.store.import_manifest(self.base,self.owner.store.data(self.base))
        existing=git(self.source,'status','--porcelain')
        alt.reuse(self.base,identity,[self.source])
        self.assertFalse(alt.store.missing(self.base))
        self.assertEqual(git(self.source,'status','--porcelain'),existing)
        self.assertNotEqual(alt.checkout(self.job,self.base),self.source)
        with self.assertRaises(ValueError):alt.reuse(self.base,identity,[self.source,self.source])
        for bad in ['https://github.com/owner/repo?x=1','https://other.invalid/x/y','file:///directory','-u','user@host:repo']:
            with self.assertRaises(ValueError):alt.clone(self.base,bad)

    def test_public_seed_streams_multiblock_assets_and_only_keeps_approved_matching_blocks(self):
        from packets import BLOCK
        data=os.urandom(BLOCK*3+45)
        (self.source/'asset.bin').write_bytes(data)
        (self.source/'extra.bin').write_bytes(os.urandom(500))
        git(self.source,'add','asset.bin','extra.bin')
        git(self.source,'-c','user.name=Tester','-c','user.email=test@example.invalid','commit','-qm','Assets')
        (self.source/'asset.bin').write_bytes(data[:BLOCK]+b'0'*BLOCK+data[BLOCK*2:])
        ref=self.owner.store.freeze(self.source,self.owner.store.scan(self.source),exclude=['private.txt','extra.bin'])
        alt=projects.Workspaces(self.path/'remote')
        alt.store.import_manifest(ref,self.owner.store.data(ref))
        chunks=next(r['chunks'] for r in alt.store.manifest(ref)['files'] if r['path']=='asset.bin')
        # Substitute only transport: use real Git objects in an isolated bare clone.
        def clone(path,*args,**kwargs):
            if 'clone' in args:
                return git(path,'clone','--quiet','--no-checkout','--no-local','--template=',str(self.source),'.',env={'GIT_ALLOW_PROTOCOL':'file'})
            return git(path,*args,**kwargs)
        with patch.object(projects,'git',side_effect=clone):alt.clone(ref,'test/assets')
        self.assertEqual([h for h in chunks if h in alt.store.missing(ref)],[chunks[1]])
        self.assertTrue(all(p.name in alt.store.sizes(ref) for p in alt.store.objects.glob('*/*')))
        self.assertEqual(list((alt.location()/'scratch').iterdir()),[])

    def test_small_apply_only_checks_blocks_needed_for_the_change_and_its_rollback(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'main.txt').write_text('v1')
        ref=self.returned(1)
        before=self.owner.store.manifest(self.base)['files'];after=self.owner.store.manifest(ref)['files']
        needed={h for r in before+after if r['path']=='main.txt' for h in r['chunks']}
        untouched=set(self.owner.store.sizes(self.base))-needed
        self.assertTrue(untouched)
        review=self.owner.diff(self.source,self.base,ref,job=self.job)
        check=self.owner.store.has
        with patch.object(self.owner.store,'has',wraps=check) as reads:
            self.assertEqual(self.owner.apply(self.source,self.base,ref,review['approval'],job=self.job)['applied'],1)
        self.assertEqual({args[0] for args,kwargs in reads.call_args_list},needed)

    def test_missing_rollback_block_stops_the_whole_apply_before_the_first_change(self):
        work=self.worker.checkout(self.job,self.base)
        (work/'aaa.txt').write_text('new')
        (work/'main.txt').write_text('edited')
        ref=self.returned(1)
        review=self.owner.diff(self.source,self.base,ref,job=self.job)
        row=next(r for r in self.owner.store.manifest(self.base)['files'] if r['path']=='main.txt')
        self.owner.store.chunk(row['chunks'][0]).unlink()
        with self.assertRaisesRegex(ValueError,'repair'):
            self.owner.apply(self.source,self.base,ref,review['approval'],job=self.job)
        self.assertFalse((self.source/'aaa.txt').exists())
        self.assertEqual((self.source/'main.txt').read_text(),'staged & dirty\n')
