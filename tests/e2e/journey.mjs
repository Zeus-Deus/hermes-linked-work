// Real stock Hermes gateways, synthetic model decisions, actual filesystem verification.
// This adapter only replaces Electron's route lookup with the isolated test processes.
import { catalog } from './catalog.mjs'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath,pathToFileURL } from 'node:url'
import { createHash,randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { targetsOf,settingsStore,capability,pluginRequest } from '../../src/setup.mjs'
import { fetchModels,resolvePick } from '../../src/models.mjs'
import { startReviewed,resumeReviewed,advanceRelay,collectJobs,attachJobs } from '../../src/handoff.mjs'
import { runFileRPC,transfers } from '../../src/transfer.mjs'
import { createRuntime } from '../../src/runtime.mjs'

const source=process.env.HERMES_CHECKOUT
const largeAsset=process.argv.includes('--large-asset')
if(largeAsset){
  assert(process.argv.slice(2).every(arg=>['--large-asset','--follow','--routes'].includes(arg)),
    'Use --large-asset only for the project journey')
  assert(process.env.TMPDIR,'Provide a short disk-backed TMPDIR')
  const disk=statfsSync(process.env.TMPDIR)
  assert(disk.bavail*disk.bsize>=12*1024**3,'Use a private TMPDIR with at least 12 GiB free')
}
assert(source && process.env.TEST_PYTHON && process.env.TMPDIR)
const sshFixture=process.argv.includes('--ssh')
assert(!sshFixture || process.argv.includes('--mixed'),'Use --ssh only with --mixed')
const {startScriptedProvider,gate}=await import(pathToFileURL(source+'/apps/desktop/e2e/core/provider.ts'))
const provider=await startScriptedProvider(),gatewayProvider=await catalog(provider)
const workerOnly=process.argv.includes('--worker-only')
const proc=spawn(process.env.TEST_PYTHON,[fileURLToPath(new URL('./gateways.py',import.meta.url)),gatewayProvider.url,
    ...(workerOnly?['--worker-only']:[]),...(largeAsset?['--large-asset']:[])],
  {env:{PATH:process.env.PATH,PYTHONPATH:source,HERMES_CHECKOUT:source,TMPDIR:process.env.TMPDIR,
    TEST_SSH_DEPS:sshFixture?process.env.TEST_SSH_DEPS:undefined,
    TEST_PACKAGE:process.env.TEST_PACKAGE,
    HOME:process.env.HOME,LANG:'C.UTF-8',PYTHONDONTWRITEBYTECODE:'1'},stdio:['pipe','pipe','inherit']})
const closed=once(proc,'exit')
const pending=new Map()
let id=0
createInterface({input:proc.stdout}).on('line',line=>{
  const res=JSON.parse(line),entry=pending.get(res.id)
  if(!entry)throw Error('Wrong reply ID')
  pending.delete(res.id)
  if(res.error)entry.reject(Error(entry.tag+' '+res.error));else entry.resolve(res.value)
})
proc.on('exit',()=>{for(const r of pending.values())r.reject(Error('Lost lab backend '+r.tag));pending.clear()})
function ask(gateway,op,extra={}){
  return new Promise((resolve,reject)=>{
    const request={gateway,op,id:++id,...extra}
    pending.set(id,{resolve,reject,tag:[gateway,op,extra.method,extra.params?.action].filter(Boolean).join('/')})
    proc.stdin.write(JSON.stringify(request)+'\n')
  })
}
const time=performance.now(),log=(...a)=>console.log(((performance.now()-time)/1000).toFixed(2)+'s',...a)
async function until(label,fn,timeout=50000){
  const end=Date.now()+timeout
  do {
    const result=await fn();if(result)return result
    await pause(350)
  }while(Date.now()<end)
  throw Error('Timed out waiting for '+label)
}
const installations=new Map()
const counts={chunks:0,wire:0,submissions:0,creates:0,reused:0,forwardChecks:0}
const sent=new Set(),approved=new Set(),opened=new Set()
let interrupt=false,lostSubmit=false
function desktop(name){
  const storage=new Map(),settings=settingsStore(storage)
  const agents=async()=>{
    const sources=Array.from(installations,([device,identity])=>({connectionId:name+'-'+device,installId:identity.install,
      device,label:device,reachable:true}))
    return {sources,agents:sources.map(s=>({connectionId:s.connectionId,connectionKind:'remote',connectionLabel:s.label,
      profile:name+'-'+s.label+'-alias',targetProfile:'default'}))}
  }
  const host={agents,requestProfile:async (route,method,params)=>{
    const source=(await agents()).sources.find(s=>s.connectionId===route.connectionId)
    assert(source,'stale client route')
    if(method==='session.create')counts.creates++
    if(method==='prompt.submit')counts.submissions++
    const result=await ask(source.device,'rpc',{method,params,client:name})
    if(lostSubmit && method==='prompt.submit'){
      assert(result.admission_id);lostSubmit=false
      throw Error('Fixture lost acknowledgement after actual admission')
    }
    if(method==='prompt.receipt' && result.status==='terminal' && result.result && process.argv.includes('--routes')){
      const safe=v=>['local-default','claude/opus','codex/gpt-6.3-astra-900k','venice/opus','custom:hub','hub','custom','openai','mock'].includes(v)?v:typeof v
      log('Receipt routing metadata',Object.keys(result.result).filter(k=>/model|provider|effort/.test(k)),
        [result.result.model,result.result.provider,result.usage?.model,result.usage?.provider].map(safe))
    }
    if(method.endsWith('.files') && params.action==='missing' && params.direction==='send')counts.forwardChecks++
    if(method.endsWith('.files') && params.action==='put' && result.bytes){
      counts.chunks+=params.hashes.length
      counts.wire+=result.bytes
      if(largeAsset && counts.chunks%256===0)log('Verified blocks on disk',counts.chunks,counts.wire)
      const hop=source.device+':'+params.direction+':'
      for(const h of params.hashes){
        if(sent.has(hop+h))counts.reused++
        sent.add(hop+h)
      }
      if(interrupt && counts.chunks>=12){interrupt=false;throw Error('Simulated dropped transport after receiver persisted chunk')}
    }
    return result
  }}
  return {host,storage,client:name,settings,active:()=>true,files:transfers}
}
const all=async ctx=>targetsOf(await ctx.host.agents())
const target=async(ctx,label)=>(await all(ctx)).find(t=>t.label===label)
async function rpc(ctx,dest,method,params={}){
  return ctx.host.requestProfile(dest.route,method,{profile:dest.route.targetProfile,...params})
}
async function newChat(ctx,label,cwd){
  const dest=await target(ctx,label)
  const snap=await rpc(ctx,dest,'session.create',{request_id:randomUUID(),...(cwd?{cwd,cwd_explicit:true}:{})})
  assert.equal(snap.session_id,snap.stored_session_id)
  return {...dest,stored:snap.stored_session_id}
}
async function smoke(ctx,parent){
  const rec=await rpc(ctx,parent,'prompt.submit',{session_id:parent.stored,submission_id:randomUUID(),text:'Offer the review using a linked worker.'})
  await until('proposal',async()=>{
    const read=await rpc(ctx,parent,'prompt.receipt',{session_id:parent.stored,admission_id:rec.admission_id,include_result:true})
    return read.status==='terminal'
  })
  const steps=provider.completions.filter(r=>r.marker==='request' && r.body.tools?.length)
  const toolNames=steps[0].body.tools.map(t=>t.function?.name)
  assert(toolNames.includes('linked_worker') || toolNames.includes('tool_search'),'missing tool catalog')
  const output=steps.flatMap(r=>r.body.messages).filter(m=>m.role==='tool').map(m=>String(m.content)).join(' ')
  const batch=/request-[a-f0-9]{32}/.exec(output)?.[0]
  if(!batch)log('proposal',steps.length,markers(),steps.at(-1)?.body.messages.map(m=>m.role),toolNames.includes('linked_worker'),toolNames.includes('tool_call'),output.slice(-265))
  assert(batch,'no real proposal')
  assert.match(output,/linked_worker/)
  const response=await pluginRequest(ctx.host,parent,'proposal',{batch})
  assert.equal(response.items[0].machine,'studio')
  assert.equal((await collectJobs(ctx,parent)).length,0)
  log('Proposal registered, no execution',steps.length,'model calls')
}
async function inventory(ctx,parent){
  const review=await runFileRPC(ctx.host,parent,{action:'scan'})
  assert.deepEqual(review.files.map(f=>f.path),['.gitignore','do-not-share.txt','level.bin','main.txt','old.txt'])
  const pack=await runFileRPC(ctx.host,parent,{action:'freeze',review:review.review,exclude:['do-not-share.txt']})
  assert.equal(pack.count,4)
  return {snapshot:pack.ref,strategy:'snapshot'}
}
async function step(ctx,parent,job){
  return advanceRelay(ctx,parent,job,await all(ctx))
}
const batchRows=async(ctx,parent,batch)=>(await pluginRequest(ctx.host,parent,'batch',{batch})).jobs
const markers=()=>provider.completions.map(x=>x.marker)
const hold=gate(),otherHold=gate()
async function exercise(){
  const names=['origin','studio','tester']
  const replies=await Promise.all(names.map(n=>ask(n,'start')))
  names.forEach((value,i)=>installations.set(value,replies[i]))
  assert.equal(new Set(replies.map(r=>r.install)).size,3)
  const a=desktop('home'),b=desktop('travel')
  const initial=await ask('origin','seed')
  assert.equal(initial.bytes,(largeAsset?1024:55)*1024**2+10)
  const parent=await newChat(a,'origin',initial.cwd)
  for(const item of await all(a)){
    const caps=await capability(a.host,item)
    assert.equal(caps.protocol,2);assert.equal(caps.workspace,1)
  }
  log('Separate isolated installations, gateway PIDs',...replies.map(x=>x.pid))
  const dest=await target(a,'studio')
  const raw=await fetchModels(a.host,dest)
  log('Catalog',raw.filter(r=>r.provider==='hub').map(r=>r.model),raw[0]?.name)
  const preferred={provider:'hub',model:'Opus',upstream:'Claude Code',reasoning:'high'}
  const pick=resolvePick(raw,preferred).pick
  assert.equal(pick?.model,'claude/opus')
  assert.equal(resolvePick(raw,{model:'Opus'}).state,'choose')
  assert.equal(resolvePick(raw,{upstream:'Venice',model:'Opus'}).pick.model,'venice/opus')
  const large=resolvePick(raw,{upstream:'codex',model:'6.3 Astra',context:'extended',reasoning:'high'}).pick
  assert.equal(large.model,'codex/gpt-6.3-astra-900k')
  provider.scriptPrompt('request','Offer the review using a linked worker.',[{toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},
    {toolCalls:[{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:{action:'propose',tasks:[{machine:'studio',task:'Review'}]}}]}}]},
    {text:['Review when ready.']}])
  await smoke(a,parent)
  const workspace=await inventory(a,parent)
  log('Reviewed snapshot bytes',initial.bytes)
  const batch='ship'
  const edit='Edit the level metadata in the approved worktree.'
  const verify='Check responsiveness without touching files.'
  const items=[{machine:'studio',task:edit,title:'Metadata',project:'current',...preferred},
    {machine:'tester',task:verify,title:'Preview',model:'6.3 Astra',context:'extended',reasoning:'high'}]
  const changes=`from pathlib import Path; import hashlib,subprocess; assert not Path('${initial.cwd}').exists(); assert not Path('do-not-share.txt').exists(); assert not Path('local-only').exists(); f=Path('level.bin').open('rb'); assert hashlib.file_digest(f,'sha256').hexdigest()=='${initial.digest}'; f.close(); assert Path('main.txt').read_text()=='dirty version\\n'; Path('main.txt').write_text('new version\\n'); Path('old.txt').unlink(); Path('artifacts').mkdir(); Path('artifacts/payload.bin').write_bytes(b'z'*755321); subprocess.run(['git','add','-A'],check=True); subprocess.run(['git','commit','-m','Edit approved project'],check=True); print('ISOLATED_COMMIT_OK')`
  const fixtureCommand='python -c '+JSON.stringify(changes)
  provider.scriptPrompt('editor',edit,[{toolCalls:[{name:'terminal',args:{command:fixtureCommand}}]},
    {text:['EDITS_RETURNED']}])
  provider.scriptPrompt('preview',verify,[{text:['PREVIEW','_RESULT'],holdAfterFirstChunk:hold}])
  provider.scriptPrompt('preview_done','PREVIEW_RESULT',[{text:['Preview is ready.']}])
  provider.scriptPrompt('edits_done','EDITS_RETURNED',[{text:['Changes are ready for inspection.']}])
  const rows=await startReviewed(a,{parent,batch,items,choices:[{target:dest,pick,workspace},{target:await target(a,'tester'),pick:large}],focused:()=>true})
  assert.equal(rows.length,2);assert.equal(counts.submissions,1)
  interrupt=true
  await Promise.all([assert.rejects(step(a,parent,rows[0]),/Simulated dropped transport/),step(a,parent,rows[1])])
  await until('sibling started',()=>markers().includes('preview'),20000)
  const accepted=counts.chunks
  assert(accepted>=12)
  log('Interrupted mid-transfer after',accepted,'verified blocks; sibling running')
  const travelParent={...await target(b,'origin'),stored:parent.stored}
  const remoteRows=await collectJobs(b,travelParent)
  const actual=attachJobs(remoteRows,await all(b)).find(r=>r.slot===2)
  assert(actual.route.connectionId.startsWith('travel-'))
  const live=await rpc(b,actual,'session.resume',{session_id:actual.stored,omit_messages:true})
  assert.equal(live.stored_session_id,actual.stored);assert.equal(live.info.model,large.model)
  assert.equal(live.info.reasoning_effort,'high')
  assert.equal(await step(b,travelParent,rows[0]),'occupied')
  await ask('origin','detach')
  const old=installations.get('origin')
  const [restarted,recovered]=await Promise.all([ask('origin','restart'),ask('studio','restart')])
  assert.equal(old.install,restarted.install);assert.notEqual(old.pid,restarted.pid)
  assert.equal(recovered.install,dest.install)
  hold.open()
  log('Both gateways restarted; all original Desktop viewers detached')
  const unsealed=await until('relay takeover',async()=>{
    const entries=await batchRows(b,travelParent,batch)
    const sending=entries[0]
    const v=await step(b,travelParent,sending)
    return v!=='occupied'
  },125000)
  assert(unsealed)
  assert.equal(counts.reused,0,'resent confirmed data')
  log('Resumed on the second client with no repeated blocks',counts)
  const jobs=await until('two named replies',async()=>{
    const current=await batchRows(b,travelParent,batch)
    for(const j of current.filter(j=>['running','sending','stopping'].includes(j.state))) {
      if(j.progress==='Needs you' && j.slot===1 && !approved.has(j.key)) {
        const owner=await target(b,'studio')
        const snap=await rpc(b,owner,'session.resume',{session_id:j.stored,omit_messages:true})
        assert.equal(snap.stored_session_id,j.stored)
        const prompts=snap.prompts || snap.open_requests
        assert.equal(prompts?.length,1)
        const grant=prompts[0]
        // Approve only the exact, pre-scripted test on the isolated worker. Never use session-wide grants.
        log('Destination approval',grant.kind,grant.approval_kind,grant.command?.length,grant.choices,grant.command===fixtureCommand)
        assert.equal(grant.kind,'approval');assert(grant.choices.includes('once'));assert.equal(grant.command,fixtureCommand)
        assert.equal(grant.jobs,undefined)
        const answer=await rpc(b,owner,'approval.respond',{session_id:j.stored,execution_generation:grant.execution_generation,
          prompt_id:grant.prompt_id,choice:'once'})
        approved.add(j.key);log('Approval sent for fixture only',answer.resolved ?? answer.status)
      }
      await step(b,travelParent,j)
    }
    return current.every(j=>j.state==='delivered') && markers().includes('edits_done') && markers().includes('preview_done') && current
  },95000)
  const [edited,preview]=jobs
  assert.equal(edited.outcome,'completed');assert.equal(preview.outcome,'completed')
  for(const job of [edited,preview])assert(!job.route_changed,'Unexpected model fallback')
  const editorModels=provider.completions.filter(x=>x.marker==='editor')
  assert.equal(editorModels.length,2)
  assert(editorModels.every(x=>x.body.model===pick.model))
  const execution=editorModels.at(-1).body.messages.filter(m=>m.role==='tool').map(m=>m.content).join(' ')
  if(!execution.includes('ISOLATED_COMMIT_OK'))log('Worker execution failed',execution.slice(0,320))
  assert(execution.includes('ISOLATED_COMMIT_OK'))
  const receipt={key:edited.key,result:edited.result}
  const report=await runFileRPC(b.host,travelParent,{...receipt,action:'changes'})
  assert.equal(report.conflicts,0);assert.equal(report.count,3)
  assert(!report.cwd && !report.patch)
  assert.equal((await ask('origin','probe')).text,'dirty version\n')
  const applied=await runFileRPC(b.host,travelParent,{...receipt,action:'apply',approval:report.approval})
  assert.equal(applied.applied,3)
  const result=await ask('origin','probe')
  assert.equal(result.index,initial.index);assert.equal(result.head,initial.head)
  assert.equal(result.private,'excluded');assert.equal(result.ignored,'ignored')
  assert(result.deleted);assert.equal(result.text,'new version\n')
  assert.equal(result.artifact,createHash('sha256').update(Buffer.alloc(755321,'z')).digest('hex'))
  const worker=await target(b,'studio')
  const check=await rpc(b,worker,'session.resume',{session_id:edited.stored,omit_messages:true})
  assert.equal(check.stored_session_id,edited.stored);assert.equal(check.info.model,pick.model)
  assert.equal(await rpc(b,worker,'model.options',{explicit_only:true}).then(m=>m.model),'local-default')
  assert.equal(markers().filter(x=>x==='preview').length,1)
  log('Integrated on origin, verified binary, deletion, untouched index & HEAD. Return commit',report.commit)
  if(process.argv.includes('--follow'))await revisionJourney(b,travelParent,edited,initial)
  log('PASS',counts,markers())
}
// Keep the same worker and persistent job, not just another review from the
// original snapshot. Completion is checked via tool output and original bytes.
async function revisionJourney(client,parent,edited,initial){
  const targetWorker=await target(client,'studio')
  const {batch,slot,key,stored}=edited
  const totalCreates=counts.creates, initialWire=counts.wire
  const forwardChecks=counts.forwardChecks
  // The replacement viewer has only inspected the outbox so far. Reopen
  // the owning session before submitting a user message on this connection.
  const resumed=await rpc(client,parent,'session.resume',{session_id:parent.stored,omit_messages:true})
  assert.equal(resumed.stored_session_id,parent.stored);assert.equal(resumed.session_id,parent.stored)
  const changes=[
    {request:'Ask for the revision.',brief:'Revise the approved metadata and remove the test output.',
      code:`assert Path('main.txt').read_text()=='new version\\n'; Path('main.txt').write_text('second version\\n'); Path('artifacts/payload.bin').unlink(); Path('unresolved.bin').write_text('version https://git-lfs.github.com/spec/v1\\noid sha256:'+'1'*64+'\\nsize 1000000000\\n')`,
      expected:'second version\n',before:'new version',paths:['artifacts/payload.bin','main.txt']},
    {request:'Ask for the original version.',brief:'Restore the original text and bring back the old file.',
      code:`assert Path('main.txt').read_text()=='second version\\n'; Path('main.txt').write_text('dirty version\\n'); Path('old.txt').write_text('remove this\\n')`,
      expected:'dirty version\n',before:'second version',paths:['main.txt','old.txt']},
  ]
  for(const [index,turn] of changes.entries()){
    const number=index+2, response=`WORKER_COMPLETE_${number}`, tag='revision'+number, done='done'+number
    const command='python -c '+JSON.stringify(`from pathlib import Path; ${turn.code}; print('EDIT_${number}_VERIFIED')`)
    provider.scriptPrompt('ask'+number,turn.request,[
      {toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},
      {toolCalls:[{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:{action:'follow_up',batch,slot,text:turn.brief}}]}}]},
      {text:['I requested the revision.']}])
    provider.scriptPrompt(tag,turn.brief,[{toolCalls:[{name:'terminal',args:{command}}]},{text:[response]}])
    provider.scriptPrompt(done,response,[{text:['I received the result.']}])
    const request=await rpc(client,parent,'prompt.submit',{session_id:parent.stored,submission_id:randomUUID(),text:turn.request})
    await until('follow-up request',async()=>{
      const rec=await rpc(client,parent,'prompt.receipt',{session_id:parent.stored,admission_id:request.admission_id})
      return rec.status==='terminal'
    })
    const first=(await batchRows(client,parent,batch))[0]
    assert.equal(first.turn,number);assert.equal(first.state,'sending');assert.equal(first.stored,stored)
    const waitForResult=()=>until('follow-up result',async()=>{
      const [row]=await batchRows(client,parent,batch)
      assert.equal(row.key,key);assert.equal(row.turn,number);assert.equal(row.stored,stored)
      if(row.progress==='Needs you' && row.state==='running' && !approved.has(tag)){
        const snap=await rpc(client,targetWorker,'session.resume',{session_id:stored,omit_messages:true})
        assert.equal(snap.stored_session_id,stored);assert.equal(snap.prompts.length,1)
        const grant=snap.prompts[0]
        assert.equal(grant.command,command);assert.equal(grant.kind,'approval');assert(!grant.jobs)
        assert(grant.choices.includes('once'));assert.equal(grant.execution_generation,snap.execution_generation)
        const decision=await rpc(client,targetWorker,'approval.respond',{session_id:stored,prompt_id:grant.prompt_id,
          execution_generation:grant.execution_generation,choice:'once'})
        assert.equal(decision.status,'resolved');assert.equal(decision.prompt_id,grant.prompt_id);approved.add(tag)
      }
      if(['running','sending','collecting'].includes(row.state))await step(client,parent,row)
      return row.state==='delivered' && markers().includes(done) && row
    },95000)
    let completed=await waitForResult()
    const runs=provider.completions.filter(x=>x.marker===tag)
    assert.equal(runs.length,2);assert(runs.every(x=>x.body.model===edited.actual.model))
    assert(runs.at(-1).body.messages.some(m=>m.role==='tool' && JSON.stringify(m).includes(`EDIT_${number}_VERIFIED`)))
    if(index===0){
      assert.equal(completed.file_issue,'assets');assert(!completed.result)
      assert.equal(completed.previous_result.ref,edited.result);assert.equal(completed.previous_result.turn,1)
      assert((await runFileRPC(client.host,parent,{action:'changes',key,result:edited.result})).integrated)
      log('The previous turn remains reviewable throughout a failed return.')
      const callsBefore=markers().length,requests=counts.submissions
      assert.equal((await ask('origin','probe')).text,'new version\n')
      await ask('studio','remove_fixture_pointer')
      await pluginRequest(client.host,parent,'retry_files',{key,turn:number})
      completed=await waitForResult()
      assert.equal(counts.submissions,requests);assert.equal(markers().length,callsBefore)
      log('Broken asset returned the text, then file-only retry recovered without another model call.')
    }
    assert(completed.result);assert.equal(completed.file_issue,undefined);assert.equal(markers().filter(x=>x===done).length,1)
    assert.equal(completed.previous_result,undefined)
    await assert.rejects(runFileRPC(client.host,parent,{action:'changes',key,result:edited.result}))
    const invoke=(action,params={})=>runFileRPC(client.host,parent,{action,key,result:completed.result,...params})
    const review=await invoke('changes');assert.equal(review.conflicts,0)
    assert.deepEqual(review.files.map(f=>f.path),turn.paths)
    assert((await invoke('preview',{path:'main.txt'})).text.includes('-'+turn.before))
    assert.equal((await invoke('apply',{approval:review.approval})).applied,2)
    assert.equal((await invoke('changes')).integrated,true)
    const result=await ask('origin','probe')
    assert.equal(result.head,initial.head);assert.equal(result.index,initial.index)
    assert.equal(result.private,'excluded');assert.equal(result.ignored,'ignored')
    assert.equal(result.text,turn.expected);assert.equal(result.deleted,index===0);assert.equal(result.artifact,null)
    assert.equal(counts.creates,totalCreates);assert.equal(counts.reused,0)
    log('Same-worker turn',number,'applied; worker history, correct base, original index and HEAD verified.')
  }
  assert(counts.wire-initialWire<1024);assert.equal(counts.forwardChecks,forwardChecks)
  const space=await ask('origin','return_storage')
  assert.equal(space.checkouts,0);assert.equal(space.repos,0)
  assert.equal(space.receipts,3);assert(space.size<initial.bytes+2*1024*1024)
  log('Origin after three returns (logical bytes, no review checkout requested):',space)
  log('Additional verified file bytes sent for two revisions:',counts.wire-initialWire)
}

