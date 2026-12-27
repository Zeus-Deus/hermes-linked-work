"""Per-profile, resumable content store. No RPC accepts an arbitrary file to read.

Manifests are deterministic, do not contain host paths, and identify every block.
Incoming files are always materialized into a *new* directory, never over a checkout.
"""
import base64
import binascii
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import unicodedata
import zlib

# Small enough for relays with 1 MiB JSON frames even without compression.
BLOCK = 512 * 1024
PAGE = 256
MARGIN = 16 * 1024 * 1024
NO_LINK = getattr(os, 'O_NOFOLLOW', 0)
WORKSPACE_MARKER = '.linked-work-storage'
DIRECTORY = os.O_RDONLY | NO_LINK | getattr(os, 'O_DIRECTORY', 0)
RESERVED = frozenset('con prn aux nul conin$ conout$'.split())
PRIVATE = frozenset('''.git .hg .svn .aws .gnupg .ssh .azure .kube .hermes .npmrc .netrc .pypirc
    .docker .config .gitmodules .gitattributes .gitconfig .git-credentials .passwd .htpasswd .direnv
    auth.json credentials credentials.json secrets.json .secrets .terraform .local .vault .envrc
    id_rsa id_dsa id_ed25519 id_ecdsa private_key keychain login.keychain-db .git-crypt'''.split())
SKIP = frozenset('''node_modules __pycache__ .pytest_cache .venv .cache .tox .ruff_cache .mypy_cache
    .pnpm-store .next .gradle .idea .vs saved deriveddatacache intermediate library obj'''.split())
SENSITIVE_EXTENSIONS = ('.p12','.pfx','.pem','.key','.jks','.kdbx','.keystore','.ovpn','.tfstate',
                        '.gpg','.asc','.token','.pkcs12','.mobileprovision','.service-account.json')
LFS_POINTER = re.compile(
    rb'version https://(?:git-lfs|hawser)\.github\.com/spec/v1\r?\n'
    rb'(?:ext-[0-9]+-[^ \r\n]+ [^\r\n]+\r?\n)*'
    rb'oid sha256:[0-9a-f]{64}\r?\nsize [0-9]+(?:\r?\n)?')


class UnresolvedLFS(ValueError):
    def __init__(self,paths):
        self.paths=sorted(paths)
        more=f' (+{len(paths)-1} more)' if len(paths)>1 else ''
        super().__init__(f'Git LFS content missing: {self.paths[0]}{more}. Fetch the assets and rescan, or exclude them.')


def check(ok, message='Invalid project data'):
    if not ok:
        raise ValueError(message)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def valid_id(key):
    check(isinstance(key,str) and re.fullmatch('[a-f0-9]{64}',key))
    return key


def canonical(value):
    return json.dumps(value,ensure_ascii=False,sort_keys=True,separators=(',',':'),allow_nan=False).encode('utf-8')


def checked_name(name):
    # Nonbreaking spaces (including narrow spaces) occur in real filenames.
    # Don't admit format controls, surrogates, or line/paragraph separators.
    check(isinstance(name,str) and len(name)<=4096 and
          (name.isprintable() or all(c.isprintable() or unicodedata.category(c)=='Zs' for c in name)))
    check(len(name.encode('utf-8'))<=4096)
    check(not name.startswith(('~','/')) and not any(c in name for c in '\\:<>"|?*'))
    for component in name.split('/'):
        check(component and not component.endswith(('.', ' ')) and len(component.encode('utf-8'))<=255)
        n=unicodedata.normalize('NFKC',component).casefold()
        check(n not in PRIVATE and n not in ('.','..',WORKSPACE_MARKER) and '/' not in n and '\\' not in n)
        check(not n.startswith(('.env','.git~','git~','.git.','id_rsa','id_ed25519','id_ecdsa','credentials.','secrets.')))
        check(not n.endswith(SENSITIVE_EXTENSIONS))
        base=n.split('.')[0].rstrip(' ')
        check(base not in RESERVED and not re.fullmatch(r'(?:com|lpt)\d',base))
    return name


