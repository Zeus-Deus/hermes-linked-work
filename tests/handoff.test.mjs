import test from 'node:test'
import assert from 'node:assert/strict'
import { startReviewed, advanceRelay, collectJobs, backendConsent, attachJobs } from '../src/handoff.mjs'
import { targetsOf,settingsStore } from '../src/setup.mjs'
import { fingerprint } from '../src/links.mjs'

function lab() {
  const fleet={sources:[{connectionId:'west',installId:'alpha',label:'Studio',reachable:true},{connectionId:'east',installId:'beta',label:'Laptop',reachable:true}],agents:[
    {connectionId:'west',connectionKind:'remote',connectionLabel:'Studio',profile:'a',targetProfile:'design'},
    {connectionId:'east',connectionKind:'local',connectionLabel:'Laptop',profile:'default'}]}
  const calls=[],records=[],permits=new Map(),storage=new Map(),settings=settingsStore(storage)
  const [worker,origin]=targetsOf(fleet),parent={...origin,stored:'local-chat'}
  const model='claude/opus',provider='hub'
  const items=[{machine:'Studio',task:'Review',title:'Review',model:'Opus',provider:'AI Gateway',upstream:'Claude Code',reasoning:'high'}]
  const choices=[{target:worker,pick:{model,provider,reasoning:'high'}}]
  const state={started:false,finished:false,lose:false,cancelled:false,changed:false}
  const snapshot=()=>({session_id:'local-test',stored_session_id:'local-test',info:{model:state.changed?'other':model,provider,profile_name:'design',reasoning_effort:'high',terminal_backend:'local',cwd:'/work'},revision:0})
  const host={agents:async()=>structuredClone(fleet),requestProfile:async (route,method,args)=>{
    calls.push({route,method,args})
    const source=fleet.sources.find(s=>s.connectionId===route.connectionId)
    if(!source?.reachable)throw Error('offline')
    assert.equal(args.profile,method==='runtime.describe'?undefined:route.targetProfile)
    if(method==='profiles.list')return {install_id:source.actual || source.installId}
    if(method==='runtime.describe')return {capabilities:['durable-admission-v1']}
    if(method==='model.options')return {providers:[{name:'AI Gateway',slug:provider,models:[model]}]}
    if(method==='session.create'){
      assert.equal(args.title,undefined);assert.equal(args.provider,provider);assert.equal(args.reasoning,'high');assert.equal(args.model,model)
      return snapshot()
    }
    if(method==='session.title')return {ok:true}
    if(method==='session.resume')return snapshot()
    if(method==='prompt.submit'){
      assert.equal(args.session_id,'local-test');assert.equal(args.text,'Review')
      if(state.started)assert.equal(args.submission_id,state.started)
      state.started=args.submission_id
      if(state.lose){state.lose=false;throw Error('lost acknowledgement')}
      return {admission_id:'receipt-1',ref:{session_id:'local-test'}}
    }
    if(method==='prompt.receipt')return {ref:{session_id:'local-test'},admission_id:state.badReceipt?'other':'receipt-1',status:state.finished?'terminal':'started',outcome:'completed',result:{final_response:'Done'}}
    if(method==='prompt.cancel'){assert.equal(args.admission_id,'receipt-1');state.cancelled=true;return {ok:true}}
    const action=method.split('.').at(-1)
    if(action==='capabilities')return {protocol:2,workspace:1,install:source.installId,profile:route.targetProfile,available:true,peers:[]}
    if(action==='policy')return {enabled:true,excluded:[]}
    if(action==='witness'){
      if(args.create)permits.set(args.stamp.key,{stamp:structuredClone(args.stamp)})
      const grant=permits.get(args.stamp.key)
      return {ok:JSON.stringify(grant?.stamp)===JSON.stringify(args.stamp)}
    }
    if(action==='binding'){
      const permit=permits.get(args.stamp.key)
      if(args.bind){assert.ok(!permit.stored||permit.stored===args.bind.stored);Object.assign(permit,args.bind)}
      return {...permit,ok:true}
    }
    assert.equal(source.installId,'beta')
    if(action==='begin'){
      assert.equal(args.session_id,parent.stored)
      if(!records.length)for(const [i,spec] of args.jobs.entries()) records.push({...spec,task_hash:await fingerprint(spec.task),key:'k'+i,slot:i+1,batch:args.batch,parent:parent.stored,parent_install:parent.install,protocol:2,proposal:args.digest,state:'reserved',relay:spec.via==='relay',turn:1,nonce:'lw-k'+i})
      return {jobs:structuredClone(records)}
    }
    if(action==='activate'){for(const j of records)if(j.state==='reserved')j.state='sending';return {jobs:structuredClone(records)}}
    if(action==='batch'||action==='index')return {jobs:structuredClone(records)}
    if(action==='roster')return {}
    if(action==='lease')return {job:{...records[0],epoch:1,receipt_routes:true,asset_errors:true}}
    if(action==='report'){
      const j=records[0]
      if(args.stored)j.stored=args.stored
      if(args.admission)Object.assign(j,{state:'running',admission:args.admission})
      if(args.outcome)Object.assign(j,{state:'returning',reply:args.reply})
      return {...j}
    }
    throw Error('unexpected '+method)
  }}
  const context={host,settings,storage,client:'first',active:()=>true}
  const launch=()=>startReviewed(context,{parent,batch:'round',items,choices,focused:()=>true})
  const tick=(client='first')=>advanceRelay({...context,client,storage:client==='first'?storage:new Map()},parent,structuredClone(records[0]),targetsOf(fleet))
  return {host,fleet,context,worker,parent,settings,permits,calls,records,state,launch,tick,choices,items}
}

