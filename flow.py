"""Durable, profile-owned batches, device policy and fenced Desktop takeover.

The application owns the route. A gateway stores stable installation, profile and
session IDs only. Lease generations fence reports; stable remote request IDs
make an interrupted create or submit retry the *same* operation.
"""
import hashlib
import json
import re
import time
import unicodedata
import uuid


LEASE_SECONDS = 40
RELAY_STATES = ('sending', 'running', 'stopping', 'collecting')
PUBLIC_FIELDS = (
    'key', 'parent', 'parent_install', 'batch', 'slot', 'profile', 'install', 'state', 'turn',
    'stored', 'outcome', 'relay', 'protocol', 'proposal', 'title', 'pick', 'actual', 'progress',
    'updated', 'created', 'workspace', 'result', 'result_skipped', 'previous_result',
    'issue', 'retries', 'needs_receiver', 'label',
    'route_changed', 'file_issue', 'last_activity', 'limit', 'stop', 'grant', 'revision', 'task_hash',
)


def require(condition):
    if not condition:
        raise ValueError('Invalid or unauthorized Linked Work request')


def word(value):
    return isinstance(value, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', value)


def plain(value, limit):
    return (isinstance(value, str) and value.strip() and len(value) <= limit
            and all(unicodedata.category(c) not in ('Cc','Cf','Cs','Zl','Zp') for c in value))


def hexdigest(value):
    return isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value)


