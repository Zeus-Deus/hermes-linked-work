"""Bidirectional file RPCs. Each read is confined to a reviewed job and manifest.

No network service or tokens are created. The authenticated Desktop moves blocks
between the same two gateways as the conversation, including in reverse.
"""
import asyncio
import contextvars
import errno
import concurrent.futures
import json
import os
from pathlib import Path
import threading
import time

if __package__:
    from .locations import same_directory, volume
    from .flow import allowed, job_in, metadata, remember, seal, word
    from .packets import (BLOCK, PAGE, UnresolvedLFS, atomic, capacity, canonical, check, decode, digest, encode,
                          identity, safe_dir, safe_root, valid_id)
    from .projects import Workspaces, exclusive, job_name, job_turn, read_json, repo_name, repository, verification_space
else:
    from locations import same_directory, volume
    from flow import allowed, job_in, metadata, remember, seal, word
    from packets import (BLOCK, PAGE, UnresolvedLFS, atomic, capacity, canonical, check, decode, digest, encode,
                         identity, safe_dir, safe_root, valid_id)
    from projects import Workspaces, exclusive, job_name, job_turn, read_json, repo_name, repository, verification_space


MAX_METADATA = 128 * 1024 * 1024  # Bound non-file metadata. Asset bytes are never held in memory.


def chat_id(sid):
    check(word(sid) and sid.startswith('local-'))
    return sid


def page_number(value):
    check(type(value) is int and value>=0)
    return value


def chunks_for(store,ref,hashes):
    check(isinstance(hashes,list) and 0<len(hashes)<=PAGE)
    table=store.sizes(ref)
    check(all(valid_id(h) in table for h in hashes) and len(hashes)==len(set(hashes)))
    sizes=[table[h] for h in hashes]
    check(sum(sizes)<=BLOCK)
    return sizes


def review_slice(data,offset):
    files=data['files'];page=files[offset:offset+PAGE]
    return {'files':[{k:r[k] for k in ('path','size')} for r in page],
            'count':len(files),'more':offset+len(page)<len(files)}


def verify_spec(spec):
    check(isinstance(spec,dict))
    valid_id(spec.get('snapshot'))
    if spec.get('strategy')=='snapshot':
        check(set(spec)=={'snapshot','strategy'})
    else:
        check(set(spec)=={'snapshot','strategy','repository'} and spec['strategy'] in ('clone','reuse'))
        repo_name(spec['repository'])
    return spec


