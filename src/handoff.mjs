// The originating profile owns job state. A worker retains independent proof of the
// operator's review, so a new Desktop can take over without copying connection secrets.
import { clean } from './core.mjs'
import { fingerprint, localSession } from './links.mjs'
import { verify } from './dispatch.mjs'
import { checkWorker } from './relay.mjs'
import { targetsOf, locate, sameRoute, capability, boundedMap, pluginRequest, packageName } from './setup.mjs'
import { launchOptions, checkPick, fetchModels } from './models.mjs'

function insist(ok, message='The linked thread no longer matches the review.') {
  if (!ok) throw Error(message)
}
const activeStates = ['sending','running','stopping','collecting']
const ownerOf = (parent,job) => job.parent_install===parent.install && job.parent===parent.stored &&
  localSession(job.parent) && job.protocol===2 && clean(job.key,128) && /^[a-zA-Z0-9_.-]+$/.test(job.key)

export function backendConsent(policy,install,profile) {
  return policy?.enabled===true && Array.isArray(policy.excluded) &&
    !policy.excluded.some(([i,p])=>i===install && (p==='*' || profile===p))
}

function canRoute(ctx,target) {
  return target && ctx.active() && ctx.settings.allows(target.install,target.route.targetProfile)
}

export async function collectJobs(ctx,origin,active=false) {
  await verify(ctx.host,origin)
  const map=new Map()
  let offset=0
  for (;;) {
    const page=await pluginRequest(ctx.host,origin,'index',{offset,active})
    insist(Array.isArray(page.jobs) && (!page.more || page.jobs.length>0))
    for (const row of page.jobs) {
      insist(ownerOf({...origin,stored:row.parent},row))
      map.set(row.key,row)
    }
    offset+=page.jobs.length
    if (!page.more) return [...map.values()]
  }
}

export function attachJobs(jobs,targets) {
  return jobs.map(job=>{
    const destination=locate(targets,job.install,job.profile)
    return {...job,route:destination?.route,display:destination?.label || job.label || 'Offline',id:job.stored}
  })
}

async function grantDigest(parent,job) {
  return fingerprint([parent.install,parent.route.targetProfile,parent.stored,job.batch,job.slot,
    job.install,job.profile,job.title,job.task_hash,job.pick?.provider,job.pick?.model,job.pick?.reasoning,
    job.workspace?.snapshot,job.workspace?.strategy,job.workspace?.repository,job.limit,job.needs_receiver])
}

export async function grantStamp(parent,job) {
  insist(ownerOf(parent,job) && job.grant===await grantDigest(parent,job))
  return {key:job.key,owner:parent.install,owner_profile:parent.route.targetProfile,parent:parent.stored,
    install:job.install,target:job.profile,digest:job.grant}
}

async function permission(ctx,parent,job,target,create=false) {
  const stamp=await grantStamp(parent,job)
  insist(canRoute(ctx,parent) && canRoute(ctx,target))
  await verify(ctx.host,target)
  if (job.needs_receiver) {
    const receipt=await pluginRequest(ctx.host,target,'witness',{stamp,create})
    insist(receipt?.ok)
    return async bind=>{
      const dest=bind ? {...target,stored:bind.stored} : target
      const result=await pluginRequest(ctx.host,dest,'binding',{stamp,...(bind?{bind}:{})})
      insist(result?.ok && (!bind || result.stored===bind.stored))
      return result
    }
  }
  // Ordinary worker-only profiles do not need a plugin. No remote record means no
  // implicit authority on another computer. Only a fresh user review can enable that.
  return localPermit(ctx,stamp,create)
}

function localPermit(ctx,stamp,create=false) {
  const id='permit-'+stamp.key
  const existing=ctx.storage.get(id,null)
  const value=JSON.stringify(stamp)
  if (create && !existing) insist(ctx.storage.set(id,{value})!==false)
  if(ctx.storage.get(id,null)?.value!==value)
    throw Object.assign(Error('This relay needs the Desktop that approved it.'),{linkedReason:'Resume on the approving Desktop'})
  return async bind=>{
    const row=ctx.storage.get(id,null)
    insist(row?.value===value && (!bind || !row.stored || row.stored===bind.stored))
    if (bind) insist(ctx.storage.set(id,{...row,...bind})!==false)
    return ctx.storage.get(id,null)
  }
}