// Two independently authenticated viewers race the same reviewed slots. No mock
// RPC responses: the winner and real cancellation outcome come from Hermes.
async function concurrentViewers(){
  const names=['origin','studio','tester']
  const processes=await Promise.all(names.map(n=>ask(n,'start')))
  names.forEach((v,i)=>installations.set(v,processes[i]))
  assert.equal(new Set(processes.map(x=>x.install)).size,3)
  const home=desktop('home'),travel=desktop('travel')
  const parent=await newChat(home,'origin')
  const away={...await target(travel,'origin'),stored:parent.stored}
  const batch='concurrent',first='Check the smoke test fixture.',second='Verify the other package.'
  const catalog=await fetchModels(home.host,await target(home,'tester'))
  const pick=resolvePick(catalog,{provider:'AI Hub',upstream:'Venice',model:'Opus'}).pick
  assert.equal(pick.model,'venice/opus')
  const tasks=[{machine:'studio',title:'Smoke test',task:first},{machine:'tester',title:'Verify package',task:second}]
  provider.scriptPrompt('slow',first,[{text:['Working',' on smoke tests.'],holdAfterFirstChunk:hold}])
  provider.scriptPrompt('sibling',second,[
    {toolCalls:[{name:'todo_list',args:{todos:[{id:'one',status:'completed',content:'SYNTHETIC_PRIVATE_TASK'},
      {id:'two',status:'in_progress',content:'Inspect the second fixture'}]}}]},
    {text:['PACKAGE','_OK'],holdAfterFirstChunk:otherHold}])
  provider.scriptPrompt('received','PACKAGE_OK',[{text:['Received the package result.']}])
  provider.scriptPrompt('stopped','[Linked Work event',[{text:['Recorded worker status.']}])
  provider.scriptPrompt('status','Inspect the current devices and task progress.',[
    {toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},
    {toolCalls:[{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:{action:'status',batch}}]}}]},
    {text:['I checked both workers.']}])
  const launch=async(ctx,origin)=>startReviewed(ctx,{parent:origin,batch,items:tasks,choices:[
    {target:await target(ctx,'studio'),pick:{}},{target:await target(ctx,'tester'),pick}],focused:()=>true})
  const [a,b]=await Promise.all([launch(home,parent),launch(travel,away)])
  assert.deepEqual(a.map(j=>j.key),b.map(j=>j.key));assert.equal(counts.creates,1)
  const race=async(j)=>Promise.all([step(home,parent,j),step(travel,away,j)])
  if(process.argv.includes('--lost')){
    lostSubmit=true
    await assert.rejects(step(home,parent,a[0]),/Fixture lost acknowledgement/)
    await until('worker really busy',()=>markers().includes('slow'))
    assert.equal((await batchRows(home,parent,batch))[0].state,'sending')
    await ask('origin','detach')
    await until('take over after the first viewer lost the admission',async()=>{
      const row=(await batchRows(travel,away,batch))[0]
      if(row.state==='sending')return await step(travel,away,row)!=='occupied'
      return true
    },75000)
    const [bound]=await batchRows(travel,away,batch)
    assert.equal(bound.state,'running');assert(bound.stored)
    assert.equal(counts.submissions,1)
    log('Fresh viewer recovered a busy admission without resubmitting its prompt.')
  }
  for(const j of (process.argv.includes('--lost')?a.slice(1):a)){
    const claimed=await race(j)
    assert.equal(claimed.filter(v=>v==='occupied').length,1)
  }
  await until('both streams',()=>markers().includes('slow') && markers().filter(m=>m==='sibling').length===2)
  const rows=await batchRows(travel,away,batch)
  assert.equal(counts.creates,3);assert.equal(counts.submissions,2)
  assert(rows.every(j=>j.state==='running' && j.stored))
  assert.equal(rows[1].actual.model,'venice/opus');assert.equal(rows[0].actual.model,'local-default')
  log('Two viewers raced. One reservation per job and exactly two worker prompts.',counts)
  await race(rows[1])
  const progress=(await batchRows(travel,away,batch))[1].progress
  assert.equal(progress,'Worker checklist · 1 of 2 complete')
  const view=await rpc(travel,away,'session.resume',{session_id:parent.stored,omit_messages:true})
  assert.equal(view.stored_session_id,parent.stored)
  const status=await rpc(travel,away,'prompt.submit',{session_id:parent.stored,submission_id:randomUUID(),text:'Inspect the current devices and task progress.'})
  await until('live status',async()=>{
    const receipt=await rpc(travel,away,'prompt.receipt',{session_id:parent.stored,admission_id:status.admission_id})
    return receipt.status==='terminal'
  })
  const message=provider.completions.filter(x=>x.marker==='status').at(-1).body.messages.filter(m=>m.role==='tool').map(m=>m.content).join(' ')
  for(const j of rows)assert(message.includes(j.stored),'agent cannot see its running worker')
  assert.match(message,/running/);assert(!message.includes('admission_id'))
  assert.match(message,/1 of 2 complete/);assert(!message.includes('SYNTHETIC_PRIVATE_TASK'))
  log('Parent read the live worker checklist count, not the contents.')
  const other=await newChat(home,'origin')
  await assert.rejects(pluginRequest(home.host,other,'stop',{slot:1,batch}))
  const cancel=await pluginRequest(travel.host,away,'stop',{slot:1,batch})
  assert.equal(cancel.state,'stopping')
  const stopRows=await batchRows(home,parent,batch)
  await race(stopRows[0]);hold.open()
  await until('only one stopped',async()=>{
    const [one,two]=await batchRows(travel,away,batch)
    assert.equal(two.state,'running');assert.equal(two.stored,rows[1].stored)
    if(one.state==='stopping')await step(home,parent,one)
    return one.state==='delivered' && one
  }).then(j=>{assert(['cancelled','interrupted'].includes(j.outcome));log('First worker stopped:',j.outcome)})
  otherHold.open()
  const latest=await until('sibling reply',async()=>{
    const entries=await batchRows(travel,away,batch)
    if(entries[1].state==='running')await step(travel,away,entries[1])
    return entries.every(j=>j.state==='delivered') && markers().includes('received') && entries
  })
  assert.equal(latest[1].outcome,'completed');assert.equal(latest[1].stored,rows[1].stored)
  assert(!latest[1].route_changed,'Unexpected model fallback');assert.equal(latest[1].actual.model,'venice/opus')
  for(const marker of ['slow','sibling','received','stopped'])assert.equal(markers().filter(x=>x===marker).length,marker==='sibling'?2:1)
  log('PASS concurrent viewers, scoped status and stop; sibling delivered exactly once.',markers())
}
async function bareWorker(){
  const machines=['origin','studio']
  const ready=await Promise.all(machines.map(n=>ask(n,'start')))
  machines.forEach((name,i)=>installations.set(name,ready[i]))
  const a=desktop('home'),b=desktop('travel'),parent=await newChat(a,'origin')
  const away={...await target(b,'origin'),stored:parent.stored},destination=await target(a,'studio')
  const plugins=await rpc(a,destination,'plugins.manage',{action:'list'})
  assert(!plugins.plugins.some(p=>p.name==='hermes-linked-work' || p.key==='hermes-linked-work'))
  const batch='without-receiver',task='Report the package label.'
  provider.scriptPrompt('receipt',task,[{text:['LABEL_CONFIRMED']}])
  provider.scriptPrompt('delivery','LABEL_CONFIRMED',[{text:['The label is ready.']}])
  const item={machine:'studio',title:'Check label',task}
  const request={parent,batch,items:[item],choices:[{target:destination,pick:{}}],focused:()=>true}
  await assert.rejects(startReviewed(a,{...request,items:[{...item,project:'current'}],choices:[{
    ...request.choices[0],workspace:{strategy:'snapshot',snapshot:'1'.repeat(64)}}]}))
  assert.equal((await batchRows(a,parent,batch)).length,0);assert.equal(counts.submissions,0)
  const [job]=await startReviewed(a,request)
  assert.equal(job.needs_receiver,false);assert.equal(job.relay,true)
  await assert.rejects(step(b,away,job),/Desktop that approved it/)
  assert.equal(counts.submissions,0)
  assert.notEqual(await step(a,parent,job),'occupied','A client without a permit took the lease')
  await until('one worker-only reply',async()=>{
    const [row]=await batchRows(a,parent,batch)
    if(row.state==='running')await step(a,parent,row)
    return row.state==='delivered' && markers().includes('delivery')
  })
  assert.deepEqual(markers(),['receipt','delivery']);assert.equal(counts.submissions,1)
  log('PASS plugin-free worker: files refused, no lease taken by second client, exactly one text reply.')
}
async function policies(){
  for(const name of ['origin','studio'])installations.set(name,await ask(name,'start'))
  const home=desktop('home'),travel=desktop('travel'),disposers=[]
  const start=client=>createRuntime(client.host,{storage:client.storage,onDispose:f=>disposers.push(f)},()=>{})
  const origin=await target(home,'origin'),worker=await target(home,'studio')
  const read=dest=>pluginRequest(travel.host,dest,'policy')
  const snapshot=async client=>[await target(client,'origin'),await target(client,'studio')].map(t=>t.install)
  assert.deepEqual(await snapshot(home),await snapshot(travel))
  const via=[await target(travel,'origin'),await target(travel,'studio')]
  const writes=[],request=home.host.requestProfile
  let dropped=true,missRead=false
  home.host.requestProfile=async(route,method,params)=>{
    if(missRead && method.endsWith('.policy') && !params.change && route.connectionId===origin.route.connectionId)
      throw Error('Read interrupted after a confirmed write')
    if(method.endsWith('.policy') && params.change){
      writes.push(params.change)
      if(dropped && route.connectionId===origin.route.connectionId)throw Error('Disconnected fixture')
    }
    return request(route,method,params)
  }
  const first=start(home);await first.scan();await first.pump()
  await first.exclude(worker.install,true,'default')
  assert.deepEqual((await read(via[0])).excluded,[])
  assert.deepEqual((await read(via[1])).excluded,[[worker.install,'default']])
  assert.equal(first.pendingPolicies(),1)
  disposers.splice(0).forEach(f=>f());dropped=false
  const resumed=start(home);await resumed.scan()
  for(const dst of via)assert.deepEqual((await read(dst)).excluded,[[worker.install,'default']])
  assert.equal(resumed.pendingPolicies(),0);assert(writes.every(c=>c.blocked===true))
  const observer=start(travel);await observer.scan()
  assert(!observer.settings.allows(worker.install,'default'))
  assert(observer.settings.allows(worker.install,'sibling'))
  assert.equal(observer.settings.read().excluded,undefined)
  missRead=true
  const pending=await resumed.exclude(worker.install,false,'default')
  assert.deepEqual(pending,[origin.label]);assert.equal(resumed.pendingPolicies(),1)
  assert(!resumed.settings.allows(worker.install,'default'))
  await observer.scan()
  assert(observer.settings.allows(worker.install,'default'))
  const before=writes.length
  missRead=false;await resumed.scanIfChanged()
  assert.equal(writes.length,before);assert.equal(resumed.pendingPolicies(),0)
  assert(resumed.settings.allows(worker.install,'default'))
  log('Missed policy read surfaced; confirmed by a second viewer, recovered with no replayed grant.')
  dropped=true;writes.length=0;await resumed.setEnabled(false)
  assert.equal((await read(via[0])).enabled,true)
  assert.equal((await read(via[1])).enabled,false)
  dropped=false;await resumed.scanIfChanged()
  for(const dst of via)assert.equal((await read(dst)).enabled,false)
  assert(writes.every(c=>c.enabled===false))
  const count=writes.length;await resumed.scan();assert.equal(writes.length,count)
  await resumed.setEnabled(true)
  for(const dst of via)assert.equal((await read(dst)).enabled,true)
  assert.equal(counts.submissions,0);assert.equal(counts.creates,0);assert.deepEqual(markers(),[])
  disposers.forEach(f=>f());log('PASS missed profile denial, viewer restart, paused resync, explicit resume; no model calls.')
}
async function mixed(){
  const [studio,tester]=await Promise.all([ask('studio','start'),ask('tester','start')])
  const origin=await ask('origin','start',{mixed:true,ssh:sshFixture})
  if(sshFixture)assert.equal(origin.pinned,true,'A changed test host key must be refused')
  for(const [k,v] of Object.entries({origin,studio,tester}))installations.set(k,v)
  assert.equal(new Set([origin.install,studio.install,tester.install]).size,3)
  const a=desktop('home'),b=desktop('travel'),parent=await newChat(a,'origin')
  const other={...await target(b,'origin'),stored:parent.stored}
  const batch='two-paths',one='Build the manual.',two='Proofread the menu.'
  const first=await target(a,'studio'),second=await target(a,'tester')
  const grant=await capability(a.host,parent)
  assert.deepEqual(grant.peers,[{install:first.install,profile:'default'}])
  const pick=resolvePick(await fetchModels(a.host,first),{upstream:'Claude Code',model:'Opus',reasoning:'high'}).pick
  assert(pick && pick.model==='claude/opus')
  provider.scriptPrompt('manual',one,[{text:['MANUAL','_FINISHED'],holdAfterFirstChunk:hold}])
  provider.scriptPrompt('menu',two,[{text:['MENU','_FINISHED'],holdAfterFirstChunk:otherHold}])
  provider.scriptPrompt('report','MANUAL_FINISHED',[{text:['The manual is ready.']}])
  provider.scriptPrompt('cancelled','[Linked Work event',[{text:['The second worker stopped.']}])
  const items=[{machine:'studio',title:'Build manual',task:one},{machine:'tester',title:'Menu review',task:two}]
  const review={parent,batch,items,choices:[{target:first,pick},{target:second,pick:{}}],focused:()=>true}
  let started
  if(process.argv.includes('--recover')){
    const request=a.host.requestProfile
    a.host.requestProfile=async (...args)=>{
      if(args[1].endsWith('.activate'))throw Error('Disconnected after reservation')
      return request(...args)
    }
    await assert.rejects(startReviewed(a,review),/Disconnected after reservation/)
    a.host.requestProfile=request
    await ask('origin','detach')
    const rows=await batchRows(b,other,batch)
    assert(rows.length===2 && rows.every(r=>r.state==='reserved'));assert.equal(markers().length,0)
    started=await resumeReviewed(b,{parent:other,batch,items,rows,focused:()=>true})
    assert.deepEqual(started.map(r=>r.key),rows.map(r=>r.key))
    await assert.rejects(pluginRequest(b.host,other,'reset_review',{batch,keys:rows.map(r=>r.key)}))
    log('Fresh viewer completed the exact witnessed reservation, no extra grants or jobs.')
  } else started=await startReviewed(a,review)
  const [direct,relay]=started
  assert.equal(direct.relay,false);assert.equal(relay.relay,true)
  await step(a,parent,relay)
  await until('both delivery modes',()=>markers().includes('manual') && markers().includes('menu'))
  const running=await until('direct receipt',async()=>{
    const rows=await batchRows(a,parent,batch)
    return rows.every(j=>j.state==='running') && rows
  })
  assert.equal(running[0].actual.model,'claude/opus');assert.equal(running[0].actual.reasoning,'high')
  assert.equal(running[1].actual.model,'local-default')
  await ask('origin','detach');log('Direct and relay running. Disconnected all viewers.')
  hold.open()
  await until('direct return with no viewer',()=>markers().includes('report'))
  const returned=await until('verified direct delivery',async()=>{
    const rows=await batchRows(b,other,batch)
    return rows[0].state==='delivered' && rows
  })
  assert.equal(returned[0].outcome,'completed');assert.equal(returned[1].state,'running')
  assert(!returned[0].route_changed,'Unexpected direct fallback')
  await pluginRequest(b.host,other,'stop',{slot:2,batch})
  const stopped=(await batchRows(b,other,batch))[1]
  assert.equal(stopped.state,'stopping');await step(b,other,stopped);otherHold.open()
  const final=await until('scoped stop',async()=>{
    const [x,y]=await batchRows(b,other,batch)
    assert.equal(x.outcome,'completed')
    if(y.state==='stopping')await step(b,other,y)
    return y.state==='delivered' && markers().includes('cancelled') && y
  })
  assert(['cancelled','interrupted'].includes(final.outcome))
  for(const tag of ['manual','menu','report','cancelled'])assert.equal(markers().filter(m=>m===tag).length,1)
  assert.equal(counts.submissions,1);assert.equal(counts.creates,2)
  if(sshFixture){
    const stats=await ask('origin','ssh_counts')
    assert(stats.tickets>0 && stats.forwards>0 && stats.forwards<=stats.tickets)
    assert.equal(stats.unexpected,0)
    log('Verified pinned loopback OpenSSH, real gateway attach and restricted forwarding',stats)
  }
  log('PASS direct with all viewers detached, relay stop on another client, exact results',markers())
}
try {
  if(workerOnly)await bareWorker()
  else if(process.argv.includes('--policy'))await policies()
  else if(process.argv.includes('--mixed'))await mixed()
  else if(process.argv.includes('--concurrent'))await concurrentViewers()
  else await exercise()
}finally{
  otherHold.open();hold.open();proc.stdin.end(JSON.stringify({op:'quit'})+'\n')
  const [code]=await closed
  gatewayProvider.close();await provider.close()
  if(code)throw Error('Gateway lab failed to close cleanly: '+code)
}