class Exchange:
    def __init__(self,runner,profile,cwd):
        self.runner=runner
        self.profile=profile
        self.cwd=cwd
        self.work=Workspaces(runner.home)
        self.store=self.work.store
        self.book=safe_dir(self.store.root,'transfers')

    def entry(self,*keys):
        return self.book/seal(keys)

    def project(self,sid):
        root=safe_root(self.cwd(chat_id(sid)))
        home=Path(self.runner.home).resolve()
        check(root!=Path.home() and not home.is_relative_to(root) and not root.is_relative_to(home),
              'Choose a project folder, not a home or Hermes data folder')
        check(not any(p in ('.ssh','.aws','.config','.gnupg','.hermes','.kube','.git') for p in root.parts))
        check(root.stat().st_uid==os.getuid() and len(root.parts)>2,'Choose a project you own')
        return root

    def snapshot(self,sid,action,p):
        chat_id(sid)
        if action=='scan':
            check(not p)
            root=self.project(sid)
            review=self.store.scan(root)
            review.update(repository=repository(root),name=root.name,path=str(root))
            token=seal([sid,review]);atomic(self.entry('inventory',sid,token),canonical(review))
            return {'review':token,'name':root.name,'repository':review['repository'],'skipped':review['skipped'],
                    'submodules':review['submodules'][:32],'submodule_count':len(review['submodules']),
                    **review_slice(review,0)}
        token=valid_id(p.get('review'))
        record=read_json(self.entry('inventory',sid,token))
        check(record and seal([sid,record])==token)
        if action=='inventory':
            check(set(p)=={'review','offset'})
            return review_slice(record,page_number(p['offset']))
        omitted=p.pop('omit_submodules',False)
        check(action=='freeze' and set(p)=={'review','exclude'} and isinstance(p['exclude'],list))
        check(type(omitted) is bool and (not record.get('submodules') or omitted),
              'Review and exclude submodules before sharing this folder')
        root=self.project(sid)
        check(str(root)==record['path'],'Project changed since review')
        ref=self.store.freeze(root,record,p['exclude'])
        files=self.store.manifest(ref)['files'];check(files,'Select at least one file')
        handle=self.entry('source',sid,ref)
        info={'root':record['root'],'path':str(root),'repository':record['repository'],'volume':volume(root)}
        with exclusive(self.book/'bind.lock'):
            old=read_json(handle)
            check(old is None or (old['path']==info['path'] and old['repository']==info['repository'] and
                  same_directory(root,old['root'],old.get('volume'))),'Snapshot already belongs to a different folder')
            atomic(handle,canonical(info))
        return {'ref':ref,'count':len(files),'bytes':sum(f['size'] for f in files)}

    def source(self,sid,spec):
        src=read_json(self.entry('source',chat_id(sid),spec['snapshot']))
        check(src and (not spec.get('repository') or src['repository']==spec['repository']))
        return src

    def origin_job(self,sid,key,turn=None):
        with self.runner.db.write() as db:
            job=job_in(db,chat_id(sid),job_name(key))
            check(job['parent_install']==self.runner.install and job.get('protocol')==2)
            check(allowed(db,job['install'],job['profile']))
            check(turn is None or (type(turn) is int and turn==job['turn']))
        check(job.get('needs_receiver') and job.get('workspace'))
        return job

    def authorize(self,p,*,read_only=False):
        check(set(p)=={'stamp','workspace'})
        stamp=p['stamp'];check(self.runner.witness(stamp,self.profile))
        spec=verify_spec(p['workspace'])
        handle=self.entry('grant',stamp)
        with exclusive(self.book/'bind.lock'):
            existing=read_json(handle)
            if read_only:return {'ok':existing==spec}
            check(existing is None or existing==spec)
            atomic(handle,canonical(spec))
        return {'ok':True}

    def select(self,sid,side,direction,key,turn,stamp):
        job_name(key);job_turn(turn)
        check(direction in ('send','return') and side in ('origin','worker'))
        if side=='origin':
            check(stamp is None)
            job=self.origin_job(sid,key,turn)
            spec=job['workspace']
            self.source(sid,spec)
            if direction=='send':check(job['state']=='sending' and not job.get('stop'))
            else:check(job['state'] in ('running','collecting','stopping'))
        else:
            check(isinstance(stamp,dict) and stamp['key']==key)
            binding=self.runner.binding(stamp,self.profile)
            spec=verify_spec(read_json(self.entry('grant',stamp)))
            if direction=='return':
                check(binding.get('stored')==chat_id(sid) and binding.get('turn')==turn)
            else:
                check(turn==binding.get('turn',0)+1)
        return spec

    def deliver(self,action,p,ref):
        valid_id(ref)
        if action=='describe':
            check(not p)
            length=len(self.store.data(ref));check(length<=MAX_METADATA)
            return {'ref':ref,'length':length}
        if action=='page':
            check(set(p)=={'index'})
            start=page_number(p['index'])*BLOCK
            raw=self.store.data(ref);check(start<len(raw))
            return {'blob':encode(raw[start:start+BLOCK])}
        check(action=='read' and set(p)=={'hashes'})
        chunks_for(self.store,ref,p['hashes'])
        raw=[]
        for h in p['hashes']:
            path=self.store.chunk(h)
            check(not path.is_symlink() and path.stat().st_size==self.store.sizes(ref)[h])
            data=path.read_bytes();check(digest(data)==h,'Damaged chunk');raw.append(data)
        return {'blob':encode(b''.join(raw))}

    def prime(self,spec,turn):
        # A local project is only a source of matching bytes, never the active worktree.
        if spec['strategy']=='snapshot' or turn!=1:return
        base=spec['snapshot']; marker=self.entry('seed',spec)
        with exclusive(marker.with_suffix('.lock')):
            if marker.exists():return
            seeded=False
            try:
                if spec['strategy']=='reuse':
                    from hermes_cli.projects_db import list_profile_projects
                    candidates=[Path(p.primary_path) for p in list_profile_projects(self.profile) if p.primary_path]
                    self.work.reuse(base,spec['repository'],candidates)
                else:
                    self.work.clone(base,spec['repository'])
                seeded=True
            except (OSError,ValueError,ImportError):
                pass  # The same exact file set was approved. Transfer all remaining bytes instead.
            atomic(marker,canonical({'seeded':seeded}))

    def preflight(self,key,ref,base,direction,size):
        # Sender and receiver stores may live on different disks from their
        # managed worktrees. Don't count already present blocks twice; the
        # transfer still verifies every hash before use, not just file sizes.
        needed=0
        for h,n in self.store.sizes(ref).items():
            try:
                if self.store.chunk(h).lstat().st_size==n:continue
            except FileNotFoundError:
                pass
            needed+=n
        if direction=='return':
            # The compact receipt needs only new blocks and a temporary Git
            # index. An optional full review copy has its own space check.
            before,after=self.work.pair(base,ref)
            capacity(self.store.root,needed+verification_space(before['files'],after['files']))
            return
        record=read_json(self.work.state/key)
        if record and record.get('ref')==ref:
            capacity(self.store.root,needed)
            return
        folder=self.work.location()
        # Private Git objects, checked out files and room for small files.
        reserve=2*size+size//10+8192*len(self.store.manifest(ref)['files'])
        if self.store.root.stat().st_dev==folder.stat().st_dev:
            capacity(folder,needed+reserve)
        else:
            capacity(self.store.root,needed)
            capacity(folder,reserve)

    def receive(self,action,p,spec,key,turn,direction):
        ref=valid_id(p.pop('ref'));length=p.pop('length')
        check(type(length) is int and 0<length<=MAX_METADATA)
        base=spec['snapshot']
        if direction=='send':check(ref==base)
        order=self.entry('incoming',key,turn,direction)
        batches=(length+BLOCK-1)//BLOCK
        def part(n):return self.entry('part',ref,n)
        with exclusive(order.with_suffix('.lock')):
            progress=read_json(order)
            if progress is None:
                check(action=='receive')
                progress={'ref':ref,'length':length,'ready':False}
                atomic(order,canonical(progress))
            check(progress['ref']==ref and progress['length']==length)
        if action=='receive':
            check(not p)
            if (self.store.manifests/ref).exists():
                try:
                    check(len(self.store.data(ref))==length)
                    return {'pages':[]}
                except ValueError:
                    pass
            return {'pages':[i for i in range(batches) if not part(i).exists()]}
        if action=='page_put':
            check(set(p)=={'index','blob'})
            index=page_number(p['index']);check(index<batches)
            data=decode(p['blob']);check(len(data)==min(BLOCK,length-index*BLOCK))
            atomic(part(index),data)
            return {'ok':True}
        if action=='commit_manifest':
            check(not p)
            with exclusive(order.with_suffix('.lock')):
                if not (self.store.manifests/ref).exists() or all(part(i).exists() for i in range(batches)):
                    try:
                        raw=b''.join(part(i).read_bytes() for i in range(batches))
                        check(len(raw)==length)
                        self.store.import_manifest(ref,raw)
                    finally:
                        for i in range(batches):part(i).unlink(missing_ok=True)
                info=self.store.manifest(ref)
                check(info['base']==(None if direction=='send' else base))
                check(bool(info['commit'])==(direction=='return'))
                size=sum(row['size'] for row in info['files'])
                self.preflight(key,ref,base,direction,size)
                if direction=='send':self.prime(spec,turn)
                atomic(order,canonical({**progress,'ready':True}))
                return {'ok':True,'bytes':size,'blocks':len(self.store.sizes(ref))}
        check(progress.get('ready'))
        if action=='missing':
            check(set(p)=={'offset'})
            offset=page_number(p['offset']);sizes=self.store.sizes(ref)
            packets=[];packet=[];n=0;total=0
            # Bound replies, including a repository with hundreds of thousands of small assets.
            from itertools import islice
            chunk_list=list(islice(sizes.items(),offset,offset+PAGE))
            for h,size in chunk_list:
                if self.store.has(h,size):continue
                if n+size>BLOCK:
                    packets.append(packet);packet=[];n=0
                packet.append(h);n+=size;total+=size
            if packet:packets.append(packet)
            capacity(self.store.root,total)
            return {'batches':packets,'bytes':total,'next':offset+len(chunk_list) if offset+len(chunk_list)<len(sizes) else None}
        if action=='put':
            check(set(p)=={'hashes','blob'})
            sizes=chunks_for(self.store,ref,p['hashes']);payload=decode(p['blob']);check(sum(sizes)==len(payload))
            at=0
            for h,n in zip(p['hashes'],sizes):
                raw=payload[at:at+n];at+=n
                check(digest(raw)==h,'Damaged chunk')
                if not self.store.has(h,n):atomic(self.store.chunk(h),raw)
            return {'bytes':at}
        check(action=='materialize' and not p)
        if direction=='send':
            directory=self.work.checkout(key,base)
            return {'ref':ref,'cwd':str(directory)}
        return {'ref':ref,'commit':self.work.verify_return(key,base,ref)}

    def result(self,sid,action,p):
        key=p.pop('key');result=valid_id(p.pop('result'))
        job=self.origin_job(sid,key)
        if job.get('result')==result:
            skipped=job.get('result_skipped',0)
        else:
            previous=job.get('previous_result') or {}
            check(not job.get('result') and previous.get('ref')==result and previous['turn']<job['turn'])
            skipped=previous.get('skipped',0)
        base=job['workspace']['snapshot'];source=self.source(sid,job['workspace'])
        folder=self.project(sid)
        check(str(folder)==source['path'] and same_directory(folder,source['root'],source.get('volume')),'Active project changed')
        commit=self.work.verified(key,base,result)
        if action=='review_copy':
            check(not p)
            report=self.work.review(key,base,result)
            return {k:report[k] for k in ('cwd','patch','commit')}
        if action=='preview':
            check(set(p)=={'path'})
            return {'text':self.work.preview(base,result,p['path'],job=key,root=folder)}
        if action=='changes':
            offset=page_number(p.pop('offset',0));check(not p)
            report=self.work.existing_review(key,result) or {}
            data=self.work.diff(folder,base,result,job=key);files=data['files']
            return {**data,'skipped':skipped,'files':files[offset:offset+PAGE],'more':offset+PAGE<len(files),'count':len(files),
                    'conflicts':len(data['conflicts']),'commit':commit,'patch':report.get('patch'),'cwd':report.get('cwd')}
        check(action=='apply' and set(p)=={'approval'})
        return self.work.apply(folder,base,result,valid_id(p['approval']),job=key)

    def handle(self,sid,params):
        p=dict(params);action=p.pop('action')
        check(self.runner.permits(self.runner.install,self.profile),'Delegation paused')
        if action in ('location','set_location'):
            if action=='set_location':
                check(set(p)=={'directory'} and (p['directory'] is None or isinstance(p['directory'],str)))
                self.work.set_root(p['directory'])
            return {'directory':str(self.work.location())}
        if action in ('scan','inventory','freeze'):
            return self.snapshot(sid,action,p)
        if action in ('authorize','covered'):return self.authorize(p,read_only=action=='covered')
        if action=='verify_folder':
            check(set(p)=={'key','stamp'} and p['stamp']['key']==p['key'])
            binding=self.runner.binding(p['stamp'],self.profile)
            check(binding.get('stored',sid)==chat_id(sid))
            spec=verify_spec(read_json(self.entry('grant',p['stamp'])))
            folder=self.work.bound_folder(p['key'],spec['snapshot'])
            check(safe_root(self.cwd(sid))==folder,'Worker project changed')
            return {'cwd':str(folder)}
        if action in ('changes','apply','preview','review_copy'):return self.result(sid,action,p)
        direction=p.pop('direction');side=p.pop('side');key=p.pop('key');turn=p.pop('turn')
        spec=self.select(sid,side,direction,key,turn,p.pop('stamp',None))
        if (side=='origin')==(direction=='send'):
            if side=='worker':
                marker=self.work.state/(key+'.'+job_turn(turn))
                if not marker.exists():
                    project=self.work.bound_folder(key,spec['snapshot'])
                    check(safe_root(self.cwd(sid))==project,'Worker project changed')
                ref=self.work.collect(key,spec['snapshot'],turn)
                if action=='describe':
                    record=read_json(marker);check(record and record['result']==ref)
                    return {**self.deliver(action,p,ref),'skipped':record.get('skipped',0)}
            else:ref=spec['snapshot']
            return self.deliver(action,p,ref)
        return self.receive(action,p,spec,key,turn,direction)