export async function receiverInfo(host,target) {
  let caps
  try { caps=await capability(host,target) } catch {
    // Do not mistake a disconnected, incompatible or disabled receiver for a clean worker.
    const result=await host.requestProfile(target.route,'plugins.manage',{profile:target.route.targetProfile,action:'list'},20000)
    insist(result.plugins?.every(p=>p.name!==packageName && p.key!==packageName),'Check this profile in Linked Work settings.')
    return null
  }
  insist(caps.protocol===2 && caps.available!==false,'Update or enable Linked Work on this profile.')
  return caps
}

async function validateRoute(ctx,targets,choice,policy) {
  const {target,pick,workspace}=choice
  const current=locate(targets,target.install,target.route.targetProfile)
  insist(sameRoute(current,target) && current.label===target.label && canRoute(ctx,current))
  insist(backendConsent(policy,target.install,target.route.targetProfile))
  await checkWorker(ctx.host,target)
  const receiver=await receiverInfo(ctx.host,target)
  if (workspace) insist(receiver?.workspace===1)
  if (pick?.model) {
    const catalog=await fetchModels(ctx.host,target)
    const matches=catalog.filter(m=>m.provider===pick.provider && m.model===pick.model)
    insist(matches.length===1 && (!pick.reasoning || matches[0].efforts.includes(pick.reasoning)))
  }
  return !!receiver
}

export async function startReviewed(ctx,{parent,batch,items,choices,focused,authorize}) {
  const {host}=ctx
  const targets=targetsOf(await host.agents())
  const current=locate(targets,parent.install,parent.route.targetProfile)
  insist(sameRoute(current,parent) && canRoute(ctx,parent) && focused() && localSession(parent.stored))
  insist(items?.length && items.length===choices.length && clean(batch,64))
  await verify(host,parent)
  const [cap,policy,digest]=await Promise.all([capability(host,parent),pluginRequest(host,parent,'policy'),fingerprint(items)])
  insist(cap.protocol===2 && cap.available!==false && cap.relay!==false)
  const jobs=await boundedMap(choices,4,async (choice,i)=>{
    const {target,pick,workspace}=choice
    const item=items[i]
    const receiver=await validateRoute(ctx,targets,choice,policy)
    const via=!workspace && cap.peers?.some(p=>p.install===target.install && p.profile===target.route.targetProfile)?'direct':'relay'
    const spec={install:target.install,profile:target.route.targetProfile,label:target.label,via,
      task:item.task,title:item.title,pick:launchOptions(pick),needs_receiver:receiver,
      ...(workspace?{workspace}:{}),...(choice.limit?{limit:choice.limit}:{})}
    spec.grant=await grantDigest(parent,{...spec,batch,slot:i+1,task_hash:await fingerprint(spec.task)})
    return spec
  })
  const recheck=()=>insist(focused() && canRoute(ctx,parent) && choices.every(c=>canRoute(ctx,c.target)))
  if(authorize)insist(await authorize())
  recheck()
  const request={batch,parent_install:parent.install,digest,jobs}
  const {jobs:rows}=await pluginRequest(host,parent,'begin',request)
  insist(rows?.length===jobs.length)
  for(const [i,row] of rows.entries()) {
    insist(row.slot===i+1 && row.batch===batch && row.proposal===digest && row.grant===jobs[i].grant && ownerOf(parent,row))
  }
  if(rows.every(r=>r.state!=='reserved'))return rows
  insist(rows.every(r=>r.state==='reserved' && !r.stop))
  await boundedMap(rows,4,async (row,i)=>{
    recheck()
    if((row.relay || row.needs_receiver) && row.state==='reserved') {
      await permission(ctx,parent,row,choices[i].target,true)
      if(row.workspace)await ctx.files.authorize(host,parent,row,choices[i].target)
    }
  })
  recheck()
  const devices=choices.map(({target})=>({label:target.label,install:target.install,profiles:[target.route.targetProfile]}))
  await pluginRequest(host,parent,'roster',{devices})
  if(authorize)insist(await authorize())
  recheck()
  // Activation is repeatable for the identical reservation. A dropped response is
  // reconciled by reading this batch; it never falls through to a manual launch.
  const result=await pluginRequest(host,parent,'activate',{batch,digest,keys:rows.map(r=>r.key)})
  return result.jobs
}