def seal(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def selection(pick, *, observed=False):
    require(isinstance(pick, dict) and set(pick) <= {'model', 'provider', 'reasoning'})
    if pick and not observed:
        require('model' in pick and 'provider' in pick)
    for key, value in pick.items():
        require(plain(value, {'model':320, 'provider':160, 'reasoning':32}[key]))
        require('://' not in value)
    if 'reasoning' in pick and not observed:
        require(pick['reasoning'] in ('none','minimal','low','medium','high','xhigh','max','ultra','persistent'))
    return pick


def confirm_snapshot(snap, job):
    info = snap.get('info') or {}
    pick = job.get('pick', {})
    current = {k: v for k,v in [('model',info.get('model')), ('provider',info.get('provider')),
                                ('reasoning',info.get('reasoning_effort') or info.get('reasoning_effort_wire'))] if v}
    selection(current, observed=True)
    if pick:
        p = pick['provider']
        require(current.get('model') == pick['model'])
        require(current.get('provider') == p or (current.get('provider') == 'custom:'+p
                and (info.get('launch_request') or {}).get('provider') == p))
        if 'reasoning' in pick:
            require(pick['reasoning'] == (current.get('reasoning') or info.get('reasoning_effort_wire') or 'none'))
    if info.get('profile_name'):
        require(info['profile_name'] == job['profile'])
    if job.get('cwd'):
        require(info.get('cwd') == job['cwd'] and info.get('terminal_backend') in ('local', None))
    return current


def record_route(job,result):
    """Use the settled turn, not the next session's current selection, to label a fallback."""
    actual=dict(job.get('actual') or {})
    changed=False
    for key,limit in [('model',320),('provider',160)]:
        value=result.get(key)
        if not plain(value,limit) or '://' in value or '@' in value:
            continue
        original=actual.get(key)
        if key=='provider' and original:
            # Hermes can return the adapter class ('custom') for a named
            # endpoint. It isn't a different destination or an endpoint ID.
            if value=='custom' and not changed and (not job.get('pick') or original.startswith('custom:')):
                continue
            if original.startswith('custom:') and original[7:]==value:
                continue
        if original and original!=value:
            changed=True
        actual[key]=value
    if changed:
        job['route_changed']=True
        actual.pop('reasoning',None)  # launch effort is not evidence for the replacement
    if actual:
        job['actual']=actual


def ensure_tables(db):
    db.execute('CREATE TABLE IF NOT EXISTS metadata (kind TEXT, id TEXT, body TEXT, PRIMARY KEY(kind,id))')
    db.execute('CREATE TABLE IF NOT EXISTS leases (key TEXT PRIMARY KEY, client TEXT, epoch INTEGER, expires REAL)')
    db.execute('CREATE INDEX IF NOT EXISTS work_due ON work(due)')


def metadata(db, kind, key, default=None):
    row = db.execute('SELECT body FROM metadata WHERE kind=? AND id=?', (kind,key)).fetchone()
    return json.loads(row[0]) if row else default


def remember(db, kind, key, data):
    db.execute('INSERT OR REPLACE INTO metadata(kind,id,body) VALUES(?,?,?)', (kind,key,json.dumps(data)))


def allowed(db, install, profile):
    policy = metadata(db,'policy','local',{})
    if not policy.get('enabled',True):return False
    excluded=policy.get('excluded',[])
    if not excluded:return True
    local=metadata(db,'local','endpoint')
    return not any((i==install and p in ('*',profile)) or
                   (local and i==local[0] and p in ('*',local[1])) for i,p in excluded)


def job_in(db, parent, key):
    row = db.execute('SELECT data FROM work WHERE parent=? AND key=?',(parent,key)).fetchone()
    require(row)
    return json.loads(row[0])


def store_job(db, job, due=None):
    job['updated']=time.time()
    job['revision']=job.get('revision',0)+1
    db.execute('UPDATE work SET data=?,version=version+1,due=? WHERE key=?',
               (json.dumps(job),due,job['key']))


def public_job(job):
    return {k:job[k] for k in PUBLIC_FIELDS if k in job}


def visible(db, job):
    row=public_job(job)
    if not allowed(db,job['install'],job['profile']):
        row['state']='blocked'
    elif job.get('protocol')==2 and job.get('relay') and job['state'] in RELAY_STATES and not job.get('issue'):
        last=job.get('updated',job['created'])
        if time.time()-last>2*LEASE_SECONDS:
            lease=db.execute('SELECT expires FROM leases WHERE key=?',(job['key'],)).fetchone()
            if not lease or lease[0]<time.time():
                row['issue']='No recent progress. Reconnect a Desktop that can reach both profiles.'
    return row


def check_job(job, peers):
    required={'install','profile','title','task','via'}
    require(isinstance(job,dict) and required <= set(job) <= required | {
        'label','pick','workspace','needs_receiver','limit','grant'})
    require(word(job['install']) and word(job['profile']))
    require(plain(job['task'],32000) and plain(job['title'],72))
    require(plain(job.get('label','Device'),160))
    require(job['via']=='relay' or (job['via']=='direct' and (job['install'],job['profile']) in peers))
    require(type(job.get('needs_receiver',False)) is bool)
    require('grant' not in job or hexdigest(job['grant']))
    require('limit' not in job or (type(job['limit']) is int and job['limit']>0))
    selection(job.get('pick',{}))
    if 'workspace' in job:
        spec=job['workspace']
        require(job.get('needs_receiver') and isinstance(spec,dict))
        if __package__:
            from .exchange import verify_spec
        else:
            from exchange import verify_spec
        verify_spec(spec)
        require(job['via']=='relay')


class Fleet:
    def policy(self, change=None):
        with self.db.write() as db:
            rules=metadata(db,'policy','local',{'enabled':True,'excluded':[]})
            if change is not None:
                if set(change)=={'enabled'}:
                    require(type(change['enabled']) is bool)
                    rules['enabled']=change['enabled']
                else:
                    require(set(change) in ({'install','blocked'}, {'install','target','blocked'}))
                    require(word(change['install']) and type(change['blocked']) is bool)
                    require('target' not in change or word(change['target']))
                    pair=[change['install'],change.get('target','*')]
                    rules['excluded']=[x for x in rules['excluded'] if x!=pair]
                    if change['blocked']:
                        rules['excluded'].append(pair)
                remember(db,'policy','local',rules)
                # Any in-flight worker must obtain a fresh lease before its next operation.
                db.execute('UPDATE leases SET expires=0,epoch=epoch+1')
            return rules

    def permits(self, install, target):
        with self.db.write() as db:
            return allowed(db,install,target)

    def propose(self,parent,batch,tasks):
        require(word(parent) and word(batch) and isinstance(tasks,list) and tasks)
        for task in tasks:
            limits={'machine':120,'task':32000,'profile':120,'model':320,'provider':160,
                    'upstream':120,'reasoning':30,'context':20,'title':72,'project':10}
            require(isinstance(task,dict) and {'machine','task'} <= set(task) <= set(limits))
            require(all(plain(v,limits[k]) for k,v in task.items()))
            require(task.get('project','none') in ('current','none'))
            require(task.get('context','standard') in ('standard','extended'))
        with self.db.write() as db:
            key=seal([parent,batch])
            previous=metadata(db,'proposal',key)
            require(previous is None or previous==tasks)
            remember(db,'proposal',key,tasks)

    def proposal(self,parent,batch):
        require(word(parent) and word(batch))
        with self.db.write() as db:
            return metadata(db,'proposal',seal([parent,batch]))

    def begin(self,parent,request):
        require(word(parent) and isinstance(request,dict))
        require(set(request)=={'batch','parent_install','digest','jobs'})
        batch=request['batch']
        require(word(batch) and request['parent_install']==self.install and hexdigest(request['digest']))
        require(isinstance(request['jobs'],list) and request['jobs'])
        for job in request['jobs']:
            check_job(job,self.peers)
        digest=seal(request)
        with self.db.write() as db:
            existing=db.execute('SELECT digest,data FROM work WHERE parent=? AND batch=? ORDER BY slot',
                                (parent,batch)).fetchall()
            if existing:
                require(all(d==digest for d,_ in existing))
                return [visible(db,json.loads(j)) for _,j in existing]
            rows=[]
            for i,job in enumerate(request['jobs']):
                require(allowed(db,job['install'],job['profile']))
                key=uuid.uuid4().hex
                body=dict(job,protocol=2,parent=parent,parent_install=self.install,key=key,batch=batch,task_hash=seal(job['task']),
                          proposal=request['digest'],slot=i+1,turn=1,state='reserved',created=time.time(),
                          relay=job['via']=='relay',revision=0)
                db.execute('INSERT INTO work(key,parent,batch,slot,digest,data,due) VALUES(?,?,?,?,?,?,NULL)',
                           (key,parent,batch,i,digest,json.dumps(body)))
                rows.append(public_job(body))
            return rows

    def reset_review(self,parent,batch,keys):
        # Only a wholly unstarted reservation can be reconsidered. Keep a
        # fence across reset: an older tab must not activate its replacement.
        require(word(parent) and word(batch) and isinstance(keys,list) and keys)
        with self.db.write() as db:
            entries=[json.loads(r[0]) for r in db.execute(
                'SELECT data FROM work WHERE parent=? AND batch=? ORDER BY slot',(parent,batch))]
            require(keys==[j['key'] for j in entries])
            # Activation transitions all reserved rows atomically. At least one
            # reservation must remain to distinguish this from a stopped run.
            require(any(j['state']=='reserved' for j in entries))
            require(all(j.get('protocol')==2 and j['parent_install']==self.install and
                        j['turn']==1 and not j.get('stored') and not j.get('admission') and
                        ((j['state']=='reserved' and not j.get('stop')) or
                         (j['state']=='cancelled' and j.get('stop') and j.get('outcome')=='cancelled'))
                        and allowed(db,j['install'],j['profile']) for j in entries))
            remember(db,'review-reset',seal([parent,batch]),True)
            db.execute('DELETE FROM work WHERE parent=? AND batch=?',(parent,batch))
            return {'ok':True}

    def activate(self,parent,batch,digest,keys=None):
        with self.db.write() as db:
            rows=db.execute('SELECT data FROM work WHERE parent=? AND batch=? ORDER BY slot',(parent,batch)).fetchall()
            require(rows)
            if keys is not None or metadata(db,'review-reset',seal([parent,batch])):
                require(keys==[json.loads(data)['key'] for (data,) in rows])
            jobs=[json.loads(data) for (data,) in rows]
            # A stop during review invalidates that launch, including an older
            # viewer's in-flight activation. Only a fresh review may proceed.
            if any(j['state']=='reserved' for j in jobs):
                require(all(j['state']=='reserved' and not j.get('stop') for j in jobs))
            for j in jobs:
                require(j['parent_install']==self.install and j.get('proposal')==digest and allowed(db,j['install'],j['profile']))
                if j['state']=='reserved':
                    j['state']='sending' if j['relay'] else 'launching'
                    store_job(db,j,None if j['relay'] else 0)

    def index(self,parent=None,batch=None,*,active=False,offset=0,size=None):
        require(type(offset) is int and offset>=0 and (size is None or type(size) is int and size>0))
        with self.db.write() as db:
            # Filtering after LIMIT would let a page of older jobs hide all newer-protocol work.
            sql="SELECT data FROM work WHERE json_extract(data,'$.protocol')=2 AND json_extract(data,'$.parent_install')=?"
            args=[self.install]
            if parent is not None:
                sql+=' AND parent=?'; args.append(parent)
            if batch is not None:
                sql+=' AND batch=?'; args.append(batch)
            if active:
                sql+=" AND json_extract(data,'$.state') IN ('sending','running','stopping','collecting') AND json_extract(data,'$.relay')=1"
            sql+=' ORDER BY rowid DESC' if not parent else ' ORDER BY rowid'
            if size is not None:
                sql+=' LIMIT ? OFFSET ?';args.extend([size,offset])
            entries=[]
            for (raw,) in db.execute(sql,args):
                job=json.loads(raw)
                if job.get('parent_install')==self.install and job.get('protocol')==2:
                    entries.append(visible(db,job))
            return entries

    def witness(self, stamp, profile, create=False):
        require(set(stamp)=={'key','owner','owner_profile','parent','install','target','digest'})
        require(stamp['install']==self.install and stamp['target']==profile and hexdigest(stamp['digest']))
        require(all(word(v) for v in stamp.values()))
        with self.db.write() as db:
            require(allowed(db,self.install,profile))
            require(allowed(db,stamp['owner'],stamp['owner_profile']))
            existing=metadata(db,'witness',stamp['key'])
            if existing:
                require(existing==stamp)
            if create and not existing:
                remember(db,'witness',stamp['key'],stamp)
            return bool(existing or create)

    def binding(self,stamp,profile,bind=None):
        require(self.witness(stamp,profile))
        with self.db.write() as db:
            require(allowed(db,self.install,profile))
            require(allowed(db,stamp['owner'],stamp['owner_profile']))
            current=metadata(db,'binding',stamp['key'],{})
            if bind is not None:
                require(set(bind) in ({'stored'},{'stored','turn','admission'}))
                require(word(bind['stored']) and bind['stored'].startswith('local-'))
                require(bind['stored']==current.get('stored',bind['stored']))
                if 'turn' in bind:
                    require(type(bind['turn']) is int and plain(bind['admission'],256))
                    require(bind==current or (bind['turn']==current.get('turn',0)+1
                                              and bind['admission']!=current.get('admission')))
                current.update(bind)
                remember(db,'binding',stamp['key'],current)
            return current

    def lease(self,parent,key,client):
        require(word(client) and word(key))
        with self.db.write() as db:
            j=job_in(db,parent,key)
            require(j.get('protocol')==2 and j.get('relay') and j['parent_install']==self.install)
            if j['state'] not in RELAY_STATES or not allowed(db,j['install'],j['profile']):
                return None
            current=db.execute('SELECT client,epoch,expires FROM leases WHERE key=?',(key,)).fetchone()
            now=time.time()
            if current and current[0]!=client and current[2]>now:
                return None
            epoch=1 if not current else current[1]+int(current[0]!=client or current[2]<=now)
            db.execute('INSERT OR REPLACE INTO leases(key,client,epoch,expires) VALUES (?,?,?,?)',
                       (key,client,epoch,now+LEASE_SECONDS))
            return dict(public_job(j),epoch=epoch,task=j.get('task'),admission=j.get('admission'),
                        nonce='lw-'+key,stop_sent=j.get('stop_sent',False),receipt_routes=True,asset_errors=True,
                        retry_return=j.get('retry_return',False),return_details=True)

    def retry_files(self,parent,key,turn):
        # A collection retry reuses the completed receipt. It cannot run, charge
        # or wake an agent. The original turn must still own the worktree.
        with self.db.write() as db:
            j=job_in(db,parent,key)
            require(j.get('protocol')==2 and j.get('relay') and j['parent_install']==self.install)
            require(allowed(db,j['install'],j['profile']) and type(turn) is int and j['turn']==turn)
            require(j.get('workspace') and j.get('file_issue') and j.get('wake') and j.get('admission'))
            require(j['state']=='delivered' and j['outcome']=='completed')
            # Explicit retry authorizes only this file pass, never a new model
            # turn. A new Stop can still interrupt the collection itself.
            if j.pop('stop',False):j['worker_stopped']=True
            j.update(state='collecting',retry_return=True,progress='Retrying returned files')
            j.pop('file_issue',None)
            store_job(db,j)
            db.execute('UPDATE leases SET expires=0 WHERE key=?',(key,))
            return public_job(j)

    def report(self,parent,event):
        base={'key','epoch','client','turn'}
        require(base <= set(event) and type(event['turn']) is int and type(event['epoch']) is int)
        with self.db.write() as db:
            j=job_in(db,parent,event['key'])
            require(j.get('protocol')==2 and j['relay'] and j['parent_install']==self.install)
            require(allowed(db,j['install'],j['profile']) and j['turn']==event['turn'])
            lock=db.execute('SELECT client,epoch,expires FROM leases WHERE key=?',(j['key'],)).fetchone()
            require(lock and lock[:2]==(event['client'],event['epoch']) and lock[2]>time.time())
            require(j['state'] in RELAY_STATES)
            fields=set(event)-base
            due=None
            if fields=={'progress'}:
                require(plain(event['progress'],160))
                j.update(progress=event['progress'],last_activity=time.time())
                j.pop('issue',None)
            elif fields=={'issue'}:
                require(plain(event['issue'],160))
                j['issue']=event['issue']
            elif fields=={'cancelled'}:
                require(j.get('stop') and j['state']=='sending' and event['cancelled'] is True)
                j.update(state='cancelled',outcome='cancelled'); j.pop('task',None)
            elif fields=={'stored'}:
                require(j['state']=='sending' and word(event['stored']) and j.get('stored',event['stored'])==event['stored'])
                j['stored']=event['stored']
            else:
                require({'stored','admission'}<=fields and word(event['stored']) and plain(event['admission'],256))
                require(j.get('stored',event['stored'])==event['stored'])
                extra=fields-{'stored','admission'}
                if j['state']=='sending':
                    require(extra in (set(),{'actual'}))
                    j.update(state='stopping' if j.get('stop') else 'running',actual=selection(event.get('actual',{}),observed=True),
                             stored=event['stored'],admission=event['admission'],last_activity=time.time())
                    j.pop('task',None);j.pop('progress',None)
                else:
                    require(j['admission']==event['admission'])
                    if extra=={'stop_sent'}:
                        require(j['state']=='stopping' and event['stop_sent'] is True)
                        j['stop_sent']=True
                    else:
                        require(extra-{'used'} in ({'outcome','reply'},{'outcome','reply','result'},
                                {'outcome','reply','result','result_skipped'},{'outcome','reply','file_issue'}))
                        if 'used' in event:
                            require(isinstance(event['used'],dict) and set(event['used'])<={'model','provider'})
                            record_route(j,event['used'])
                        require(word(event['outcome']) and isinstance(event['reply'],str) and len(event['reply'])<=16100)
                        if 'result' in event:
                            require('workspace' in j and event['outcome']=='completed' and hexdigest(event['result']))
                            skipped=event.get('result_skipped',0)
                            require(type(skipped) is int and 0<=skipped<=2**53-1)
                            if skipped:j['result_skipped']=skipped
                            j['result']=event['result']
                            # Freeze the wording with the return. A user can apply before
                            # the parent accepts the wake, including during a retry.
                            j['return_notice']='Returned for review; not applied automatically.'
                            j.pop('previous_result',None)
                        if 'file_issue' in event:
                            require(j.get('workspace') and event['outcome']=='completed')
                            require(event['file_issue'] in ('unsafe','space','unsupported','failed','stopped','assets'))
                            j['file_issue']=event['file_issue']
                        j.pop('progress',None)
                        if j.pop('retry_return',False):
                            require(event['outcome']=='completed' and ('result' in event or 'file_issue' in event))
                            j['state']='delivered'
                        else:
                            j.update(state='returning',outcome=event['outcome'],reply=event['reply'])
                            due=0
                j.pop('issue',None)
            store_job(db,j,due)
            if fields!={'progress'}:
                db.execute('UPDATE leases SET expires=0 WHERE key=?',(j['key'],))
            return public_job(j)