class Deferred:
    """One execution per in-progress operation. Long Git/IO work does not tie up a gateway request."""
    def __init__(self,exchange):
        self.exchange=exchange
        self.pool=concurrent.futures.ThreadPoolExecutor(2,thread_name_prefix='linked-io')
        self.tasks={};self.lock=threading.RLock()

    def _finished(self,key,future):
        with self.lock:
            if self.tasks.get(key,(None,None))[1] is future:
                self.tasks[key]=(time.monotonic(),future)

    def call(self,sid,p):
        if p.get('action') not in ('scan','freeze','commit_manifest','materialize','describe','changes','apply','review_copy'):
            return self.exchange.handle(sid,p)
        ticket=p.pop('operation');check(word(ticket))
        key=seal([sid,p,ticket]);now=time.monotonic()
        with self.lock:
            # Retain from completion, not submission: Git operations can run
            # longer than the receipt TTL. A late poll must not restart one.
            for k,(finished,f) in list(self.tasks.items()):
                if finished is not None and now-finished>600:del self.tasks[k]
            if key not in self.tasks:
                check(len(self.tasks)<256,'File operations are busy')
                future=self.pool.submit(contextvars.copy_context().run,self.exchange.handle,sid,p)
                self.tasks[key]=(None,future)
                future.add_done_callback(lambda f:self._finished(key,f))
            future=self.tasks[key][1]
        if not future.done():return {'pending':True}
        # Retain small successful apply acknowledgements so a repeated poll
        # gets the exact same count. Never retain failed operations' tracebacks.
        if p['action']!='apply' or future.exception() is not None:
            with self.lock:self.tasks.pop(key,None)
        return future.result()

    def close(self):
        self.pool.shutdown(wait=False,cancel_futures=True)