test('automatic starts recheck the coordinator before reservation and activation',async()=>{
  for(const revoke of [1,2]){
    const l=lab();let checks=0
    await assert.rejects(startReviewed(l.context,{parent:l.parent,batch:'round',items:l.items,
      choices:l.choices,focused:()=>true,authorize:async()=>++checks!==revoke}))
    assert.equal(checks,revoke)
    assert.equal(l.records.length,revoke===1?0:1)
    assert(!l.calls.some(c=>c.method.endsWith('.activate') || c.method==='prompt.submit'))
  }
})

test('no dispatch before a review; recover bindings on a new client after loss of the submit acknowledgement',async()=>{
  const l=lab();assert.equal(l.calls.length,0)
  await l.launch();assert.equal(l.records[0].state,'sending');assert.equal(l.state.started,false)
  l.state.lose=true
  await assert.rejects(l.tick(),/lost acknowledgement/)
  l.fleet.sources[0].connectionId='new-id';l.fleet.agents[0].connectionId='new-id'
  await l.tick('second');assert.equal(l.records[0].state,'running')
  const recalled=await collectJobs(l.context,l.parent)
  const rows=attachJobs(recalled,targetsOf(l.fleet))
  assert.equal(rows[0].route.connectionId,'new-id');assert.equal(rows[0].stored,'local-test')
  l.state.finished=true;await l.tick('second')
  assert.equal(l.records[0].reply,'Done');assert.equal(l.records[0].state,'returning')
  assert.equal(l.calls.filter(c=>c.method==='session.create').length,1)
  assert.equal(new Set(l.calls.filter(c=>c.method==='prompt.submit').map(c=>c.args.submission_id)).size,1)
})

test('a different Desktop never acquires the lease for a plugin-free worker it cannot serve',async()=>{
  const l=lab(),original=l.host.requestProfile
  l.host.requestProfile=async (...args)=>{
    if(args[0].connectionId==='west'){
      if(args[1].endsWith('.capabilities'))throw Error('not installed')
      if(args[1]==='plugins.manage')return {plugins:[]}
    }
    return original(...args)
  }
  await l.launch();assert.equal(l.records[0].needs_receiver,false)
  await assert.rejects(l.tick('other'),/Desktop that approved it/)
  assert.equal(l.calls.filter(c=>c.method.endsWith('.lease')).length,0)
  assert.equal(l.state.started,false)
  const permit=l.context.storage.get('permit-k0')
  l.context.storage.set('permit-k0',{value:'stale'})
  await assert.rejects(l.tick(),/Desktop that approved it/)
  assert.equal(l.calls.filter(c=>c.method.endsWith('.lease')).length,0)
  l.context.storage.set('permit-k0',permit);await l.tick()
  assert.equal(l.records[0].state,'running');assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
})

