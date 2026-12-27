"""Isolated working trees and verified, review-before-apply change sets.

The returned Git commit is built on *only* the bytes approved for handoff. No
.git directories, hooks, user identities, local refs or intermediate history
are imported. Both peers independently compute the same commit from the two
manifests. Manual edits outside the reviewed paths are never swept into it.
"""
from contextlib import contextmanager, suppress
import difflib
import errno
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import threading
import uuid

if __package__:
    from .locations import same_directory, volume
    from .packets import (Store, BLOCK, NO_LINK, WORKSPACE_MARKER, atomic, canonical, capacity, check, checked_name,
                          digest, git, git_env, identity, parent_fd, reader, regular, safe_dir,
                          safe_root, stamp, valid_id)
else:
    from locations import same_directory, volume
    from packets import (Store, BLOCK, NO_LINK, WORKSPACE_MARKER, atomic, canonical, capacity, check, checked_name,
                         digest, git, git_env, identity, parent_fd, reader, regular, safe_dir,
                         safe_root, stamp, valid_id)


BOT = {'GIT_AUTHOR_NAME':'Linked Work','GIT_AUTHOR_EMAIL':'worker@example.invalid',
       'GIT_COMMITTER_NAME':'Linked Work','GIT_COMMITTER_EMAIL':'worker@example.invalid',
       'GIT_AUTHOR_DATE':'2001-01-01T00:00:00+00:00','GIT_COMMITTER_DATE':'2001-01-01T00:00:00+00:00'}