def safe_root(folder):
    check(os.open in os.supports_dir_fd and NO_LINK,'This system cannot safely open a project')
    root=Path(folder)
    check(root.is_absolute() and root!=Path(root.anchor) and root.resolve(strict=True)==root,'Project location changed')
    check(root.is_dir(),'Choose a directory')
    return root


def identity(st):
    return [st.st_dev,st.st_ino]


def stamp(st):
    return [*identity(st),st.st_mtime_ns,st.st_ctime_ns,st.st_size,st.st_mode]


def regular(st):
    return stat.S_ISREG(st.st_mode) and st.st_nlink==1


@contextmanager
def parent_fd(root,name,*,create=False,expected=None):
    """Resolve every component with openat, even for an item added since review."""
    parts=checked_name(name).split('/')
    fd=os.open(safe_root(root),DIRECTORY)
    try:
        if expected is not None:
            check(identity(os.fstat(fd))==expected,'Project directory changed')
        for part in parts[:-1]:
            if create:
                try:
                    os.mkdir(part,0o700,dir_fd=fd)
                except FileExistsError:
                    pass
            sub=os.open(part,DIRECTORY,dir_fd=fd)
            os.close(fd)
            fd=sub
        yield fd,parts[-1]
    finally:
        os.close(fd)


@contextmanager
def reader(root,name,expected=None):
    with parent_fd(root,name,expected=expected) as (fd,leaf):
        initial=os.stat(leaf,dir_fd=fd,follow_symlinks=False)
        check(regular(initial),'Not a regular project file')
        with os.fdopen(os.open(leaf,os.O_RDONLY|NO_LINK|os.O_NONBLOCK,dir_fd=fd),'rb') as f:
            check(stamp(os.fstat(f.fileno()))==stamp(initial),'Project changed during review')
            yield f,initial
            final=os.stat(leaf,dir_fd=fd,follow_symlinks=False)
            check(regular(final) and stamp(final)==stamp(initial),'Project changed during review')


def free_space(folder):
    return shutil.disk_usage(folder).free


def capacity(folder,n):
    check(n>=0 and free_space(folder)>=n+MARGIN,'Insufficient space for this project')


def git_env():
    # No inherited alternate object database, SSH command, credentials, hooks,
    # user templates, external diff, askpass or smudge/clean configuration.
    return {'PATH':os.defpath,'LC_ALL':'C','GIT_CONFIG_NOSYSTEM':'1','GIT_CONFIG_GLOBAL':os.devnull,
            'GIT_TERMINAL_PROMPT':'0','GIT_NO_LAZY_FETCH':'1','GIT_OPTIONAL_LOCKS':'0',
            'GIT_ALLOW_PROTOCOL':'','GIT_ATTR_NOSYSTEM':'1','GIT_LFS_SKIP_SMUDGE':'1',
            'GIT_CONFIG_COUNT':'3','GIT_CONFIG_KEY_0':'core.hooksPath','GIT_CONFIG_VALUE_0':os.devnull,
            'GIT_CONFIG_KEY_1':'core.fsmonitor','GIT_CONFIG_VALUE_1':'false',
            'GIT_CONFIG_KEY_2':'core.untrackedCache','GIT_CONFIG_VALUE_2':'false'}


def _run_git(root,args,env,stream=None,timeout=60,stderr=subprocess.PIPE):
    exe=shutil.which('git',path=os.defpath)
    check(exe,'Git is required for workspaces')
    try:
        return subprocess.run([exe,'-C',str(root),*args],env=env,
                              input=stream if stream is not None else b'',stdout=subprocess.PIPE,
                              stderr=stderr,timeout=timeout,check=False)
    except (OSError,subprocess.TimeoutExpired):
        raise ValueError('Git operation unavailable') from None