test('a direct route with a receiver persists permission and cannot resume after it goes missing',async()=>{
  const {resumeReviewed}=await import('../src/handoff.mjs')
  const l=lab(),original=l.host.requestProfile
  l.host.requestProfile=async (...args)=>{
    if(args[1].endsWith('.activate'))throw Error('offline')
    const r=await original(...args)
    if(args[1].endsWith('.capabilities'))r.peers=[{install:'alpha',profile:'design'}]
    return r
  }
  await assert.rejects(l.launch(),/offline/)
  assert.equal(l.records[0].via,'direct');assert.equal(l.permits.size,1)
  l.permits.clear()
  await assert.rejects(resumeReviewed(l.context,{parent:l.parent,batch:'round',items:l.items,rows:l.records,focused:()=>true}),
    /no longer matches/)
})

test('refuse changed installation, model, missing authority or brief substitution before sending',async()=>{
  for(const mutate of [l=>l.fleet.sources[0].actual='other',l=>l.settings.exclude('alpha',true),l=>l.state.changed=true,l=>l.permits.clear(),l=>l.records[0].task='replacement',l=>l.records[0].stored='local-other']){
    const l=lab();await l.launch();mutate(l);await assert.rejects(l.tick());assert.equal(l.state.started,false)
  }
})

test('stop and result address the approved worker admission, not a later user turn',async()=>{
  const l=lab();await l.launch();await l.tick()
  l.records[0].state='stopping';l.state.badReceipt=true
  await assert.rejects(l.tick());assert.equal(l.state.cancelled,false)
  l.state.badReceipt=false;await l.tick();assert.equal(l.state.cancelled,true)
})

test('the same device cannot be used to bypass a disabled profile rule',()=>{
  for(const p of [{enabled:false},{excluded:[['alpha','*']]},{excluded:[['alpha','design']]}])
    assert.equal(backendConsent(p,'alpha','design'),false)
  assert.equal(backendConsent({enabled:true,excluded:[['alpha','other']]},'alpha','design'),true)
})


async function terminalProject(error,stop=false) {
  const l=lab(), attempts=[]
  l.choices[0].workspace={snapshot:'e'.repeat(64),strategy:'snapshot'}
  l.context.files={authorize:async()=>{},prepare:async()=>({cwd:'/work'}),collect:async()=>{attempts.push(1);throw error}}
  await l.launch();await l.tick();l.state.finished=true
  if(stop)Object.assign(l.records[0],{state:'stopping',stop:true})
  return {l,attempts,report:()=>l.calls.filter(c=>c.method.endsWith('.report')).at(-1).args}
}

test('terminal unsafe project returns the text and a bounded file failure, not a forever-running task',async()=>{
  const {l,report}=await terminalProject(Object.assign(Error('do not expose'),{fileProblem:'unsafe'}))
  await l.tick();assert.equal(report().outcome,'completed');assert.equal(report().reply,'Done')
  assert.equal(report().file_issue,'unsafe');assert.equal(report().result,undefined)
  assert.doesNotMatch(JSON.stringify(report()),/do not expose/)
})

test('temporary return loss retries the transfer; stop ends collection even after the turn finished',async()=>{
  const {l,attempts,report}=await terminalProject(Error('connection interrupted'))
  await assert.rejects(l.tick(),/interrupted/);assert.equal(l.records[0].state,'running')
  Object.assign(l.records[0],{state:'stopping',stop:true});await l.tick()
  assert.equal(attempts.length,1);assert.equal(report().file_issue,'stopped');assert.equal(report().reply,'Done')
  assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
})


test('lost submit acknowledgement recovers the exact busy admission even when it needs a decision',async()=>{
  const l=lab(),original=l.host.requestProfile
  await l.launch();l.state.lose=true
  await assert.rejects(l.tick(),/lost acknowledgement/)
  const admitted={input_id:l.state.started,admission_id:'receipt-1',ref:{session_id:'local-test'},status:'started',text:'Review'}
  let pending=[{...admitted,input_id:'unrelated'}]
  l.host.requestProfile=async (...args)=>{
    const reply=await original(...args)
    return args[1]==='session.resume'?{...reply,running:true,pending,prompts:[{kind:'approval'}]}:reply
  }
  await l.tick('second');assert.equal(l.records[0].state,'sending')
  for(const delta of [{ref:{session_id:'other'}},{text:'other'},{admission_id:''},{status:'invalid'}]){
    pending=[{...admitted,...delta}];await assert.rejects(l.tick('second'))
    assert.equal(l.records[0].state,'sending')
  }
  pending=[admitted];await l.tick('second')
  assert.equal(l.records[0].admission,admitted.admission_id)
  assert.equal(l.records[0].state,'running')
  assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
})