def legacy_terminal(home,sid,cwd):
    # Older owners did not publish terminal_backend on resume. Query the actual
    # frozen policy on this authority only. Never infer it from the profile today.
    try:
        from gateway.run_api import _ACTIVE_RUNNER
        from gateway.session_authorities import active_authority
        from gateway.session_local import authorize_local_source
        from gateway.session_policy import policy_for_source
        authority=active_authority(_ACTIVE_RUNNER) if _ACTIVE_RUNNER is not None else None
        if authority is None or Path(authority.profile_id).resolve()!=home:return None
        live=authority.sessions.get(sid)
        if live is None or authorize_local_source(authority.runner,live.source) is not True:return None
        policy=policy_for_source(authority.runner,live.source)
        if policy is None or Path(policy.cwd)!=cwd:return None
        return str(json.loads(policy.terminal_json).get('TERMINAL_ENV') or 'local').strip().lower()
    except (ImportError,AttributeError,RuntimeError,TypeError,ValueError,KeyError):
        return None


def checked_session_folder(info,home,profile,sid,fallback=legacy_terminal):
    check(info.get('profile_name')==profile and info.get('profile_id') and Path(info['profile_id']).resolve()==home,
          'Session profile changed')
    check(isinstance(info.get('cwd'),str) and Path(info['cwd']).is_absolute(),'Choose a project folder')
    folder=Path(info['cwd']);backend=info.get('terminal_backend')
    if backend is None:backend=fallback(home,sid,folder)
    check(backend=='local','A local terminal workspace is required. Check the profile or update its gateway')
    return folder


