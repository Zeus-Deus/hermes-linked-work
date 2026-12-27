import test from 'node:test'
import assert from 'node:assert/strict'
import * as auto from '../src/auto.mjs'
import { options } from '../src/core.mjs'
import { launchIntent, launchWindow } from '../src/launch.mjs'
const parent={install:'local',stored:'local-chat',route:{profile:'main',targetProfile:'main',connectionId:'coordinator'}}
const target={install:'remote',route:{profile:'alias',targetProfile:'worker',connectionId:'station'}}
const item={title:'Review',task:'Check my work',machine:'Studio'}
const grant={install:'local',peers:[{install:'remote',profile:'worker'}]}
const worker={key:'handle',state:'running',batch:'batch',slot:1,profile:'worker',install:'remote',stored:'local-worker'}

test('account aliases are picker suggestions, never authority to start automatically',async()=>{
  const host={state:{focusedSessionOwner:{get:()=>parent.route},focusedStoredSessionId:{get:()=>parent.stored}},
    requestProfile:async()=>({value:'off'})}
  const launches=launchWindow({host,active:()=>true,failed:()=>false,applying:()=>false,
    settings:{read:()=>({}),allows:()=>true}})
  for(const [label,machine] of [['Studio','alice@Studio'],['alice@Studio','Studio']]){
    const fleet={sources:[{connectionId:'coordinator',installId:'local',reachable:true},
      {connectionId:'station',installId:'remote',label,reachable:true}],
      agents:[parent.route,{connectionId:'station',connectionLabel:label,profile:'tester'}]}
    const ask=name=>launchIntent(`Use Linked Work to ask ${name}’s tester to reply READY.`)
    assert.ok(await launches.prepare(parent.route,ask(label),fleet))
    launches.clear()
    assert.equal(options(fleet,ask(machine)).length,1)
    assert.equal(await launches.prepare(parent.route,ask(machine),fleet),null,machine)
    fleet.agents[1].connectionLabel=machine
    assert.equal(await launches.prepare(parent.route,ask(label),fleet),null,'conflicting labels')
  }
})

test('explicit review instructions override a direct launch request',()=>{
  const ask='Use Linked Work to ask Studio’s tester to reply READY.'
  assert.deepEqual(launchIntent(ask),{machine:'Studio',profile:'tester',count:1})
  for(const suffix of ['Manual review only.','Start manually.','Review only.','Let me review it.','Send for review.']){
    assert.equal(launchIntent(`${ask} ${suffix}`),null,suffix)
  }
})

test('competing destinations require review even across punctuation or after a task',()=>{
  const run='Use Linked Work to run a task on Studio using the tester profile'
  assert.ok(launchIntent(`${run}: report uptime and check for errors or warnings.`))
  assert.ok(launchIntent(`${run}: check uptime and send a summary.`))
  for(const text of [
    `${run}, or on Laptop using the tester profile: report uptime.`,
    `${run}.\nAlternatively, use Laptop.`,
    `${run}: and on Laptop using the tester profile.`,
    `${run}: report uptime, or use Laptop.`,
    `${run}: report uptime, or Laptop with the same profile.`,
    'Use Linked Work to ask Studio’s tester to reply READY, or ask Laptop’s tester to do it.',
    'Use Linked Work to ask Studio using the tester profile to reply READY and have Laptop’s tester respond.',
  ])assert.equal(launchIntent(text),null,text)
})