// Only resume the immutable review with the original receiver's proof. Never
// write a new witness from a restored transcript or fall back to another route.
export async function resumeReviewed(ctx,{parent,batch,items,rows,focused}) {
  const {host}=ctx
  insist(focused() && canRoute(ctx,parent) && rows.length>0 && items.length===rows.length)
  const targets=targetsOf(await host.agents())
  insist(sameRoute(locate(targets,parent.install,parent.route.targetProfile),parent))
  await verify(host,parent)
  const digest=await fingerprint(items)
  const [cap,policy]=await Promise.all([capability(host,parent),pluginRequest(host,parent,'policy')])
  insist(cap.protocol===2 && cap.available!==false && cap.relay!==false)
  const choices=await boundedMap(rows,4,async (job,i)=>{
    const item=items[i]
    insist(job.batch===batch && job.slot===i+1 && job.state==='reserved' && job.proposal===digest &&
      job.title===item.title && job.task_hash===await fingerprint(item.task))
    const stamp=await grantStamp(parent,job)
    const target=locate(targets,job.install,job.profile)
    insist(canRoute(ctx,target) && focused())
    const present=await validateRoute(ctx,targets,{target,pick:job.pick,workspace:job.workspace},policy)
    insist(present===job.needs_receiver)
    if(job.relay || job.needs_receiver)await permission(ctx,parent,job,target)
    if(!job.relay)insist(!job.workspace && cap.peers?.some(p=>p.install===job.install && p.profile===job.profile))
    if(job.workspace)insist((await pluginRequest(host,target,'files',{action:'covered',stamp,workspace:job.workspace})).ok)
    return target
  })
  insist(focused() && canRoute(ctx,parent) && choices.every(t=>canRoute(ctx,t)))
  const result=await pluginRequest(host,parent,'activate',{batch,digest,keys:rows.map(r=>r.key)})
  return result.jobs
}

async function scopedCall(ctx,target,method,params) {
  insist(canRoute(ctx,target))
  return ctx.host.requestProfile(target.route,method,{profile:target.route.targetProfile,...params},25000)
}

function verifiedSession(snap,target,expected) {
  const sid=snap?.stored_session_id
  insist(localSession(sid) && snap.session_id===sid && (!expected || expected===sid) &&
    (!snap.info?.profile_name || snap.info.profile_name===target.route.targetProfile))
  return sid
}

async function verifyLaunch(scope,snap,cwd){
  if(cwd && snap.info?.terminal_backend==null) {
    insist(cwd===snap.info?.cwd)
    await scope.ctx.files.verifyFolder(scope,snap.stored_session_id,cwd)
    return checkPick(snap,scope.job.pick)
  }
  return checkPick(snap,scope.job.pick,cwd)
}

function pendingReceipt(snap,sid,submission,task) {
  let matched=null
  for(const rows of [snap.pending,snap.pending_submissions]){
    const pending=(rows||[]).filter(r=>r.input_id===submission)
    if(!pending.length)continue
    const row=pending[0]
    insist(pending.length===1 && row.ref?.session_id===sid && row.text===task && clean(row.admission_id,256) &&
      ['started','queued','unknown'].includes(row.status) && (!matched || row.admission_id===matched.admission_id))
    matched=row
  }
  return matched
}