def register_files(ctx,runner,profile):
    from .coordinator import resume
    async def current(sid):
        async with runner.connect(None) as client:
            snap=await resume(client,sid)
            return checked_session_folder(snap['info'],runner.home,profile,sid)
    manager=Deferred(Exchange(runner,profile,lambda sid:asyncio.run(current(sid))))
    ctx.on_unload(manager.close)
    def serve(params,*,session_id=None,**_):
        try:
            request={k:v for k,v in params.items() if k not in ('profile','session_id')}
            return manager.call(session_id,request)
        except Exception as e:
            # Never expose private host paths, connection details, process output or raw exceptions.
            if isinstance(e,UnresolvedLFS):
                result={'error':'Git LFS content missing. Fetch the assets and rescan, or leave them out.','file_problem':'assets'}
                # Only this profile's reviewed inventory may identify source files.
                if params.get('action')=='freeze':
                    result.update(missing=e.paths[:32],missing_count=len(e.paths))
                return result
            msg=str(e) if isinstance(e,ValueError) else ''
            if isinstance(e,OSError) and e.errno in (errno.ENOSPC,errno.EDQUOT):
                msg='Insufficient space for this project'
            allowed_messages={'A local terminal workspace is required. Check the profile or update its gateway',
                'Session profile changed','Choose a project folder','Project changed since review','Directory changed since review','Wrong project base',
                'Insufficient space for this project','Changed paths need manual review','Review changed before integration',
                'Active project changed','Worker project changed','Damaged chunk','Damaged manifest','Invalid project manifest',
                'Use a private directory','Choose a project folder, not a home or Hermes data folder','Delegation paused',
                'Linked Work is not empty. Choose a different folder','Return has not been verified',
                'Git is required for workspaces','Select at least one file','Path collision','Not a regular project file',
                'This system cannot safely open a project','Return commit did not match','Unreviewable path in result',
                'Choose a project you own','Git operation unavailable','File operations are busy',
                'Review and exclude submodules before sharing this folder','Cannot read Git exclusions',
                'Cannot read Git index','Cannot read Git inventory','Invalid Git root','Invalid Git metadata',
                'Project inventory unavailable','Workspace moved','Workspace location changed','Return blocks need repair',
                'Project base did not match','Project changed during integration','Review partially applied',
                'Project changed or rollback failed; inspect affected files','Unable to create the patch'}
            result={'error':msg if msg in allowed_messages else 'Check the project, profile, and file permissions'}
            # Only known non-transient project failures end collection. Socket,
            # DB, and short-lived filesystem errors can recover on the next pass.
            if msg in ('Unreviewable path in result','Path collision','Not a regular project file',
                       'Worker project changed','Wrong project base','Return commit did not match','Workspace moved',
                       'Workspace location changed','Project base did not match','Invalid Git root','Invalid Git metadata',
                       'Project location changed','Damaged file','Return blocks need repair'):
                result['file_problem']='unsafe'
            elif msg=='Insufficient space for this project':
                result['file_problem']='space'
            elif msg in ('Git is required for workspaces','This system cannot safely open a project'):
                result['file_problem']='unsupported'
            elif (msg in ('Git operation unavailable','Unable to create the patch','Cannot read Git exclusions',
                          'Cannot read Git index','Cannot read Git inventory','Project inventory unavailable') or
                  isinstance(e,PermissionError)):
                result['file_problem']='failed'
            return result
    ctx.register_rpc('files',serve)