def repo_name(name):
    check(isinstance(name,str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}',name))
    return name


def repository(root):
    try:
        origin=git(root,'config','--local','--get','remote.origin.url').decode('utf-8').strip()
        for prefix in ('https://github.com/','git@github.com:','ssh://git@github.com/'):
            if origin.startswith(prefix):
                return repo_name(origin[len(prefix):].rstrip('/').removesuffix('.git'))
    except (ValueError,OSError):
        pass
    return None


def job_name(key):
    check(isinstance(key,str) and re.fullmatch('[a-f0-9]{32}',key))
    return key


def job_turn(turn):
    check(type(turn) is int and turn>=1)
    return str(turn)


def version(row):
    return None if row is None else (row['hash'],row['execute'])


def changes(base,result):
    old={x['path']:x for x in base['files']};new={x['path']:x for x in result['files']}
    return [(path,old.get(path),new.get(path)) for path in sorted(set(old)|set(new))
            if version(old.get(path))!=version(new.get(path))]


def current_version(root,path,root_id):
    try:
        with reader(root,path,root_id) as (f,st):
            return hashlib.file_digest(f,'sha256').hexdigest(),bool(st.st_mode & stat.S_IXUSR)
    except FileNotFoundError:
        return None
    except (OSError,ValueError):
        return 'protected'


def read_json(path):
    try:
        check(regular(path.lstat()))
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return None


@contextmanager
def exclusive(path):
    import fcntl
    fd=os.open(path,os.O_CREAT|os.O_RDWR|NO_LINK,0o600)
    try:
        check(regular(os.fstat(fd)))
        fcntl.flock(fd,fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _recover_unpublished(parent,record):
    """Called under the record lock. Never infer ownership from a directory prefix."""
    pending=record.with_name(record.name+'.building')
    prior=read_json(pending)
    if not prior:return
    check(not os.path.lexists(record),'Workspace already published')
    name=prior['name']
    check(prior['parent']==str(parent) and re.fullmatch(record.name[:12]+r'-[a-z0-9_]+',name),
          'Workspace location changed')
    directory=parent/name
    if os.path.lexists(directory):
        safe_root(directory)
        check(same_directory(directory,prior['identity'],prior.get('volume')) and
              read_json(directory/'.unpublished')==prior and shutil.rmtree.avoids_symlink_attacks,
              'Workspace moved')
        shutil.rmtree(directory)
    pending.unlink(missing_ok=True)


@contextmanager
def _building(parent,record,reserve):
    """Keep the final path stable for Git, remove only our unpublished build."""
    _recover_unpublished(parent,record)
    capacity(parent,reserve)
    folder=Path(tempfile.mkdtemp(dir=parent,prefix=record.name[:12]+'-'))
    original=folder.stat()
    pending=record.with_name(record.name+'.building')
    try:
        marker=canonical(dict(parent=str(parent),name=folder.name,identity=identity(original),
                              volume=volume(folder),nonce=uuid.uuid4().hex))
        atomic(folder/'.unpublished',marker)
        atomic(pending,marker)
        yield folder
        pending.unlink(missing_ok=True)
        (folder/'.unpublished').unlink(missing_ok=True)
    except BaseException:
        # Never sweep siblings, earlier reviews, or a published worktree.
        try:record.lstat()
        except FileNotFoundError:
            if folder.exists() and os.path.samestat(folder.lstat(),original):
                shutil.rmtree(folder)
                pending.unlink(missing_ok=True)
        raise


def _workspace_size(base,result=None):
    # Allow for loose Git objects and one full staging/working copy. A binary
    # patch can encode both sides in base85, but skips unchanged assets.
    size=sum(row['size']+4096 for row in base['files'])
    if result is None:return 2*size
    working=sum(row['size']+4096 for row in result['files'])
    delta=changes(base,result)
    added=sum(new['size']+4096 for _,_,new in delta if new)
    patch=sum(row['size']+4096 for _,old,new in delta for row in (old,new) if row)
    return max(2*size,size+added+working+patch*3//2)


def _git_tree(store,ref,folder):
    """Use a private index; no call writes a caller's working repository or index."""
    with tempfile.TemporaryDirectory(dir=folder.parent,prefix='tree-') as name:
        stage=Path(name)
        store.materialize(ref,stage)
        env={'GIT_DIR':str(folder),'GIT_WORK_TREE':name,'GIT_INDEX_FILE':str(stage.parent/(stage.name+'.index'))}
        try:
            git(stage,'add','--force','--all','--','.',env=env,timeout=900)
            return git(stage,'write-tree',env=env).decode().strip()
        finally:
            Path(env['GIT_INDEX_FILE']).unlink(missing_ok=True)


class _Blob:
    """Git's blob ID for a verified content stream; never used for trust."""
    def __init__(self,size):
        self.hash=hashlib.sha1(b'blob %d\0'%size,usedforsecurity=False)

    def write(self,block):
        self.hash.update(block)


def _return_tree(store,repo,rows,blobs):
    # Each peer independently verifies the bytes and creates the same tree.
    # A cached digest alone cannot validate a second, different block list.
    index=bytearray()
    for row in rows:
        key=(row['hash'],row['size'],tuple(row['chunks']))
        if key not in blobs:
            blob=_Blob(row['size']);store.stream(row,blob)
            blobs[key]=blob.hash.hexdigest()
        mode='100755' if row['execute'] else '100644'
        index.extend(f"{mode} {blobs[key]}\t{row['path']}\0".encode('utf-8'))
    git(repo,'read-tree','--empty')
    git(repo,'update-index','-z','--index-info',stream=index,timeout=900)
    return git(repo,'write-tree','--missing-ok',timeout=900).decode().strip()


def verification_space(before,after):
    return sum(512+len(r['path'].encode())*2 for rows in (before,after) for r in rows)


def _verified_commits(store,before,after):
    # Only the index, trees and commit objects are temporary. The verified
    # manifests and content-addressed blocks remain available after restart.
    scratch=safe_dir(store.root,'scratch')
    capacity(scratch,verification_space(before,after))
    with tempfile.TemporaryDirectory(dir=scratch,prefix='verify-') as name:
        repo=_bare(Path(name)/'git');blobs={}
        anchor=_commit(repo,_return_tree(store,repo,before,blobs))
        return anchor,_commit(repo,_return_tree(store,repo,after,blobs),anchor)


def _bare(path):
    path.mkdir(mode=0o700)
    git(path,'init','--bare','--template=','--object-format=sha1','-b','main','--quiet')
    git(path,'config','user.name',BOT['GIT_AUTHOR_NAME'])
    git(path,'config','user.email',BOT['GIT_AUTHOR_EMAIL'])
    git(path,'config','core.autocrlf','false')
    git(path,'config','core.precomposeunicode','false')
    git(path,'config','commit.gpgsign','false')
    return path


def _commit(repo,tree,base=None):
    subject='Linked Work: reviewed project' if not base else 'Linked Work: worker changes'
    parent=['-p',base] if base else []
    return git(repo,'commit-tree',tree,*parent,'-m',subject,env=BOT).decode().strip()


def _worktree(repo,project,commit):
    git(repo,'worktree','add','--no-checkout','-b','work',str(project),commit)
    git(project,'read-tree',commit)
    return identity(project.stat())


def _patch(repo,base,commit,path):
    # Stream even a multi-gigabyte binary patch to disk. Never parse filenames as options.
    exe=shutil.which('git',path=os.defpath)
    check(exe)
    with path.open('xb') as f:
        command=[exe,'-C',str(repo),'format-patch','--stdout','--binary','--no-signature',base+'..'+commit]
        try:
            proc=subprocess.run(command,stdout=f,stderr=subprocess.DEVNULL,stdin=subprocess.DEVNULL,env=git_env(),timeout=900)
        except (OSError,subprocess.TimeoutExpired):
            raise ValueError('Unable to create the patch') from None
        check(proc.returncode==0,'Unable to create the patch')


class Workspaces:
    def __init__(self,home):
        self.store=Store(home)
        self.state=safe_dir(self.store.root,'workspace-state')

    def _custom_location(self,parent):
        folder=safe_dir(parent,'Linked Work')
        info=folder.stat()
        check(info.st_uid==os.getuid() and not info.st_mode & 0o077,'Use a private directory')
        marker=folder/WORKSPACE_MARKER
        if not os.path.lexists(marker):
            check(not any(folder.iterdir()),'Linked Work is not empty. Choose a different folder')
            atomic(marker,canonical({'storage':1}))
        check(read_json(marker)=={'storage':1},'Workspace location changed')
        return folder

    def set_root(self,folder):
        payload=None
        if folder:
            path=safe_root(folder)
            check(path!=Path.home() and not path.is_relative_to(self.store.root.parent))
            check(path.stat().st_uid==os.getuid() and os.access(path,os.W_OK))
            check(not path.stat().st_mode & 0o022,'Use a private directory')
            self._custom_location(path)
            payload={'root':str(path),'identity':identity(path.stat()),'volume':volume(path)}
        atomic(self.state/'location',canonical(payload))

    def location(self):
        saved=read_json(self.state/'location')
        if saved:
            parent=safe_root(saved['root'])
            check(same_directory(parent,saved['identity'],saved.get('volume')),'Workspace location changed')
            return self._custom_location(parent)
        return safe_dir(self.store.root,'workspaces')

    def _seed(self,ref,root):
        root=safe_root(root)
        for row in self.store.manifest(ref)['files']:
            try:
                with reader(root,row['path']) as (f,info):
                    if info.st_size!=row['size']:
                        continue
                    self._seed_blocks(row,f)
            except (FileNotFoundError,PermissionError,NotADirectoryError):
                continue

    def _seed_blocks(self,row,stream):
        remaining=row['size']
        for h in row['chunks']:
            n=min(remaining,BLOCK)
            block=stream.read(n)
            check(len(block)==n,'Incomplete seed data')
            if digest(block)==h and not self.store.has(h,n):
                atomic(self.store.chunk(h),block)
            remaining-=n

    def _seed_objects(self,repo,objects):
        # One bounded stream, not two Git processes per file. Never check out
        # remote paths or consume a blob larger than the approved file size.
        exe=shutil.which('git',path=os.defpath)
        check(exe,'Git is required for workspaces')
        with subprocess.Popen([exe,'-C',str(repo),'cat-file','--batch'],env=git_env(),
                              stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as proc:
            deadline=threading.Timer(600,proc.kill)
            deadline.start()
            try:
                for oid,row in objects:
                    proc.stdin.write(oid+b'\n');proc.stdin.flush()
                    header=oid+b' blob '+str(row['size']).encode()+b'\n'
                    check(proc.stdout.readline(128)==header,'Invalid Git object')
                    self._seed_blocks(row,proc.stdout)
                    check(proc.stdout.read(1)==b'\n','Incomplete Git object')
                proc.stdin.close()
                check(proc.wait()==0,'Git operation unavailable')
            finally:
                deadline.cancel()
                if proc.poll() is None:proc.kill()

    def reuse(self,ref,slug,roots):
        name=repo_name(slug).lower()
        candidates=[safe_root(p) for p in roots if (repository(p) or '').lower()==name]
        check(len(candidates)==1,'Choose a unique matching project or use a snapshot')
        self._seed(ref,candidates[0])

    def clone(self,ref,slug):
        # Only an explicitly approved GitHub repository. No inherited login, SSH,
        # submodules, redirects, file protocols, checkout filters or downloaded hooks.
        slug=repo_name(slug)
        with tempfile.TemporaryDirectory(prefix='clone-',dir=safe_dir(self.location(),'scratch')) as folder:
            path=Path(folder)
            git(path,'-c','http.followRedirects=false','clone','--quiet','--no-checkout','--no-tags','--depth=1',
                '--template=','--','https://github.com/'+slug+'.git','.',env={'GIT_ALLOW_PROTOCOL':'https'},timeout=600)
            # Never check out remote files. Match object IDs for approved paths only.
            entries=git(path,'ls-tree','-r','-l','-z','HEAD',timeout=600).split(b'\0')
            approved={r['path']:r for r in self.store.manifest(ref)['files']}
            objects=[]
            for record in entries:
                if not record:continue
                meta,name=record.split(b'\t',1)
                mode,kind,oid,size=meta.split()
                row=approved.get(os.fsdecode(name))
                if row and mode in (b'100644',b'100755') and kind==b'blob' and int(size)==row['size']:
                    objects.append((oid,row))
            if objects:self._seed_objects(path,objects)

    def _record(self,name,ref,*,optional=False):
        saved=read_json(self.state/name)
        if saved:
            check(saved['ref']==ref,'Workspace already bound to another snapshot')
            try:
                work=safe_root(saved['cwd'])
                check(same_directory(work,saved['identity'],saved.get('volume')),'Workspace moved')
                # Never pass a historical device number into a live openat check.
                saved['identity']=identity(work.stat())
                if optional:
                    patch=work.parent/'changes.patch'
                    check(str(patch)==saved['patch'] and regular(patch.lstat()))
            except (OSError,ValueError):
                # An optional copy is not authority for the inline diff. A
                # worker's live worktree, in contrast, must never be recreated.
                if optional:return None
                raise ValueError('Workspace moved') from None
        return saved

    def checkout(self,job,base):
        name=job_name(job);valid_id(base)
        with exclusive(self.state/(name+'.lock')):
            saved=self._record(name,base)
            if saved:return Path(saved['cwd'])
            manifest=self.store.manifest(base)
            check(manifest['base'] is None)
            parent=safe_dir(self.location(),'workers')
            with _building(parent,self.state/name,_workspace_size(manifest)) as owned:
                repo=_bare(owned/'git');project=owned/'project'
                anchor=_commit(repo,_git_tree(self.store,base,repo))
                root_id=_worktree(repo,project,anchor)
                self.store.materialize(base,project)
                atomic(self.state/name,canonical(dict(cwd=str(project),identity=root_id,volume=volume(project),ref=base,anchor=anchor)))
                return project

    def bound_folder(self,job,base):
        # A lost binding is not permission to rebuild an unrelated worktree.
        record=self._record(job_name(job),valid_id(base))
        check(record,'Workspace moved')
        return Path(record['cwd'])

    def collect(self,job,base,turn):
        key=job_name(job)+'.'+job_turn(turn)
        with exclusive(self.state/(job+'.lock')):
            saved=self._record(job,valid_id(base));check(saved)
            settled=read_json(self.state/key)
            if settled:return settled['result']
            project=Path(saved['cwd'])
            inventory=self.store.scan(project,include_outputs=True)
            check(inventory['root']==saved['identity'])
            files=[self.store.capture(project,row,saved['identity']) for row in inventory['files']]
            # A previously approved path that turned into a link or other unsafe
            # object is not a deletion: stop until the user can inspect it.
            original=self.store.manifest(base)['files']
            protected={r['path'] for r in original}
            for record in self.state.glob(job+'.[0-9]*'):
                if record.suffix[1:].isdigit() and int(record.suffix[1:])<turn:
                    _,prior=self.pair(base,read_json(record)['result'])
                    protected.update(r['path'] for r in prior['files'])
            protected.difference_update(r['path'] for r in files)
            for path in protected:
                check(current_version(project,path,saved['identity']) is None,'Unreviewable path in result')
            # Do not consult the editable branch or its config. Keep only the
            # verified manifest and blocks, which reproduce the complete commit.
            anchor,commit=_verified_commits(self.store,original,files)
            check(anchor==saved['anchor'],'Project base did not match')
            ref=self.store.seal(files,base=base,commit=commit)
            atomic(self.state/key,canonical({'result':ref,'skipped':inventory['skipped']}))
            return ref

    def pair(self,base,result):
        before=self.store.manifest(base);after=self.store.manifest(result)
        check(before['base'] is None and after['base']==base and after['commit'],'Wrong project base')
        return before,after

    def verify_return(self,job,base,result):
        """Verify before acknowledging receipt, without a second copy of every asset."""
        before,after=self.pair(base,result)
        name=job_name(job)+'.verified-'+valid_id(result)
        with exclusive(self.state/(name+'.lock')):
            _,commit=_verified_commits(self.store,before['files'],after['files'])
            check(commit==after['commit'],'Return commit did not match')
            atomic(self.state/name,canonical({'base':base,'result':result,'commit':commit}))
            return commit

    def verified(self,job,base,result):
        # A previous installation may have created a full checkout instead.
        # Never trust a result ID merely because the coordinator forwarded it.
        name=job_name(job)+'.verified-'+valid_id(result)
        _,after=self.pair(base,result)
        receipt=read_json(self.state/name)
        if receipt is None:
            check(self.existing_review(job,result),'Return has not been verified')
            return self.verify_return(job,base,result)
        check(receipt=={'base':base,'result':result,'commit':after['commit']},'Return commit did not match')
        return receipt['commit']

    def existing_review(self,job,result):
        return self._record(job_name(job)+'-'+valid_id(result),result,optional=True)

    def review(self,job,base,result):
        original,manifest=self.pair(base,result)
        name=job_name(job)+'-'+result
        with exclusive(self.state/(name+'.lock')):
            record=self.existing_review(job,result)
            if record:return record
            destination=safe_dir(self.location(),'reviews')
            # Retire only the stale pointer, never a moved or replaced checkout.
            (self.state/name).unlink(missing_ok=True)
            with _building(destination,self.state/name,_workspace_size(original,manifest)) as folder:
                repo=_bare(folder/'git');project=folder/'project';patch=folder/'changes.patch'
                anchor=_commit(repo,_git_tree(self.store,base,repo))
                commit=_commit(repo,_git_tree(self.store,result,repo),anchor)
                check(commit==manifest['commit'],'Return commit did not match')
                root_id=_worktree(repo,project,commit)
                self.store.materialize(result,project)
                _patch(repo,anchor,commit,patch)
                record=dict(cwd=str(project),identity=root_id,volume=volume(project),patch=str(patch),commit=commit,ref=result)
                atomic(self.state/name,canonical(record))
                return record

    def _comparison(self,base,result,job,root,root_id):
        # Returned commits always have the original parent. Only a successful
        # local integration advances the comparison point for this destination.
        before,after=self.pair(base,result)
        marker=None;previous=base
        if job is not None:
            marker=self.state/(job_name(job)+'.applied-'+digest(canonical([base,str(root)])))
            saved=read_json(marker)
            if saved is not None and saved['root']==str(root) and saved['base']==base and same_directory(root,saved['identity'],saved.get('volume')):
                previous=saved['result']
                _,before=self.pair(base,previous)
        return marker,previous,changes(before,after)

    def _inspect(self,root,root_id,job,base,result,previous,delta):
        files=[];conflicts=[]
        for path,old,new in delta:
            current=current_version(root,path,root_id)
            status='applied' if current==version(new) else 'clean' if current==version(old) else 'conflict'
            if status=='conflict':conflicts.append(path)
            files.append({'path':path,'status':status,'size':new['size'] if new else 0,
                          'change':'delete' if not new else 'add' if not old else 'modify',
                          'executable':bool(new and new['execute'])})
        scope=[root_id,base,result,files]
        if job is not None:scope.extend([job,str(root),previous])
        approval=digest(canonical(scope))
        return {'files':files,'conflicts':conflicts,'approval':approval,'integrated':previous==result}

    def diff(self,root,base,result,*,job=None):
        root=safe_root(root);root_id=identity(root.stat())
        _,previous,delta=self._comparison(base,result,job,root,root_id)
        return self._inspect(root,root_id,job,base,result,previous,delta)

    def preview(self,base,result,path,*,job=None,root=None):
        import io
        checked_name(path)
        root_id=None
        if job is not None:
            check(root is not None,'Choose a project for this comparison')
            root=safe_root(root);root_id=identity(root.stat())
        _,_,delta=self._comparison(base,result,job,root,root_id)
        for name,old,new in delta:
            if name!=path:continue
            sides=[]
            for row in (old,new):
                if not row:
                    sides.append([]);continue
                if row['size']>262144:
                    with self.store.chunk(row['chunks'][0]).open('rb') as f:sample=f.read(8192)
                    kind='Binary' if b'\x00' in sample else 'Large'
                    return kind+' file · inspect in the review copy.'
                stream=io.BytesIO();self.store.stream(row,stream);raw=stream.getvalue()
                if b'\x00' in raw:return 'Binary file · inspect in the review copy.'
                try:sides.append(raw.decode('utf-8').splitlines(keepends=True))
                except UnicodeDecodeError:return 'Binary file · inspect in the review copy.'
            lines=difflib.unified_diff(*sides,fromfile='before/'+name,tofile='after/'+name)
            text=''.join(line if line.endswith('\n') else line+'\n\\ No newline at end of file\n' for line in lines)
            return text if len(text)<=64000 else text[:64000]+'\n[Shortened · inspect the review copy.]'
        raise ValueError('Not a returned file')

    def _create(self,fd,leaf,row,mode):
        out=os.open(leaf,os.O_CREAT|os.O_EXCL|os.O_WRONLY|NO_LINK,0o600,dir_fd=fd)
        original=os.fstat(out)
        try:
            with os.fdopen(out,'wb') as f:
                self.store.stream(row,f);f.flush()
                os.fchmod(f.fileno(),mode);os.fsync(f.fileno())
                return os.fstat(f.fileno())
        except BaseException:
            # The exclusive-create fallback can be visible during the write.
            # Never remove a replacement put there by a concurrent editor.
            with suppress(FileNotFoundError):
                if os.path.samestat(original,os.stat(leaf,dir_fd=fd,follow_symlinks=False)):
                    os.unlink(leaf,dir_fd=fd)
            raise

    def _write(self,root,name,previous,row,root_id,*,completed=None,restore_mode=None,expected=None):
        with parent_fd(root,name,expected=root_id) as (fd,leaf):
            temporary='.linked-work-'+uuid.uuid4().hex
            created=False;written=None;old_mode=None
            if previous is not None:
                old=os.stat(leaf,dir_fd=fd,follow_symlinks=False)
                check(regular(old))
                if expected is not None:
                    check(os.path.samestat(old,expected) and old.st_mode==expected.st_mode,'File changed during rollback')
                old_mode=old.st_mode & 0o777  # never propagate setuid/setgid
            try:
                if row:
                    mode=0o600 if old_mode is None else old_mode
                    if row['execute']:mode|=0o100
                    elif previous and previous['execute']:mode&=~0o111
                    if restore_mode is not None:mode=restore_mode
                    written=self._create(fd,temporary,row,mode)
                    created=True
                check(current_version(root,name,root_id)==version(previous),'Project changed during integration')
                if previous is not None:
                    check(stamp(old)==stamp(os.stat(leaf,dir_fd=fd,follow_symlinks=False)),'File changed during integration')
                if row is None:
                    os.unlink(leaf,dir_fd=fd)
                elif previous is None:
                    try:
                        os.link(temporary,leaf,src_dir_fd=fd,dst_dir_fd=fd,follow_symlinks=False)
                    except (OSError,NotImplementedError) as exc:
                        if isinstance(exc,OSError) and exc.errno not in (errno.EPERM,errno.ENOTSUP,errno.EOPNOTSUPP,
                                                                      errno.ENOSYS,errno.EXDEV,errno.EMLINK):raise
                        # No link support: O_EXCL, never check-then-replace.
                        os.unlink(temporary,dir_fd=fd);created=False
                        written=self._create(fd,leaf,row,mode)
                else:
                    os.replace(temporary,leaf,src_dir_fd=fd,dst_dir_fd=fd);created=False
                if completed is not None:
                    completed.append((name,previous,row,old_mode,written))
            finally:
                if created:os.unlink(temporary,dir_fd=fd)
            os.fsync(fd)

    def _parents(self,root,name,root_id,created):
        for directory in reversed(Path(name).parents):
            if directory==Path('.'):continue
            path=directory.as_posix()
            with parent_fd(root,path,expected=root_id) as (fd,leaf):
                try:os.mkdir(leaf,0o700,dir_fd=fd)
                except FileExistsError:continue
                created.append((path,os.stat(leaf,dir_fd=fd,follow_symlinks=False)))

    def _rollback(self,root,root_id,completed,directories):
        failed=False
        for name,old,new,mode,written in reversed(completed):
            try:
                self._write(root,name,new,old,root_id,restore_mode=mode,expected=written)
            except (OSError,ValueError):
                failed=True  # still try every other file
        for path,original in reversed(directories):
            with suppress(OSError,ValueError):
                with parent_fd(root,path,expected=root_id) as (fd,leaf):
                    if os.path.samestat(original,os.stat(leaf,dir_fd=fd,follow_symlinks=False)):
                        os.rmdir(leaf,dir_fd=fd)  # only if still empty
        check(not failed,'Project changed or rollback failed; inspect affected files')

    def apply(self,root,base,result,approval,*,job=None):
        with exclusive(self.state/'apply.lock'):
            root=safe_root(root);root_id=identity(root.stat())
            marker,previous,delta=self._comparison(base,result,job,root,root_id)
            checkset=self._inspect(root,root_id,job,base,result,previous,delta)
            check(not checkset['conflicts'],'Changed paths need manual review')
            pending={r['path'] for r in checkset['files'] if r['status']=='clean'}
            if not pending and (marker is None or previous==result):return {'applied':0}
            check(checkset['approval']==approval,'Review changed before integration')
            entries=[(p,a,b) for p,a,b in delta if p in pending]
            capacity(root,sum(b['size'] for _,_,b in entries if b))
            # The complete return was already verified on receipt. Recheck
            # every block needed for this write or its rollback, not unrelated assets.
            for ref,side in ((previous,1),(result,2)):
                sizes=self.store.sizes(ref)
                needed={h for entry in entries if entry[side] for h in entry[side]['chunks']}
                check(all(self.store.has(h,sizes[h]) for h in needed),'Return blocks need repair')
            completed=[];directories=[];receipt=None
            try:
                for name,old,new in entries:
                    if old is None:self._parents(root,name,root_id,directories)
                    self._write(root,name,old,new,root_id,completed=completed)
                check(all(current_version(root,p,root_id)==version(b) for p,_,b in delta),'Review partially applied')
                if marker is not None:
                    receipt=dict(identity=root_id,volume=volume(root),result=result,base=base,root=str(root))
                    atomic(marker,canonical(receipt))
            except BaseException:
                # The marker rename is the commit point. An interruption can
                # arrive just after publication, before atomic() returns.
                if receipt is None or read_json(marker)!=receipt:
                    self._rollback(root,root_id,completed,directories)
                raise
            return {'applied':len(completed)}