test('a mirrored pending record can recover a lost ack, but contradictory admissions never can',async()=>{
  const l=lab(),original=l.host.requestProfile
  await l.launch();l.state.lose=true;await assert.rejects(l.tick(),/lost acknowledgement/)
  const row={input_id:l.state.started,admission_id:'receipt-1',ref:{session_id:'local-test'},status:'started',text:'Review'}
  let pending=[{...row,admission_id:'unrelated'}]
  l.host.requestProfile=async (...args)=>{
    const r=await original(...args)
    return args[1]==='session.resume'?{...r,pending,pending_submissions:[row],running:true}:r
  }
  await assert.rejects(l.tick());assert.equal(l.records[0].state,'sending')
  pending=[];await l.tick('second');assert.equal(l.records[0].admission,row.admission_id)
  assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
})

test('a late Stop after a lost reply preserves the completed admission, not a fictional cancellation',async()=>{
  for(const cancelled of [false,true]){
    const l=lab(),original=l.host.requestProfile
    await l.launch();l.state.lose=true;await assert.rejects(l.tick(),/lost acknowledgement/)
    Object.assign(l.records[0],{stop:true})
    let response={ref:{session_id:'local-other'},admission_id:'receipt-1',status:'terminal',outcome:'completed'}
    l.host.requestProfile=async (...args)=>{
      if(args[1]!=='prompt.cancel')return original(...args)
      assert.equal(args[2].input_id,l.state.started);return response
    }
    await assert.rejects(l.tick());assert.equal(l.records[0].state,'sending')
    response={...response,ref:{session_id:'local-test'},...(cancelled?{outcome:'cancelled',admission_id:''}:{})}
    await l.tick();const last=l.calls.filter(c=>c.method.endsWith('.report')).at(-1).args
    if(cancelled)assert.equal(last.cancelled,true)
    else {assert.equal(last.admission,'receipt-1');assert.equal(last.cancelled,undefined)}
    assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
  }
})

test('relay progress exposes only worker checklist counts from the active generation', async()=>{
  const l=lab(),original=l.host.requestProfile
  await l.launch();await l.tick()
  const checklist={todos:[{content:'private location',status:'completed'},{content:'private action',status:'in_progress'},
    {content:'cancelled',status:'cancelled'}]}
  let generation=8,prompts=[]
  l.host.requestProfile=async (...args)=>{
    const r=await original(...args)
    if(args[1]==='prompt.receipt')return {...r,execution_generation:8}
    if(args[1]==='session.resume')return {...r,execution_generation:generation,todo_state:checklist,prompts}
    return r
  }
  const progress=async()=>{
    await l.tick();const args=l.calls.filter(c=>c.method.endsWith('.report')).at(-1).args
    assert.doesNotMatch(JSON.stringify(args),/private/);return args.progress
  }
  assert.equal(await progress(),'Worker checklist · 1 of 2 complete')
  prompts=[{kind:'approval',command:'private command'}]
  assert.equal(await progress(),'Needs you')
  generation=9;assert.equal(await progress(),'Working')
})

test('an explicit model mismatch after creation tells the operator why no brief was sent',async()=>{
  const l=lab();await l.launch();l.state.changed=true
  await assert.rejects(l.tick(),e=>/model or workspace/i.test(e.linkedReason))
  assert.equal(l.state.started,false)
})