def git(root,*args,stream=None,env=None,timeout=60):
    result=_run_git(root,args,{**git_env(),**(env or {})},stream,timeout,stderr=subprocess.DEVNULL)
    check(result.returncode==0,'Git operation unavailable')
    return result.stdout


def _excludes(root):
    # Query only this key, in Git precedence order. --global on its own
    # selects just one file, missing XDG keys when ~/.gitconfig also exists.
    # Don't forward any other settings, or even HOME, to ls-files.
    home=Path.home()
    xdg=Path(os.environ.get('XDG_CONFIG_HOME') or home/'.config')
    env=git_env()
    env.update(HOME=str(home),GIT_TRACE2='0',GIT_TRACE2_EVENT='0',GIT_TRACE2_PERF='0')
    for path in (None,home/'.gitconfig',xdg/'git/config'):
        if path is not None:
            env['GIT_CONFIG_GLOBAL']=str(path)
        args=('config','--global' if path else '--local','--no-includes','--path','-z','--get','core.excludesfile')
        result=_run_git(home.anchor if path else root,args,env)
        check(result.returncode in (0,1) and not result.stderr,'Cannot read Git exclusions')
        if result.returncode==0:
            check(result.stdout.endswith(b'\0'),'Cannot read Git exclusions')
            return os.fsdecode(result.stdout[:-1])
    return str(xdg/'git/ignore')


def git_files(root):
    return _git_inventory(root,False)[0]


def _git_inventory(root,strict):
    # A missing repository is different from an unreadable or broken one.
    for folder in (root,*root.parents):
        try:
            mode=(folder/'.git').lstat().st_mode
        except FileNotFoundError:
            continue
        check(stat.S_ISREG(mode) or stat.S_ISDIR(mode),'Invalid Git metadata')
        break
    else:
        return None,set()
    # Git discovery can silently walk past a damaged .git directory.
    check(git(root,'rev-parse','--show-toplevel')==os.fsencode(folder)+b'\n','Invalid Git root')
    # Keep Git's rule precedence, including tracked overrides and ancestor
    # .gitignore files, but request names relative to the selected directory.
    # Keep index records separate: an untracked filename can contain a tab
    # and look like an index record. Gitlinks are identified by mode, never
    # from .gitmodules or an arbitrary nested repository on disk.
    index=_run_git(root,('ls-files','--stage','-z','--','.'),git_env())
    check(index.returncode==0 and not index.stderr,'Cannot read Git index')
    files=set();links=set()
    for record in index.stdout.split(b'\0'):
        if not record:continue
        metadata,_,name=record.partition(b'\t')
        check(name and metadata,'Cannot read Git index')
        (links if metadata.startswith(b'160000 ') else files).add(os.fsdecode(name))
    args=('-c','core.excludesFile='+_excludes(root),'ls-files','--others','--exclude-standard','-z','--','.')
    result=_run_git(root,args,git_env())
    # Git warns (with status zero) both on inaccessible directories and on
    # unreadable ignore rules. Only the former can be skipped during review;
    # on return a missed directory might contain required output.
    check(result.returncode==0,'Cannot read Git inventory')
    for line in result.stderr.splitlines():
        denied=re.fullmatch(b"warning: could not open directory '(.+)/': Permission denied",line)
        check(denied,'Cannot read Git inventory')
        if strict:
            leaf=os.fsdecode(denied[1]).rsplit('/',1)[-1].casefold()
            check(leaf in SKIP or leaf in PRIVATE,'Cannot read Git inventory')
    files.update(os.fsdecode(n) for n in result.stdout.split(b'\0') if n)
    files.difference_update(links)
    return files,links


def _git_path(fd,prefix,name,allowed,links):
    # Git may precompose a name that the filesystem enumerates decomposed.
    # On a byte-sensitive volume the two names can be *different files*.
    path=(prefix/name).as_posix()
    if allowed is None or name.isascii() or path in allowed or path in links:
        return path
    for form in ('NFC','NFD'):
        alternate=unicodedata.normalize(form,name)
        candidate=(prefix/alternate).as_posix()
        if candidate not in allowed and candidate not in links:continue
        try:
            alias=os.stat(alternate,dir_fd=fd,follow_symlinks=False)
        except FileNotFoundError:
            continue
        if os.path.samestat(alias,os.stat(name,dir_fd=fd,follow_symlinks=False)):
            return candidate
    return path