async function startTurn(scope) {
  const {ctx,parent,target,job,binding,bound,report,send,guard}=scope
  insist(clean(job.task,32000))
  if (job.turn===1) insist(job.task_hash===await fingerprint(job.task))
  if (bound.turn===job.turn) {
    insist(bound.admission && localSession(bound.stored))
    const recovered=await send('session.resume',{session_id:bound.stored,omit_messages:true})
    verifiedSession(recovered,target,bound.stored)
    return report({stored:bound.stored,admission:bound.admission,actual:checkPick(recovered,job.pick)})
  }
  insist((bound.turn||0)===job.turn-1)
  if(job.stop && !bound.stored)return report({cancelled:true})
  let cwd
  if(job.workspace && !job.stop) {
    const ready=await ctx.files.prepare(scope)
    if(!ready)return
    cwd=ready.cwd
    insist(clean(cwd,4096))
  }
  let sid=bound.stored
  if(!sid) {
    insist(job.turn===1 && !job.stored)
    await guard()
    const created=await send('session.create',{request_id:'lw-'+job.key,...launchOptions(job.pick),
      ...(cwd?{cwd,cwd_explicit:true}:{})})
    sid=verifiedSession(created,target)
    await verifyLaunch(scope,created,cwd)
    await binding({stored:sid})
    try { await send('session.title',{session_id:sid,title:job.title}) } catch { /* decorative only */ }
  }
  const snap=await send('session.resume',{session_id:sid,omit_messages:true})
  verifiedSession(snap,target,sid)
  const submission_id=`lw-${job.key}-${job.turn}`
  let rec=pendingReceipt(snap,sid,submission_id,job.task)
  if(!rec && job.stop) {
    await guard()
    // A lost submit acknowledgement can race a completed turn. Only an
    // explicit pre-admission tombstone proves there is no receipt to read.
    rec=await send('prompt.cancel',{session_id:sid,input_id:submission_id})
    insist(rec.ref?.session_id===sid)
    if(rec.admission_id==='' && rec.status==='terminal' && rec.outcome==='cancelled')return report({cancelled:true})
  }
  const actual=await verifyLaunch(scope,snap,cwd)
  if(!rec){
    if(snap.running || snap.queue_held || snap.pending?.length || snap.pending_submissions?.length || snap.prompts?.length || snap.open_requests?.length)
      return report({progress:'Waiting for this thread to be idle'})
    await guard()
    rec=await send('prompt.submit',{session_id:sid,submission_id,text:job.task})
  }
  insist(rec.ref?.session_id===sid && clean(rec.admission_id,256))
  const receipt={stored:sid,admission:rec.admission_id}
  await binding({...receipt,turn:job.turn})
  await report({...receipt,actual})
}

function workerProgress(snap,rec) {
  if(rec.status==='queued')return 'Queued'
  if(!Number.isSafeInteger(rec.execution_generation) || snap.execution_generation!==rec.execution_generation)return 'Working'
  if(snap.prompts?.length || snap.open_requests?.length || snap.pending_connection)return 'Needs you'
  const rows=snap.todo_state?.todos
  if(!Array.isArray(rows))return 'Working'
  const steps=rows.filter(r=>['pending','in_progress','completed'].includes(r?.status))
  const done=steps.filter(r=>r.status==='completed').length
  return steps.length?`Worker checklist · ${done} of ${steps.length} complete`:'Working'
}

async function readTurn(scope) {
  const {job,bound,report,send,guard}=scope
  insist(job.admission && bound.admission===job.admission && job.turn===bound.turn && bound.stored===job.stored)
  const address={session_id:bound.stored,admission_id:bound.admission}
  const receipt={stored:bound.stored,admission:bound.admission}
  // The owner has already delivered this exact completed turn. The gateway may
  // have expired its receipt; file recovery must not depend on a second lookup.
  if(job.retry_return){
    insist(job.workspace && job.outcome==='completed' && ['collecting','stopping'].includes(job.state))
    return finishTurn(scope,receipt,job.outcome,'')
  }
  const rec=await send('prompt.receipt',{...address,include_result:true})
  insist(rec.ref?.session_id===bound.stored && rec.admission_id===bound.admission)
  if(['started','queued'].includes(rec.status)) {
    if(job.state==='stopping' && !job.stop_sent) {
      await guard()
      await send('prompt.cancel',address)
      return report({...receipt,stop_sent:true})
    }
    if (!job.last_activity || Date.now()/1000-job.last_activity>12 || !job.progress) {
      const snap=await send('session.resume',{session_id:bound.stored,omit_messages:true})
      verifiedSession(snap,scope.target,bound.stored)
      return report({progress:workerProgress(snap,rec)})
    }
    return
  }
  insist(['terminal','unknown'].includes(rec.status))
  const message=Array.from(String(rec.result?.final_response || ''))
  const reply=message.length<=16000?message.join(''):message.slice(0,16000).join('')+'… [shortened; open the thread]'
  const outcome=rec.outcome || 'unknown'
  if(job.receipt_routes){
    const used={}
    for(const [key,limit] of [['model',320],['provider',160]]){
      const value=rec.result?.[key]
      if(clean(value,limit) && !value.includes('://') && !value.includes('@'))used[key]=value
    }
    if(Object.keys(used).length)receipt.used=used
  }
  return finishTurn(scope,receipt,outcome,reply)
}