test('interrupt after approval: another Desktop can finish the exact witnessed launch without new grants',async()=>{
  const {resumeReviewed}=await import('../src/handoff.mjs')
  const l=lab(),original=l.host.requestProfile
  l.host.requestProfile=async (...args)=>{
    if(args[1].endsWith('.activate'))throw Error('offline')
    return original(...args)
  }
  await assert.rejects(l.launch(),/offline/)
  assert.equal(l.records[0].state,'reserved');assert.equal(l.state.started,false)
  assert.equal(typeof resumeReviewed,'function')
  l.host.requestProfile=original
  const recovery=(record=l.records,items=l.items)=>resumeReviewed({...l.context,storage:new Map()},
    {parent:l.parent,batch:'round',items,rows:record,focused:()=>true})
  await assert.rejects(recovery([{...l.records[0],title:'Other'}]))
  await assert.rejects(recovery(l.records,[{...l.items[0],task:'Changed'}]))
  await assert.rejects(recovery([{...l.records[0],needs_receiver:false}]))
  const stored=[...l.permits];l.permits.clear();await assert.rejects(recovery())
  assert.equal(l.records[0].state,'reserved')
  for(const [k,v] of stored)l.permits.set(k,v)
  l.fleet.sources[0].connectionId='fresh';l.fleet.agents[0].connectionId='fresh'
  await recovery();await l.tick('second');assert.equal(l.records[0].state,'running')
  assert.equal(l.calls.filter(c=>c.method.endsWith('.witness') && c.args.create).length,1)
  assert.deepEqual(l.calls.find(c=>c.method.endsWith('.activate')).args.keys,['k0'])
  assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
})


test('terminal routing reports only actual model and provider, never raw endpoint or account metadata',async()=>{
  const l=lab(),original=l.host.requestProfile
  await l.launch();await l.tick();l.state.finished=true
  l.host.requestProfile=async (...args)=>{
    const reply=await original(...args)
    if(args[1]==='prompt.receipt')Object.assign(reply.result,{model:'fallback-name',provider:'https://example.invalid',base_url:'https://private',account:'private'})
    return reply
  }
  await l.tick();const report=l.calls.filter(c=>c.method.endsWith('.report')).at(-1).args
  assert.deepEqual(report.used,{model:'fallback-name'});assert.doesNotMatch(JSON.stringify(report),/https:|account/)
})


test('a worker that cannot resolve a large asset still reports its text once',async()=>{
  const {l,report}=await terminalProject(Object.assign(Error('asset path'),{fileProblem:'assets'}))
  await l.tick()
  assert.equal(report().file_issue,'assets');assert.equal(report().reply,'Done');assert(!report().result)
})

test('follow-up verifies the bound folder without transferring the base again',async()=>{
  const {transfers}=await import('../src/transfer.mjs')
  const {l}=await terminalProject(Error('unused'))
  const job=l.records[0],call=l.host.requestProfile
  let witnessed=0,cwd='/different'
  l.context.files=transfers
  l.host.requestProfile=async (route,method,args)=>{
    if(method.endsWith('.files')){
      assert.equal(args.action,'verify_folder');assert.equal(args.session_id,job.stored)
      assert.equal(args.stamp.digest,job.grant);assert.equal(route.connectionId,'west')
      witnessed++;return {cwd}
    }
    return call(route,method,args)
  }
  Object.assign(job,{turn:2,state:'sending'});l.state.started=false
  await assert.rejects(l.tick('other'),e=>/workspace/i.test(e.linkedReason))
  assert.equal(l.state.started,false);assert.equal(witnessed,1)
  cwd='/work';await l.tick('other')
  assert.equal(witnessed,2);assert.equal(job.state,'running')
  assert.equal(l.calls.filter(c=>c.method==='session.create').length,1)
})

test('a files-only retry after Stop does not query an expired receipt, submit or cancel work',async()=>{
  const {l,report}=await terminalProject(Error('should not fail'))
  Object.assign(l.records[0],{state:'collecting',stop:true,retry_return:true,outcome:'completed',return_details:true})
  l.context.files.collect=async()=>({ref:'f'.repeat(64),skipped:3})
  l.state.badReceipt=true
  await l.tick();assert.equal(report().outcome,'completed');assert.equal(report().reply,'')
  assert.equal(report().result,'f'.repeat(64));assert.equal(report().result_skipped,3)
  assert.equal(l.calls.filter(c=>c.method==='prompt.submit').length,1)
  assert(!l.calls.some(c=>['prompt.receipt','prompt.cancel'].includes(c.method)))
})

test('collection reports filtered counts only to an owner that understands them',async()=>{
  for(const advertised of [true,false]){
    const {l,report}=await terminalProject(Error('should not fail'))
    l.records[0].return_details=advertised
    l.context.files.collect=async()=>({ref:'d'.repeat(64),skipped:5})
    await l.tick();assert.equal(report().result,'d'.repeat(64))
    assert.equal(report().result_skipped,advertised?5:undefined)
  }
})
