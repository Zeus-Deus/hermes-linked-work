import base64
import hashlib
import os
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import importlib.util
if importlib.util.find_spec('packets'):
    import packets
else:
    packets = None


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(packets,'Missing resumable store')
        folder=tempfile.TemporaryDirectory();self.addCleanup(folder.cleanup)
        self.tmp=Path(folder.name)
        self.home=self.tmp/'home';self.home.mkdir()
        self.enterContext(patch.dict(os.environ,HOME=str(self.home),XDG_CONFIG_HOME=str(self.home/'.config')))
        self.source=self.tmp/'source';self.source.mkdir()
        self.store=packets.Store(self.tmp/'owner')
        self.receiver=packets.Store(self.tmp/'worker')

    def write(self, name, data=b'Hello'):
        f=self.source/name;f.parent.mkdir(exist_ok=True,parents=True);f.write_bytes(data);return f

    def index(self, entries):
        # Minimal synthetic v2 index; no staging, commit, checkout or remote.
        raw=struct.pack('>4sII',b'DIRC',2,len(entries))
        for path,mode in sorted(entries.items()):
            name=os.fsencode(path)
            entry=struct.pack('>10I20sH',0,0,0,0,0,0,mode,0,0,0,b'X'*20,len(name))+name+b'\0'
            raw+=entry.ljust((len(entry)+7)//8*8,b'\0')
        self.write('.git/index',raw+hashlib.sha1(raw).digest())

    def test_subfolder_respects_repo_excludes_and_tracked_overrides(self):
        packets.git(self.source,'init','--quiet')
        self.write('.gitignore',b'/pkg/private/\n/pkg/*.local\n')
        self.write('.git/info/exclude',b'/pkg/temp\n')
        self.write('pkg/.gitignore',b'!visible.local\n')
        for name in ['private/yes','private/no','hidden.local','visible.local','temp','plain']:
            self.write('pkg/'+name)
        self.index({'pkg/private/yes':0o100644})
        project=self.source/'pkg'
        expected={'private/yes','visible.local','plain','.gitignore'}
        self.assertEqual(packets.git_files(project),expected)
        self.assertEqual({f['path'] for f in self.store.scan(project)['files']},expected)
        self.assertEqual(packets.git_files(project/'private'),{'yes'})

    def test_broken_parent_git_metadata_does_not_fall_back_to_unfiltered(self):
        self.write('pkg/doc')
        marker=self.source/'.git';marker.symlink_to(self.tmp/'missing')
        with self.assertRaises(ValueError):self.store.scan(self.source/'pkg')
        marker.unlink();packets.git(self.source,'init','--quiet')
        self.write('.git/index',b'broken')
        with self.assertRaises(ValueError):self.store.scan(self.source/'pkg')

    def test_invalid_nested_marker_does_not_use_outer_repository(self):
        packets.git(self.source,'init','--quiet')
        self.write('inner/pkg/file');(self.source/'inner/.git').mkdir()
        with self.assertRaises(ValueError):self.store.scan(self.source/'inner/pkg')

    def test_only_read_global_excludes_without_includes_or_inherited_config(self):
        packets.git(self.source,'init','--quiet')
        (self.home/'my ignores').write_text('*.private\n')
        (self.home/'.gitconfig').write_text('[core]\n excludesFile = ~/my ignores\n'
                                          ' fsmonitor = invalid\n[include]\n path = ~/bad\n')
        (self.home/'bad').write_text('[core]\n excludesFile = /dev/null\n')
        self.write('tracked.private');self.write('hidden.private');self.write('open')
        self.index({'tracked.private':0o100644})
        with patch.dict(os.environ,GIT_CONFIG_GLOBAL=os.devnull,GIT_DIR='wrong',GIT_INDEX_FILE='missing'):
            self.assertEqual(packets.git_files(self.source),{'open','tracked.private'})
            self.assertEqual(packets.git(self.source,'config','--global','--list'),b'')

    def test_default_xdg_ignore_and_bad_config(self):
        packets.git(self.source,'init','--quiet')
        ignore=self.home/'.config/git/ignore';ignore.parent.mkdir(parents=True)
        ignore.write_text('private\n')
        self.write('private');self.write('visible')
        self.assertEqual(packets.git_files(self.source),{'visible'})
        (self.home/'.gitconfig').write_text('[malformed\n')
        with self.assertRaises(ValueError):self.store.scan(self.source)

    def test_xdg_config_key_still_applies_with_unrelated_home_config(self):
        packets.git(self.source,'init','--quiet')
        config=self.home/'.config/git/config';config.parent.mkdir(parents=True)
        config.write_text('[core]\n excludesFile = ~/my-ignore\n')
        (self.home/'.gitconfig').write_text('[core]\n bare = true\n')
        (self.home/'my-ignore').write_text('private\n')
        self.write('private');self.write('visible')
        self.assertEqual(packets.git_files(self.source),{'visible'})

    def test_repo_custom_excludes_are_not_overridden_by_default_global_path(self):
        packets.git(self.source,'init','--quiet')
        policy=self.tmp/'repository.ignore';policy.write_text('private\n')
        packets.git(self.source,'config','--local','core.excludesFile',str(policy))
        self.write('private');self.write('visible')
        self.assertEqual(packets.git_files(self.source),{'visible'})

    def test_prune_before_descent_without_losing_tracked_or_artifacts(self):
        packets.git(self.source,'init','--quiet')
        self.write('.gitignore',b'cache/\nartifacts/\npartial/\n')
        for path in ('cache/no','partial/deep/yes','partial/no','artifacts/out/data','artifacts/.env','source'):
            self.write(path)
        self.index({'partial/deep/yes':0o100644})
        walk=os.fwalk
        def guarded(*args,**kw):
            for entry in walk(*args,**kw):
                self.assertNotEqual(Path(entry[0]),self.source/'cache')
                yield entry
        with patch.object(os,'fwalk',guarded):
            files={f['path'] for f in self.store.scan(self.source)['files']}
            self.assertEqual(files,{'.gitignore','partial/deep/yes','source'})
            returned=self.store.scan(self.source,include_outputs=True)
            self.assertEqual({f['path'] for f in returned['files']},files|{'artifacts/out/data'})

    def test_unreadable_subdirectory_skipped_on_review_not_lost_on_return(self):
        self.write('ok');hidden=self.write('locked/data').parent
        hidden.chmod(0);self.addCleanup(hidden.chmod,0o700)
        if os.access(hidden,os.R_OK):self.skipTest('Permission enforcement unavailable')
        for repo in (False,True):
            with self.subTest(repo=repo):
                if repo:
                    packets.git(self.source,'init','--quiet')
                    self.index({'locked/data':0o100644})
                review=self.store.scan(self.source)
                self.assertEqual([f['path'] for f in review['files']],['ok'])
                self.assertGreaterEqual(review['skipped'],1)
                with self.assertRaises((ValueError,PermissionError)):
                    self.store.scan(self.source,include_outputs=True)

    def test_unreadable_untracked_dir_does_not_hide_unreadable_ignore_rules(self):
        packets.git(self.source,'init','--quiet')
        self.write('ok');locked=self.write('locked/data').parent
        locked.chmod(0);self.addCleanup(locked.chmod,0o700)
        if os.access(locked,os.R_OK):self.skipTest('Permission enforcement unavailable')
        self.assertEqual([f['path'] for f in self.store.scan(self.source)['files']],['ok'])
        policy=self.write('.gitignore',b'ok\n');policy.chmod(0)
        with self.assertRaises(ValueError):self.store.scan(self.source)

    def test_return_does_not_require_access_to_permanently_skipped_directories(self):
        packets.git(self.source,'init','--quiet')
        self.write('ok')
        for folder in ('node_modules','.ssh','Saved'):
            locked=self.write(folder+'/never').parent
            locked.chmod(0);self.addCleanup(locked.chmod,0o700)
        result=self.store.scan(self.source,include_outputs=True)
        self.assertEqual([f['path'] for f in result['files']],['ok'])

    def test_nested_dangling_git_marker_does_not_expose_unknown_checkout(self):
        self.write('outer/ok');self.write('other/private')
        (self.source/'other/.git').symlink_to(self.tmp/'missing')
        self.assertEqual([f['path'] for f in self.store.scan(self.source)['files']],['outer/ok'])

    def test_non_git_nonempty_nested_directory_is_scanned(self):
        self.write('source/lib/ok')
        self.assertEqual([f['path'] for f in self.store.scan(self.source)['files']],['source/lib/ok'])

    def test_only_real_gitlinks_reported_even_when_not_populated(self):
        packets.git(self.source,'init','--quiet')
        self.write('.gitmodules',b'[submodule "fake"]\npath = pkg/fake\n')
        self.write('pkg/fake/real');self.write('pkg/unrelated/.git/info')
        self.write('pkg/artifacts/kit/omit');self.write('pkg/vendor/active/.git',b'invalid')
        self.index({n:0o160000 for n in ('pkg/vendor/active','pkg/empty','pkg/artifacts/kit',
                                         'elsewhere','pkg/.ssh/private')})
        for outputs in (False,True):
            review=self.store.scan(self.source/'pkg',include_outputs=outputs)
            self.assertEqual(review.get('submodules'),['artifacts/kit','empty','vendor/active'])
            self.assertEqual([f['path'] for f in review['files']],['fake/real'])
            self.assertNotIn('.ssh',str(review))

    def test_selected_lfs_pointers_are_reported_by_content_before_storage(self):
        version=b'version https://git-lfs.github.com/spec/v1\n'
        oid=b'oid sha256:'+b'0'*64+b'\nsize 777\n'
        pointer=version+oid
        self.write('scene',pointer)
        self.write('textures/file.bin',(version+b'ext-0-foo sha256:'+b'1'*64+b'\n'+oid).replace(b'\n',b'\r\n'))
        self.write('example.lfs',pointer+b'Example only')
        self.write('normal.pointer',b'Data')
        with patch.object(packets,'reader',side_effect=AssertionError('Opened during review')):
            review=self.store.scan(self.source)
        with self.assertRaisesRegex(ValueError,'Git LFS') as raised:
            self.store.freeze(self.source,review)
        self.assertEqual(raised.exception.paths,['scene','textures/file.bin'])
        self.assertNotIn(str(self.source),str(raised.exception))
        self.assertFalse(self.store.chunk(packets.digest(pointer)).exists())
        self.assertFalse(list(self.store.manifests.iterdir()))
        row=next(row for row in review['files'] if row['path']=='scene')
        with self.assertRaisesRegex(ValueError,'scene'):
            self.store.capture(self.source,row,review['root'])
        ref=self.store.freeze(self.source,review,exclude=raised.exception.paths)
        self.assertEqual([f['path'] for f in self.store.manifest(ref)['files']],['example.lfs','normal.pointer'])

    def test_exact_review_safe_names_masks_and_private_files(self):
        packets.git(self.source,'init','--quiet')
        self.write('main.c');self.write('normal.json');self.write('empty.txt',b'')
        self.write('tool.sh').chmod(0o755)
        for path in ['config/.env.prod','id_rsa','me.pem','.ssh/git','client/credentials.json','.git/ignored-test','.hermes/anything','node_modules/ignored','path/.git/config','Saved/temps']:
            self.write(path)
        self.write('mask-this')
        (self.source/'external').symlink_to(self.tmp)
        os.link(self.source/'main.c',self.source/'alias')
        review=self.store.scan(self.source)
        names=[f['path'] for f in review['files']]
        self.assertEqual(names,['empty.txt','mask-this','normal.json','tool.sh'])
        self.assertNotIn('.env',str(review))
        ref=self.store.freeze(self.source,review,exclude=['mask-this'])
        info=self.store.manifest(ref)
        self.assertEqual([s['path'] for s in info['files']],['empty.txt','normal.json','tool.sh'])
        self.assertTrue(info['files'][-1]['execute'])
        self.assertNotIn(str(self.tmp),str(info))
        self.assertNotIn(b'mask-this',self.store.data(ref))
        with self.assertRaises(ValueError):
            self.store.freeze(self.source,review,exclude=['nonexistent'])
        self.write('normal.json',b'STORED-OTHER')
        with self.assertRaisesRegex(ValueError,'changed'):
            self.store.freeze(self.source,review)

    def test_paths_collisions_and_invalid_descriptors(self):
        for path in ['configuration/../passwd','/file','x/.git/config','A/.GiT./con','./foo','x//file','~/.ssh/co','bad\\file','\u202edoc','x:stream','lpt1.xyz','NUL','a/ trailing.','e\x00vil']:
            with self.subTest(path=path),self.assertRaises(ValueError):packets.checked_name(path)
        self.write('Main.c');self.write('main.c',b'B')
        with self.assertRaisesRegex(ValueError,'collision'):self.store.scan(self.source)
        for ref in ['../../file','abc','x'*64,'',None]:
            with self.assertRaises(ValueError):self.receiver.manifest(ref)

    def test_unicode_spaces_and_decomposed_git_paths_round_trip_exactly(self):
        packets.git(self.source,'init','--quiet')
        name='Series\u00a01/10\u202f000 Cafe\u0301'
        self.write(name)
        self.index({name:0o100644})
        self.write('.gitignore',b'Series*/\n')
        review=self.store.scan(self.source)
        self.assertIn(name,[r['path'] for r in review['files']])
        ref=self.store.freeze(self.source,review)
        dst=self.tmp/'assembled';dst.mkdir();self.store.materialize(ref,dst)
        self.assertEqual((dst/name).read_bytes(),b'Hello')
        for c in ('\x07','\x80','\u200b','\u2028','\u2029','\u202e','\udc80','\ufeff'):
            with self.subTest(c=c),self.assertRaises(ValueError):packets.checked_name('doc'+c+'a')

    def test_distinct_ignored_unicode_alias_is_not_a_tracked_override(self):
        packets.git(self.source,'init','--quiet')
        file=self.write('Cafe\u0301')
        if (self.source/'Café').exists():self.skipTest('Filesystem folds Unicode')
        self.write('.gitignore',b'Caf*\n')
        self.index({'Café':0o100644})
        self.assertNotIn(file.name,[f['path'] for f in self.store.scan(self.source)['files']])

    def test_normalization_insensitive_filesystem_keeps_disk_spelling(self):
        # Model a volume enumerating NFD but resolving Git's NFC spelling
        # to the same inode. Linux must not grant an alias on spelling alone.
        name='Re\u0301sume\u0301/Cafe\u0301';self.write(name)
        stat=os.stat
        def lookup(path,*args,**kw):
            if kw.get('dir_fd') is not None:
                path={'Résumé':'Re\u0301sume\u0301','Café':'Cafe\u0301'}.get(path,path)
            return stat(path,*args,**kw)
        with patch.object(os,'stat',lookup):
            review=self.store.scan(self.source,tracked={'Résumé/Café'})
        self.assertEqual([f['path'] for f in review['files']],[name])

    def test_transfer_restart_missing_only_dedup_byte_identical_and_corruption(self):
        data=os.urandom(packets.BLOCK*3+13)
        self.write('asset.bin',data);self.write('twin.bin',data)
        ref=self.store.freeze(self.source,self.store.scan(self.source))
        self.receiver.import_manifest(ref,self.store.data(ref))
        missing=self.receiver.missing(ref)
        self.assertEqual(len(missing),4)
        for digest in missing[:2]:
            self.receiver.put(ref,digest,self.store.read(ref,digest))
        recovered=packets.Store(self.tmp/'worker')
        self.assertEqual(recovered.missing(ref),missing[2:])
        bad={'encoding':'raw','data':base64.b64encode(b'wrong').decode()}
        with self.assertRaises(ValueError):recovered.put(ref,missing[-1],bad)
        for d in missing[2:]:recovered.put(ref,d,self.store.read(ref,d))
        self.assertEqual(recovered.missing(ref),[])
        recovered.chunk(missing[0]).write_bytes(b'DAMAGED')
        self.assertEqual(recovered.missing(ref),[missing[0]])
        recovered.put(ref,missing[0],self.store.read(ref,missing[0]))
        dst=self.tmp/'assembled';dst.mkdir()
        recovered.materialize(ref,dst)
        self.assertEqual((dst/'asset.bin').read_bytes(),data)
        self.assertEqual((dst/'twin.bin').read_bytes(),data)
        other=self.write('other',b'NOT IN THIS REVIEW')
        other_ref=self.store.freeze(self.source,self.store.scan(self.source))
        other_hash=hashlib.sha256(other.read_bytes()).hexdigest()
        with self.assertRaises(ValueError):self.store.read(ref,other_hash)
        with self.assertRaises(ValueError):recovered.put(ref,other_hash,self.store.read(other_ref,other_hash))
        self.write('asset.bin',data[:packets.BLOCK]+b'X'+data[packets.BLOCK+1:]);other.unlink()
        new=self.store.freeze(self.source,self.store.scan(self.source));recovered.import_manifest(new,self.store.data(new))
        self.assertEqual(len(recovered.missing(new)),1)

    def test_bad_manifest_or_no_space_never_overwrites_or_follows_links(self):
        self.write('src/asset',b'a'*packets.BLOCK)
        ref=self.store.freeze(self.source,self.store.scan(self.source))
        manifest=self.store.manifest(ref)
        for path in ['../out','src/.git/config','.envrc','out/.ssh/known_hosts']:
            manifest['files'][0]['path']=path
            raw=packets.canonical(manifest)
            with self.assertRaises(ValueError):self.receiver.import_manifest(hashlib.sha256(raw).hexdigest(),raw)
        with self.assertRaises(ValueError):self.receiver.import_manifest(ref,b'{}')
        digest=self.store.manifest(ref)['files'][0]['chunks'][0]
        block=self.store.read(ref,digest)
        self.assertEqual(block['encoding'],'deflate')
        self.receiver.import_manifest(ref,self.store.data(ref))
        with patch('packets.free_space',return_value=0):
            with self.assertRaisesRegex(ValueError,'space'):self.receiver.put(ref,digest,block)
        self.receiver.put(ref,digest,block)
        out=self.tmp/'target';out.mkdir();(out/'src').symlink_to(self.source/'src')
        with self.assertRaises((ValueError,OSError)):self.receiver.materialize(ref,out)
        self.assertEqual((self.source/'src/asset').read_bytes(),b'a'*packets.BLOCK)
        with self.assertRaises((ValueError,OSError)):self.receiver.materialize(ref,self.source)

    def test_reject_replaced_directory_and_decompression_overrun(self):
        self.write('file',b'x')
        review=self.store.scan(self.source)
        moved=self.tmp/'moved';self.source.rename(moved);self.source.symlink_to(moved)
        with self.assertRaises((ValueError,OSError)):self.store.freeze(self.source,review)
        import zlib
        huge=base64.b64encode(zlib.compress(b'A'*(packets.BLOCK+1))).decode()
        with self.assertRaises(ValueError):packets.decode({'data':huge,'encoding':'deflate'})
