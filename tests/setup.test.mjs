import test from 'node:test'
import assert from 'node:assert/strict'
import { setupInventory, applySetup, reviewedSource, settingsStore } from '../src/setup.mjs'

const pkg = 'hermes-linked-work', sha = 'a'.repeat(40)
const release = {identifier:'https://example.org/hub/linked-work.git', revision:sha}
const inventory = () => ({sources:[{connectionId:'west',installId:'alpha',label:'Studio',reachable:true},{connectionId:'east',installId:'beta',label:'Laptop',reachable:true}],agents:[
  {connectionId:'west',connectionKind:'remote',connectionLabel:'Studio',profile:'a',targetProfile:'default'},
  {connectionId:'west',connectionKind:'remote',connectionLabel:'Studio',profile:'secondary',targetProfile:'tester'},
  {connectionId:'east',connectionKind:'local',connectionLabel:'Laptop',profile:'default'}]})

function fixture() {
  const storage=new Map(), settings=settingsStore(storage), routes=inventory(), calls=[],installed=new Map()
  let flaky=false
  const host={agents:async()=>structuredClone(routes),requestProfile:async (route,method,args)=>{
    const source=routes.sources.find(s=>s.connectionId===route.connectionId)
    if(!source?.reachable)throw Error('offline')
    const k=source.installId+'/'+route.targetProfile
    assert.equal(args.profile,route.targetProfile)
    if(method==='profiles.list')return {install_id:source.actual || source.installId}
    if(method==='plugin.hermes-linked-work.capabilities'){
      if(installed.get(k)?.status!=='enabled')throw Error('unknown method')
      return {install:source.installId,profile:route.targetProfile,protocol:2,relay:true}
    }
    assert.equal(method,'plugins.manage')
    const rec=installed.get(k)
    if(args.action==='list')return {plugins:rec?[rec]:[]}
    if(args.action==='inspect')return {ok:true,agent:true,agent_name:pkg,sha:source.sha||sha,warnings:[]}
    calls.push({k,args});installed.set(k,{key:pkg,name:pkg,version:'0.7.0',installed_sha:sha,status:'enabled'})
    if(flaky)throw Error('uncertain, do not log me')
    return {ok:true,enabled:true,activation:{deferred:{tools:['linked_worker']}}}
  }}
  return {host,storage,settings,routes,calls,installed,drop:()=>{flaky=true}}
}

test('legacy receivers must confirm the same public revision after installation',async()=>{
  const identifier='https://github.com/Zeus-Deus/hermes-linked-work.git'
  for(const [url,revision,expected] of [[identifier,sha,'next-chat'],[identifier,'e'.repeat(40),'changed'],
      [identifier,null,'changed'],[release.identifier,sha,'changed']]){
    const f=fixture(),call=f.host.requestProfile
    f.host.requestProfile=async (route,m,p)=>{
      const answer=await call(route,m,p)
      if(p.action==='list')for(const entry of answer.plugins)delete entry.installed_sha
      if(m.endsWith('.capabilities') && p.installation)answer.public_revision=revision
      return answer
    }
    const rows=await setupInventory(f.host,f.settings,{identifier:url,revision:sha})
    const after=await applySetup(f.host,f.settings,rows.slice(0,1),()=>{})
    assert.equal(after[0].state,expected)
  }
})

test('a review keeps the chosen profile across refreshes but not a same-name replacement',async()=>{
  const {reviewTarget,targetsOf}=await import('../src/setup.mjs')
  const list=targetsOf(inventory()).filter(t=>t.label==='Studio')
  const selected=list.find(t=>t.route.targetProfile==='tester')
  assert.equal(reviewTarget(list),undefined)
  assert.deepEqual(reviewTarget(structuredClone(list),selected),selected)
  assert.equal(reviewTarget([list[0]],selected),undefined)
  assert.equal(reviewTarget([{...selected,install:'replacement'}],selected),undefined)
  assert.equal(reviewTarget([{...selected,label:'Other'}],selected),undefined)
  for(const field of ['profile','targetProfile','connectionId','mode']){
    const changed={...selected,route:{...selected.route,[field]:'different'}}
    assert.equal(reviewTarget([changed],selected),undefined)
  }
  assert.equal(reviewTarget([selected]),selected)
})

test('one reviewed install can cover all missing profiles, not an already enabled or excluded one',async()=>{
  const f=fixture();f.installed.set('alpha/default',{name:pkg,key:pkg,status:'enabled',version:'0.7.0'})
  const before=await setupInventory(f.host,f.settings,release)
  assert.deepEqual(before.map(x=>x.state),['ready','install','install'])
  assert.equal(f.calls.length,0)
  const progress=[]
  const after=await applySetup(f.host,f.settings,before,rows=>progress.push(structuredClone(rows)))
  assert.equal(f.calls.length,2)
  assert.ok(f.calls.every(({args})=>args.action==='install'&&args.inspected_sha===sha&&args.enable===true&&!args.force))
  assert.ok(after.every(r=>['ready','next-chat'].includes(r.state)))
  assert.ok(progress.length>=2)
  assert.equal((await setupInventory(f.host,f.settings,release)).filter(x=>x.state==='install').length,0)
  f.routes.agents.push({...f.routes.agents[0],profile:'third',targetProfile:'artist'})
  const changed=await setupInventory(f.host,f.settings,release)
  assert.deepEqual(changed.filter(x=>x.state==='install').map(x=>x.route.targetProfile),['artist'])
  f.settings.exclude('alpha',true)
  await applySetup(f.host,f.settings,changed,()=>{})
  assert.equal(f.calls.length,2)
})