test('requires a grant on the parent and the precise profile of every worker',()=>{
  assert.equal(typeof auto.permitted,'function')
  assert.ok(auto.permitted(grant,parent,[target]))
  assert.ok(!auto.permitted({...grant,install:'other'},parent,[target]))
  assert.ok(!auto.permitted(grant,parent,[target,{...target,install:'another'}]))
  assert.ok(!auto.permitted(grant,parent,[undefined]))
})
test('authorized handoff sends only reviewed briefs and never retries a write on timeout',async()=>{
  const calls=[]
  const host={requestProfile:async (route,method,args)=>{
    calls.push({route,method,args});if(method.endsWith('.start'))throw Error('lost response')
    return {ok:true,jobs:[worker]}
  }}
  const results=await auto.handoff(host,parent,'batch',[target],[item])
  assert.equal(results[0].stored,'local-worker')
  assert.equal(results[0].key,'handle')
  assert.equal(results[0].route,target.route)
  assert.deepEqual(calls.map(c=>c.method),['plugin.hermes-linked-work.start','plugin.hermes-linked-work.status'])
  assert.deepEqual(calls[0].args.jobs,[{profile:'worker',install:'remote',task:'Check my work',title:'Review'}])
  assert.equal(calls[0].args.session_id,parent.stored)
  assert.ok(calls.every(c=>c.route===parent.route))
})
test('managed turns do not show the previous reply or a manual forward button',()=>{
  const stale={label:'Reply ready',reply:'Turn one'}
  assert.deepEqual(auto.managedStatus('sending',stale),{label:'Sending brief'})
  assert.deepEqual(auto.managedStatus('delivered',stale),{label:'Sent to coordinator',sent:true})
  const waiting={label:'Needs you',approval:{request_id:'original'}}
  assert.equal(auto.managedStatus('running',waiting),waiting)
  assert.deepEqual(auto.managedStatus('running',{label:'Unavailable'},null,'Needs you'),{label:'Needs you'})
  assert.deepEqual(auto.managedStatus('delivered',waiting,'completed','Needs you'),{label:'Sent to coordinator',sent:true})
  assert.equal(auto.managedStatus('running',waiting,null,'Needs you'),waiting)
  assert.ok(!auto.managedStatus('returning',waiting).approval)
  assert.equal(auto.managedStatus('delivered',stale,'unknown').label,'Outcome unknown')
})

test('reject mismatched receipt instead of opening a different worker', async()=>{
  for(const delta of [{profile:'admin'},{slot:2},{install:'other'},{batch:'other'}]){
    const host={requestProfile:async()=>({ok:true,jobs:[{...worker,...delta}]})}
    await assert.rejects(auto.handoff(host,parent,'batch',[target],[item]))
  }
})


test('keeps returned files accessible after the worker goes offline and never treats stopped threads as active',async()=>{
  const {rowPresentation}=await import('../src/auto.mjs')
  assert.equal(typeof rowPresentation,'function')
  const done={workspace:{},result:'hash',state:'delivered',outcome:'completed'}
  assert.equal(rowPresentation(done).showFiles,true)
  assert.equal(rowPresentation(done).open,false)
  assert.equal(rowPresentation({...done,state:'cancelled'}).canStop,false)
  assert.equal(rowPresentation({...done,state:'sending'}).canStop,true)
  assert.equal(rowPresentation({...done,state:'running',progress:'Needs you'}).detail,null)
  assert.equal(rowPresentation({...done,state:'running',progress:'Sending · 1 MiB'}).detail,'Sending · 1 MiB')
})

test('previous files stay accessible and explicitly labelled, without masquerading as the new turn',async()=>{
  const {rowPresentation,returnView}=await import('../src/auto.mjs')
  const row={turn:2,workspace:{},previous_result:{turn:1,ref:'prior',skipped:2},state:'cancelled',stop:true}
  assert.equal(rowPresentation(row).showFiles,true)
  assert.deepEqual(returnView(row),{ref:'prior',turn:1,previous:true,skipped:2})
  assert.equal(rowPresentation({...row,state:'blocked'}).showFiles,false)
  const failed={...row,state:'delivered',file_issue:'stopped'}
  assert.equal(returnView(failed).previous,true)
  assert.deepEqual(returnView({...failed,result:'new',result_skipped:1}),{ref:'new',turn:2,previous:false,skipped:1})
})

test('a verified project stays reviewable while a busy coordinator delays the wake',()=>{
  const row={turn:2,workspace:{},state:'returning',result:'next',result_skipped:1,outcome:'completed'}
  assert.equal(auto.rowPresentation(row).showFiles,true)
  assert.deepEqual(auto.returnView(row),{ref:'next',turn:2,previous:false,skipped:1})
  assert.equal(auto.managedStatus(row.state,null,row.outcome).label,'Returning result')
  for(const state of ['running','sending','collecting','blocked']){
    assert.equal(auto.returnView({...row,state}),null)
  }
  assert.equal(auto.returnView({...row,result:null}),null)
})

test('a stopped unstarted batch can be reviewed again, never resumed or reset after a launch',async()=>{
  const {reviewMode}=await import('../src/auto.mjs')
  const reserved={state:'reserved'},cancelled={state:'cancelled',stop:true}
  assert.equal(reviewMode([reserved,reserved]),'resume')
  assert.equal(reviewMode([cancelled,reserved]),'reset')
  assert.equal(reviewMode([{...cancelled,stored:'session'},reserved]),null)
  assert.equal(reviewMode([cancelled,{state:'running'}]),null)
  assert.equal(reviewMode([cancelled]),null)
  assert.equal(reviewMode([]),null)
})