def encode(block):
    check(len(block)<=BLOCK)
    compressed=zlib.compress(block,1)
    use=len(compressed)+32<len(block)
    return {'encoding':'deflate' if use else 'raw','data':base64.b64encode(compressed if use else block).decode('ascii')}


def decode(blob):
    check(isinstance(blob,dict) and set(blob)=={'encoding','data'})
    check(isinstance(blob['data'],str) and len(blob['data'])<=4*((BLOCK+2)//3))
    try:
        raw=base64.b64decode(blob['data'],validate=True)
        if blob['encoding']=='deflate':
            d=zlib.decompressobj()
            raw=d.decompress(raw,BLOCK+1)
            check(d.eof and not d.unused_data and not d.unconsumed_tail)
        else:
            check(blob['encoding']=='raw')
    except (binascii.Error,zlib.error):
        raise ValueError('Damaged chunk') from None
    check(len(raw)<=BLOCK)
    return raw


def safe_dir(parent,name):
    path=parent/name
    path.mkdir(mode=0o700,exist_ok=True)
    return safe_root(path)


def _private_tree(folder):
    # A bare Git directory has no .git child. Its config and objects are
    # repository history, not project files. A marker also protects workspaces
    # on a custom disk when an ancestor is chosen as another project's root.
    try:
        (folder/WORKSPACE_MARKER).lstat()
        return True
    except FileNotFoundError:
        pass
    try:
        return (stat.S_ISREG((folder/'HEAD').lstat().st_mode) and
                stat.S_ISDIR((folder/'objects').lstat().st_mode) and
                stat.S_ISDIR((folder/'refs').lstat().st_mode))
    except FileNotFoundError:
        return False


def atomic(path,data):
    capacity(path.parent,len(data))
    fd,name=tempfile.mkstemp(dir=path.parent,prefix='.partial-')
    try:
        with os.fdopen(fd,'wb') as f:
            f.write(data);f.flush();os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        Path(name).unlink(missing_ok=True)


def validate_manifest(obj):
    check(isinstance(obj,dict) and set(obj)=={'format','files','base','commit'})
    check(obj['format']=='linked-work/1' and isinstance(obj['files'],list))
    if obj['base'] is not None:
        valid_id(obj['base'])
    if obj['commit'] is not None:
        check(isinstance(obj['commit'],str) and re.fullmatch(r'[0-9a-f]{40}',obj['commit']))
    paths=set();dirs=set();lengths={};prev=''
    for row in obj['files']:
        check(isinstance(row,dict) and set(row)=={'path','size','execute','hash','chunks'})
        name=checked_name(row['path']);check(name>prev);prev=name
        key=unicodedata.normalize('NFKC',name).casefold()
        parents=key.split('/')[:-1]
        for i in range(len(parents)):
            ancestor='/'.join(parents[:i+1]);check(ancestor not in paths,'Path collision');dirs.add(ancestor)
        check(key not in paths and key not in dirs,'Path collision');paths.add(key)
        valid_id(row['hash'])
        size=row['size']
        check(type(size) is int and size>=0 and type(row['execute']) is bool)
        check(isinstance(row['chunks'],list) and len(row['chunks'])==(size+BLOCK-1)//BLOCK)
        for i,h in enumerate(row['chunks']):
            valid_id(h)
            n=min(BLOCK,size-i*BLOCK)
            check(n==lengths.setdefault(h,n))
    return lengths


class Store:
    def __init__(self,home):
        base=Path(home)
        base.mkdir(mode=0o700,parents=True,exist_ok=True)
        self.root=safe_dir(safe_root(base),'linked-work')
        self.objects=safe_dir(self.root,'blocks')
        self.manifests=safe_dir(self.root,'manifests')
        self._cache={}

    def chunk(self,key):
        valid_id(key)
        return safe_dir(self.objects,key[:2])/key

    def scan(self,root,*,tracked=None,include_outputs=False):
        root=safe_root(root)
        if not include_outputs:
            check(not any(p.name=='.git' or _private_tree(p) for p in (root,*root.parents)),
                  'Choose a project folder, not a home or Hermes data folder')
        original=identity(root.stat())
        links=set()
        if tracked is None:
            tracked,links=_git_inventory(root,include_outputs)
        parents=set()
        if tracked is not None:
            for name in tracked:
                parent=name.rpartition('/')[0]
                while parent and parent not in parents:
                    parents.add(parent);parent=parent.rpartition('/')[0]
        files=[];skipped=0;folded=set();opened=False;aliases={}
        def fail(error):
            nonlocal skipped
            if not opened or include_outputs or not isinstance(error,PermissionError):
                raise ValueError('Project inventory unavailable') from None
            skipped+=1
        for path,dirs,names,fd in os.fwalk(root,follow_symlinks=False,onerror=fail):
            opened=True
            prefix=Path(path).relative_to(root)
            git_prefix=aliases.get(prefix,prefix)
            for name in list(dirs):
                full=Path(path)/name
                try:
                    rel=checked_name((prefix/name).as_posix())
                    key=_git_path(fd,git_prefix,name,parents,links)
                    check(key not in links)
                    check(tracked is None or key in parents or (include_outputs and rel.split('/',1)[0]=='artifacts'))
                    check(name.casefold() not in SKIP and not full.is_symlink())
                    check(not _private_tree(full))
                    try:
                        (full/'.git').lstat()
                    except FileNotFoundError:
                        pass
                    else:
                        dirs.remove(name);skipped+=1;continue
                    if key!=rel:aliases[prefix/name]=Path(key)
                except PermissionError as error:
                    fail(error);dirs.remove(name)
                except (ValueError,UnicodeError):
                    dirs.remove(name);skipped+=1
            for name in names:
                rel=(prefix/name).as_posix()
                # The worktree's own Git pointer is machinery, not an omitted deliverable.
                if include_outputs and rel=='.git':continue
                try:
                    checked_name(rel)
                    key=_git_path(fd,git_prefix,name,tracked,links)
                    check(key not in links)
                    check(tracked is None or key in tracked or (include_outputs and rel.startswith('artifacts/')))
                    info=os.stat(name,dir_fd=fd,follow_symlinks=False)
                    check(regular(info))
                except (ValueError,UnicodeError):
                    skipped+=1;continue
                norm=unicodedata.normalize('NFKC',rel).casefold()
                check(norm not in folded,'Path collision');folded.add(norm)
                files.append({'path':rel,'size':info.st_size,'stamp':stamp(info)})
        files.sort(key=lambda f:f['path'])
        check(identity(root.stat())==original,'Directory changed during inventory')
        submodules=[]
        for name in sorted(links):
            try:
                checked_name(name)
                if not any(part.casefold() in SKIP for part in name.split('/')):
                    submodules.append(name)
            except ValueError:
                continue
        return {'root':original,'files':files,'skipped':skipped,'submodules':submodules}

    def capture(self,root,row,expected=None):
        with reader(root,row['path'],expected) as (f,st):
            check(stamp(st)==row['stamp'],'Project changed since review')
            full=hashlib.sha256();chunks=[];count=0
            while block:=f.read(BLOCK):
                # Check the selected file on its only read, before storing a
                # pointer as content. The inventory never opens user assets.
                if st.st_size<=1024 and LFS_POINTER.fullmatch(block):
                    raise UnresolvedLFS([row['path']])
                count+=len(block);full.update(block);h=digest(block);chunks.append(h)
                path=self.chunk(h)
                if not self.has(h,len(block)):
                    atomic(path,block)
            check(count==st.st_size,'Project changed since review')
            return {'path':row['path'],'hash':full.hexdigest(),'chunks':chunks,'size':count,
                    'execute':bool(st.st_mode & stat.S_IXUSR)}

    def freeze(self,root,review,exclude=(),*,base=None,commit=None,progress=None):
        root=safe_root(root)
        check(identity(root.stat())==review['root'],'Directory changed since review')
        excluded=set(exclude)
        check(excluded<={r['path'] for r in review['files']})
        results=[];pointers=[]
        for row in review['files']:
            if row['path'] not in excluded:
                try:
                    results.append(self.capture(root,row,review['root']))
                except UnresolvedLFS as error:
                    pointers.extend(error.paths)
                    continue
                if progress:progress(len(results))
        if pointers:raise UnresolvedLFS(pointers)
        return self.seal(results,base=base,commit=commit)

    def seal(self,files,*,base=None,commit=None):
        body={'format':'linked-work/1','files':files,'base':base,'commit':commit}
        raw=canonical(body);key=digest(raw);self.import_manifest(key,raw)
        return key

    def import_manifest(self,key,raw):
        check(digest(raw)==valid_id(key),'Damaged manifest')
        try:
            obj=json.loads(raw);validate_manifest(obj)
            check(canonical(obj)==raw)
        except (ValueError,TypeError,RecursionError):
            raise ValueError('Invalid project manifest') from None
        atomic(self.manifests/key,raw)

    def data(self,key):
        path=self.manifests/valid_id(key)
        check(regular(path.lstat()))
        raw=path.read_bytes();check(digest(raw)==key)
        return raw

    def _loaded(self,key):
        valid_id(key)
        known=self._cache.get(key)
        if known is None:
            obj=json.loads(self.data(key));known=(obj,validate_manifest(obj))
            if len(self._cache)>=8:self._cache.clear()
            self._cache[key]=known
        return known

    def manifest(self,key):
        return self._loaded(key)[0]

    def sizes(self,key):
        return self._loaded(key)[1]

    def has(self,h,size):
        path=self.chunk(h)
        try:
            st=path.lstat()
            return regular(st) and st.st_size==size and digest(path.read_bytes())==h
        except FileNotFoundError:
            return False

    def missing(self,key):
        return [h for h,size in self.sizes(key).items() if not self.has(h,size)]

    def read(self,key,h):
        size=self.sizes(key).get(valid_id(h));check(size)
        p=self.chunk(h);st=p.lstat();check(regular(st) and st.st_size==size)
        block=p.read_bytes();check(digest(block)==h,'Damaged chunk')
        return encode(block)

    def put(self,key,h,blob):
        size=self.sizes(key).get(valid_id(h));check(size)
        raw=decode(blob);check(len(raw)==size and digest(raw)==h,'Damaged chunk')
        if not self.has(h,size):atomic(self.chunk(h),raw)

    def stream(self,row,f):
        full=hashlib.sha256();size=0
        for h in row['chunks']:
            p=self.chunk(h);st=p.lstat();check(regular(st) and st.st_size<=BLOCK)
            raw=p.read_bytes();check(digest(raw)==h,'Damaged chunk')
            f.write(raw);full.update(raw);size+=len(raw)
        check(full.hexdigest()==row['hash'] and size==row['size'],'Damaged file')

    def materialize(self,key,dst):
        root=safe_root(dst);expected=identity(root.stat())
        files=self.manifest(key)['files']
        capacity(root,sum(f['size'] for f in files))
        for row in files:
            with parent_fd(root,row['path'],create=True,expected=expected) as (fd,leaf):
                mode=0o700 if row['execute'] else 0o600
                out=os.open(leaf,os.O_CREAT|os.O_EXCL|os.O_WRONLY|NO_LINK,mode,dir_fd=fd)
                with os.fdopen(out,'wb') as f:
                    self.stream(row,f)