for(const field of ['declared','hash'])test(`identical revisions with conflicting capability ${field} cannot share consent`,async()=>{
  const f=fixture(),call=f.host.requestProfile
  f.host.requestProfile=async(route,method,args)=>{
    const result=await call(route,method,args)
    if(args.action==='inspect'){
      result.capabilities={declared:['read'],hash:'first'}
      if(route.targetProfile==='tester')result.capabilities[field]=field==='hash'?'second':['write']
    }
    return result
  }
  const rows=await setupInventory(f.host,f.settings,release)
  assert.ok(rows.every(row=>row.review?.sha===sha))
  await applySetup(f.host,f.settings,rows,()=>{})
  assert.equal(f.calls.length,0)
  assert.ok(rows.every(row=>row.state==='changed' && !row.selected))
})

test('retain intentional disables, fail closed on changed SHA and identity, never replay lost writes',async()=>{
  const f=fixture();f.installed.set('alpha/tester',{name:pkg,key:pkg,status:'disabled'})
  const rows=await setupInventory(f.host,f.settings,release)
  assert.equal(rows[1].state,'disabled')
  f.routes.sources[0].actual='replacement';f.drop()
  const out=await applySetup(f.host,f.settings,rows,()=>{})
  assert.deepEqual(f.calls.map(x=>x.k),['beta/default'])
  assert.equal(out[0].state,'changed');assert.equal(out[2].state,'ready')
  f.routes.sources[0].actual='alpha';f.routes.sources[0].sha='b'.repeat(40)
  await applySetup(f.host,f.settings,rows,()=>{})
  assert.equal(f.calls.length,1)
})

test('default on with durable per-device exclusions; no implicit package source from a transcript',async()=>{
  const f=fixture();assert.equal(f.settings.enabled(),true)
  f.settings.exclude('alpha',true);assert.ok(!settingsStore(f.storage).allows('alpha','tester'))
  f.settings.setEnabled(false);assert.ok(!f.settings.allows('beta','default'))
  const withLogin=new URL(release.identifier)
  withLogin.username='tester'
  assert.throws(()=>reviewedSource(withLogin.href))
  withLogin.password=crypto.randomUUID()
  assert.throws(()=>reviewedSource(withLogin.href))
  withLogin.username=''
  assert.throws(()=>reviewedSource(withLogin.href))
  for(const src of ['http://example.org/a','git@host:x','https://example.org/r?secret=1','file://other/work','file:///relative']){
    assert.throws(()=>reviewedSource(src))
  }
  assert.equal(reviewedSource(release.identifier).identifier,release.identifier)
  f.routes.sources[0].reachable=false
  const rows=await setupInventory(f.host,f.settings,release)
  assert.ok(rows.every(r=>!r.selected))
})

test('surface the advisory for the pinned local fixture, block unidentified warnings before writing',async()=>{
  const f=fixture(),call=f.host.requestProfile
  const warning='This URL uses an insecure or local scheme. Prefer https:// or git@ for production installs.'
  f.host.requestProfile=async (...args)=>{
    const r=await call(...args)
    if(args[2].action==='inspect')Object.assign(r,{warnings:[warning],insecure:true})
    return r
  }
  const src={identifier:'file:///stage/release',revision:sha}
  const rows=await setupInventory(f.host,f.settings,src)
  assert.equal(rows[0].review.notice,warning)
  const untrusted=await setupInventory(f.host,f.settings,release)
  assert.ok(untrusted.every(r=>!r.selected))
  await applySetup(f.host,f.settings,rows,()=>{})
  assert.equal(f.calls.length,3)
})

test('verify an explicitly reviewed upgrade and refuse drift, pinned or widened updates',async()=>{
  const f=fixture(),call=f.host.requestProfile
  const older={key:pkg,name:pkg,version:'0.3.0',installed_sha:'c'.repeat(40),status:'enabled',update_available:true,update_target:sha}
  for(const key of ['alpha/default','alpha/tester','beta/default'])f.installed.set(key,{...older})
  f.installed.get('alpha/tester').pinned_sha='c'.repeat(40)
  const rows=await setupInventory(f.host,f.settings,release)
  assert.deepEqual(rows.map(x=>!!x.selected),[true,false,true])
  f.installed.get('beta/default').update_target='f'.repeat(40)
  const after=await applySetup(f.host,f.settings,rows,()=>{})
  assert.equal(after[2].state,'changed');assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].args.action,'update');assert.equal(f.calls[0].args.accept_capabilities,false)
  assert.equal(f.calls[0].args.force,false)
  f.installed.set('alpha/default',{...older})
  f.host.requestProfile=async (...args)=>args[2].action==='update'?{consent_required:true}:call(...args)
  const check=await applySetup(f.host,f.settings,rows,()=>{})
  assert.equal(check[0].state,'review')
})