async function finishTurn(scope,receipt,outcome,reply){
  const {job,ctx,report}=scope
  if (job.workspace && outcome==='completed') {
    if(job.state==='stopping' || (job.stop && !job.retry_return))receipt.file_issue='stopped'
    else try {
      const result=await ctx.files.collect(scope)
      if(!result)return
      receipt.result=typeof result==='string'?result:result.ref
      if(job.return_details && Number.isSafeInteger(result.skipped) && result.skipped>0)receipt.result_skipped=result.skipped
    } catch (e) {
      // A broken return tree is not a failed agent turn. Keep the text, preserve
      // the worker's copy and allow a separate, user-initiated file-only retry.
      if(!['unsafe','space','unsupported','failed','assets'].includes(e?.fileProblem))throw e
      receipt.file_issue=e.fileProblem==='assets' && !job.asset_errors?'unsafe':e.fileProblem
    }
  }
  return report({...receipt,outcome,reply})
}

export async function advanceRelay(ctx,parent,entry,targets) {
  const {host,client}=ctx
  const target=locate(targets,entry.install,entry.profile)
  const valid=()=>canRoute(ctx,parent) && canRoute(ctx,target)
  insist(valid() && ownerOf(parent,entry) && entry.relay && activeStates.includes(entry.state))
  // An observer which cannot relay a worker-only job must never hold up the
  // approving Desktop. Recheck the authoritative lease below before any send.
  if(entry.needs_receiver===false)localPermit(ctx,await grantStamp(parent,entry))
  await verify(host,parent)
  const acquire=async()=>{
    insist(valid())
    return (await pluginRequest(host,parent,'lease',{key:entry.key,client})).job
  }
  const job=await acquire()
  if(!job)return 'occupied'
  insist(ownerOf(parent,job) && job.key===entry.key && job.grant===entry.grant && job.install===entry.install &&
    job.profile===entry.profile && job.relay && Number.isSafeInteger(job.turn) && job.turn>0 && activeStates.includes(job.state))
  const report=fields=>{
    insist(valid())
    return pluginRequest(host,parent,'report',{key:entry.key,turn:job.turn,client,epoch:job.epoch,...fields})
  }
  const guard=async()=>{
    const fresh=await acquire()
    insist(fresh && fresh.epoch===job.epoch && fresh.turn===job.turn && fresh.state===job.state &&
      fresh.task===job.task && fresh.grant===job.grant && fresh.stop===job.stop && valid())
    await verify(host,target)
  }
  const release=await host.retainProfile?.(target.route)
  try {
    await checkWorker(host,target)
    const binding=await permission(ctx,parent,job,target)
    const bound=await binding()
    insist(!job.stored || (localSession(job.stored) && bound.stored===job.stored))
    const send=(method,params)=>{
      insist(valid())
      return scopedCall(ctx,target,method,params)
    }
    const scope={parent,job,ctx,target,bound,binding,report,send,guard}
    try {return await (job.state==='sending'?startTurn(scope):readTurn(scope))}
    catch(e){
      if(e.linkedReason && !e.fileProblem && valid())await report({issue:e.linkedReason}).catch(()=>{})
      throw e
    }
  } finally {release?.()}
}