test('an old receiver with an update is actionable but not ready, and pins and old protocols never masquerade as usable',async()=>{
  const f=fixture(),call=f.host.requestProfile
  for(const key of ['alpha/default','alpha/tester','beta/default'])f.installed.set(key,{
    key:pkg,name:pkg,version:'0.3.0',installed_sha:'c'.repeat(40),status:'enabled',update_available:true,update_target:sha})
  f.installed.get('alpha/tester').pinned_sha='c'.repeat(40)
  f.host.requestProfile=async (...args)=>{
    const reply=await call(...args)
    if(args[1].endsWith('capabilities') && args[0].connectionId==='west')delete reply.protocol
    return reply
  }
  const rows=await setupInventory(f.host,f.settings,release)
  assert.equal(rows[0].state,'update');assert.equal(rows[0].selected,true)
  assert.equal(rows[0].compatible,false);assert.equal(rows[1].state,'legacy');assert.equal(rows[2].compatible,true)
})

test('changed release, unsupported revision checks and lost consent are not generic retries',async()=>{
  for(const [code,message,expected] of [[4000,'invalid params for plugins.manage: inspected_sha: extra','legacy'],
      [403,'no write access','permission'],[5026,'unrelated','unconfirmed']]){
    const f=fixture(),call=f.host.requestProfile
    const before=await setupInventory(f.host,f.settings,release)
    f.host.requestProfile=async (...args)=>{
      if(args[2].action==='install')throw Object.assign(Error(message),{code})
      return call(...args)
    }
    const after=await applySetup(f.host,f.settings,before,()=>{})
    assert.equal(after[0].state,expected);assert.equal(f.installed.size,0)
  }
  const f=fixture(),rows=await setupInventory(f.host,f.settings,release)
  f.installed.set('alpha/default',{name:pkg,key:pkg,status:'enabled',installed_sha:'f'.repeat(40)})
  const [unreviewed]=await applySetup(f.host,f.settings,rows,()=>{})
  assert.equal(unreviewed.state,'changed')
})


test('compatible receivers advertise project support separately; old and paused profiles are not text-only fallbacks',async()=>{
  const {workerReadiness}=await import('../src/setup.mjs')
  const f=fixture(),call=f.host.requestProfile
  for(const key of ['alpha/default','alpha/tester'])f.installed.set(key,{name:pkg,key:pkg,status:'enabled'})
  f.host.requestProfile=async (...args)=>{
    const reply=await call(...args)
    if(args[1].endsWith('capabilities'))reply.workspace=Number(args[0].targetProfile==='tester')
    return reply
  }
  const rows=await setupInventory(f.host,f.settings,release)
  assert.equal(typeof workerReadiness,'function');assert.equal(rows[1].workspace,true)
  assert.equal(workerReadiness(rows[1],true),'ready')
  assert.equal(workerReadiness(rows[0],true),'unsupported')
  assert.equal(workerReadiness(rows[0],false),'ready')
  assert.equal(workerReadiness(rows[2],false),'worker')
  assert.equal(workerReadiness(rows[2],true),'setup')
  for(const state of ['legacy','disabled','restart','permission','ambiguous','changed','review','excluded'])
    assert.equal(workerReadiness({state},false),'blocked')
  assert.equal(workerReadiness({state:'update',compatible:false},false),'setup')
  assert.equal(workerReadiness({state:'update',compatible:true,available:false},false),'blocked')
})

test('unreachable single profiles stay visible without adding a fake offline gateway',async()=>{
  const f=fixture();f.routes.agents[1].reachable=false
  const rows=await setupInventory(f.host,f.settings,release)
  const offline=rows.filter(r=>r.state==='offline')
  assert.equal(offline.length,1);assert.equal(offline[0].label,'Studio · tester')
  assert.equal(offline[0].selected,false);assert.equal(offline[0].route,undefined)
  await applySetup(f.host,f.settings,rows,()=>{})
  assert.deepEqual(f.calls.map(c=>c.k),['alpha/default','beta/default'])
})

test('compact setup puts actionable choices above existing installations without changing target indices',async()=>{
  const {setupRows}=await import('../src/setup.mjs')
  const rows=['ready','next-chat','offline','ready','install','enable','disabled','update'].map(state=>({state}))
  const compact=setupRows(rows,true)
  assert.deepEqual(compact.map(i=>rows[i].state),['install','enable','update','disabled','offline'])
  assert.deepEqual(compact,[4,5,7,6,2])
  assert.deepEqual(setupRows(rows,false),rows.map((r,i)=>i))
  assert.deepEqual(setupRows(rows.slice(0,2),true),[0,1])
})
