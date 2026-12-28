import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime, distributionFor } from '../src/runtime.mjs'
import { workerReadiness } from '../src/setup.mjs'

function fixture() {
  const fleet={sources:[{connectionId:'base',installId:'alpha',label:'Studio',reachable:true}],agents:[
    {connectionId:'base',connectionKind:'local',connectionLabel:'Studio',profile:'default'}]}
  const disposers=[],calls=[],storage=new Map(),plugins=new Map(),rules=new Map()
  const src='https://example.org/hub/linked-work.git',rev='e'.repeat(40)
  const installed={name:'hermes-linked-work',key:'hermes-linked-work',version:'0.7.0',installed_source:src,installed_sha:rev,status:'enabled'}
  plugins.set('alpha-default',installed)
  const context={storage,onDispose:f=>disposers.push(f),setInterval:()=>{}}
  const host={agents:async()=>structuredClone(fleet),requestProfile:async (route,method,args)=>{
    const source=fleet.sources.find(s=>s.connectionId===route.connectionId)
    if(!source?.reachable)throw Error('offline')
    const install=source.installId,key=install+'-'+route.targetProfile
    calls.push({method,args,key})
    if(method==='profiles.list')return {install_id:install}
    if(method==='plugins.manage'){
      if(args.action==='list')return {plugins:plugins.has(key)?[plugins.get(key)]:[]}
      if(args.action==='inspect')return {agent:true,sha:rev,agent_name:installed.name,ok:true}
      if(args.action==='install'){plugins.set(key,{...installed});return {ok:true,enabled:true}}
      throw Error('unsupported')
    }
    if(!plugins.has(key))throw Error('not installed')
    if(method.endsWith('.capabilities'))return {install,profile:route.targetProfile,available:true,protocol:2}
    if(method.endsWith('.index'))return {jobs:[],more:false}
    if(method.endsWith('.policy')){
      if(args.change)rules.set(key,args.change)
      return {enabled:true,excluded:rules.get(key)?.blocked?[[rules.get(key).install,'*']]:[]}
    }
    throw Error('unexpected')
  }}
  return {fleet,host,context,calls,plugins,installed,disposers,rules,src,rev}
}

test('discover the trusted local install source, not a random connected repository',async()=>{
  const f=fixture(), source=await distributionFor(f.host,f.fleet)
  assert.equal(source.identifier,f.src);assert.equal(source.revision,f.rev)
  f.fleet.agents[0].connectionKind='remote'
  assert.equal(await distributionFor(f.host,f.fleet),null)
})

test('older local gateways can identify the public release without accepting URLs from a peer',async()=>{
  const f=fixture(),call=f.host.requestProfile
  delete f.installed.installed_source;delete f.installed.installed_sha
  const identifier='https://github.com/Zeus-Deus/hermes-linked-work.git'
  let caps={install:'alpha',profile:'default',protocol:2,public_revision:f.rev,installed_source:'https://other.invalid/repo'}
  const lookups=[]
  f.host.requestProfile=async (route,method,args)=>{
    if(method.endsWith('.capabilities') && args.installation){lookups.push(route);return caps}
    return call(route,method,args)
  }
  assert.deepEqual(await distributionFor(f.host,f.fleet),{identifier,revision:f.rev})
  for(const delta of [{profile:'other'},{install:'replaced'},{public_revision:'main'},{public_revision:null},{available:false},{protocol:1}]){
    const prev=caps;caps={...caps,...delta}
    assert.equal(await distributionFor(f.host,f.fleet),null);caps=prev
  }
  f.installed.installed_sha='b'.repeat(40)
  assert.equal(await distributionFor(f.host,f.fleet),null,'do not replace contradictory native metadata')
  delete f.installed.installed_sha
  f.fleet.agents[0].connectionKind='remote'
  assert.equal(await distributionFor(f.host,f.fleet),null)
  assert(lookups.length && lookups.every(r=>r.mode==='local'))
  assert.equal(f.calls.filter(c=>c.args.action==='install').length,0)
})

test('checking a source during initial discovery refreshes the rows with the new source, without installing',async()=>{
  const f=fixture(),call=f.host.requestProfile
  f.plugins.clear()
  let release,seen
  const gate=new Promise(resolve=>{release=resolve})
  const started=new Promise(resolve=>{seen=resolve})
  f.host.requestProfile=async (...args)=>{
    if(args[2].action==='list'){seen();await gate}
    return call(...args)
  }
  const runtime=createRuntime(f.host,f.context,()=>{})
  const initial=runtime.scan();await started
  runtime.settings.setSource(f.src)
  const refresh=runtime.scan()
  release();await Promise.all([initial,refresh])
  assert.equal(runtime.rows()[0]?.state,'install')
  assert.equal(runtime.rows()[0]?.review?.fields.identifier,f.src)
  assert.equal(f.calls.filter(c=>c.args.action==='install').length,0)
  f.disposers.forEach(d=>d())
})

test('a changed repository invalidates an old setup button before its next inspection',async()=>{
  const f=fixture();f.plugins.clear()
  const runtime=createRuntime(f.host,f.context,()=>{})
  runtime.settings.setSource(f.src);await runtime.scan()
  const revision=runtime.revision();assert.equal(runtime.rows()[0].state,'install')
  runtime.settings.setSource('https://example.org/different.git')
  await runtime.apply(revision)
  assert.equal(f.calls.filter(c=>c.args.action==='install').length,0)
  f.disposers.forEach(d=>d())
})

test('a project review can install just its selected receiver, not every eligible profile',async()=>{
  const f=fixture(),client=createRuntime(f.host,f.context,()=>{})
  f.fleet.sources.push({connectionId:'away',installId:'other',label:'Laptop',reachable:true})
  for(const name of ['tester','artist'])f.fleet.agents.push({connectionId:'away',connectionKind:'remote',connectionLabel:'Laptop',profile:name,targetProfile:name})
  await client.scan()
  const selected=client.rows().find(r=>r.route.targetProfile==='tester')
  const pending=client.rows().find(r=>r.route.targetProfile==='artist')
  assert(selected.selected && pending.selected)
  const revision=client.revision()
  await client.apply(revision,[])
  assert.equal(f.plugins.size,1,'an empty scope must not mean the fleet')
  await client.apply(revision,[{...selected,install:'replaced'}])
  assert.equal(f.plugins.size,1)
  await client.apply(revision,[selected])
  assert.deepEqual(f.calls.filter(c=>c.args.action==='install').map(c=>c.key),['other-tester'])
  assert.equal(client.rows().find(r=>r.route.targetProfile==='artist').selected,true)
  assert.equal(client.rows().find(r=>r.route.targetProfile==='tester').state,'ready')
  f.disposers.forEach(d=>d())
})

function allDevices(){
  const f=fixture(),client=createRuntime(f.host,f.context,()=>{})
  const add=(id,profile='default',reachable=true)=>{
    if(!f.fleet.sources.some(s=>s.installId===id))f.fleet.sources.push({connectionId:id,installId:id,label:id,reachable})
    f.fleet.agents.push({connectionId:id,connectionKind:'remote',connectionLabel:id,profile})
  }
  return {...f,client,add,installs:()=>f.calls.filter(c=>c.args.action==='install').map(c=>c.key)}
}

test('everywhere: one confirmation covers current, later, reconnecting and new gateways across restarts',async()=>{
  const f=allDevices(),c=f.client
  f.add('west');f.add('offline','tester',false);await c.scan()
  assert.equal(typeof c.reviewEverywhere,'function')
  const preview=await c.reviewEverywhere()
  assert.equal(preview.review.sha,f.rev);assert.equal(preview.review.fields.identifier,f.src)
  assert.deepEqual(f.installs(),[]);assert(!c.everywhere())
  await c.enableEverywhere(preview)
  assert.deepEqual(f.installs(),['west-default']);assert.equal(c.everywhere().sha,f.rev)
  assert.equal(c.rows()[1].state,'ready','Installation verifies immediately without a second scan')
  f.add('west','sound');f.fleet.sources.at(-1).reachable=true;f.add('new')
  f.disposers.forEach(d=>d())
  const again=createRuntime(f.host,f.context,()=>{})
  await again.scan();await again.scan()
  assert.deepEqual(f.installs().sort(),['new-default','offline-tester','west-default','west-sound'])
  assert(!f.calls.some(c=>c.args.change || c.method==='prompt.submit'));assert.deepEqual(again.shared(),[])
  const before=structuredClone(f.plugins),last=f.calls.length
  again.disableEverywhere();f.add('later');f.add('west','later');await again.scan()
  assert.equal(f.installs().length,4)
  assert.deepEqual(f.plugins,before)
  assert(again.settings.enabled())
  assert(!f.calls.slice(last).some(c=>c.args.change || ['toggle','uninstall','update'].includes(c.args.action)))
})

for(const explicit of [true,false])test('everywhere: no unconditional toggles on inactive code, manual source '+explicit,async()=>{
  const f=allDevices(),c=f.client,call=f.host.requestProfile,toggles=[]
  if(explicit)c.settings.setSource(f.src)
  for(const name of ['inactive','disabled','unknown','other','untracked']){
    f.add(name)
    f.plugins.set(name+'-default',{...f.installed,status:name==='disabled'?'disabled':'not enabled'})
  }
  f.plugins.get('unknown-default').installed_sha='c'.repeat(40)
  f.plugins.get('other-default').installed_source='https://example.org/other.git'
  delete f.plugins.get('untracked-default').installed_sha
  f.host.requestProfile=async(r,m,p)=>{
    if(p.action!=='toggle')return call(r,m,p)
    toggles.push(r.connectionId);f.plugins.get(r.connectionId+'-default').status='enabled'
    return {ok:true}
  }
  await c.scan();await c.enableEverywhere(await c.reviewEverywhere())
  assert.deepEqual(toggles,[]);assert.deepEqual(f.installs(),[])
  assert.equal(c.rows().find(r=>r.install==='inactive').state,'enable')
})

for(const reason of ['skipped','excluded','capabilities','source','revision','revoked','pause','removed','timeout'])
  test('everywhere: respects '+reason,async t=>{
    const f=allDevices(),c=f.client,call=f.host.requestProfile
    await c.scan();const preview=await c.reviewEverywhere()
    assert.deepEqual(f.installs(),[])
    if(reason==='skipped'){
      f.add('west');await c.scan();c.select(1,false)
    }
    await c.enableEverywhere(preview)
    if(reason==='excluded')await c.exclude('west',true)
    if(reason==='pause')await c.setEnabled(false)
    if(reason==='source')c.settings.setSource('https://elsewhere.example/test.git')
    if(reason!=='skipped')f.add('west')
    let checks=0,attempts=0
    f.host.requestProfile=async(r,m,p)=>{
      if(p.action==='install'){attempts++;if(reason==='timeout')throw Error('timeout')}
      const result=await call(r,m,p)
      if(p.action==='inspect' && r.connectionId==='west'){
        checks++
        if(reason==='capabilities')result.capabilities={hash:'changed',declared:['new']}
        if(reason==='revision')result.sha='b'.repeat(40)
        if(reason==='revoked' && checks===2)c.disableEverywhere()
      }
      return result
    }
    await c.scan()
    if(reason==='removed')f.plugins.delete('west-default')
    const later=Date.now()+600000;t.mock.method(Date,'now',()=>later)
    await createRuntime(f.host,f.context,()=>{}).scan();await c.scan()
    assert.equal(attempts,['removed','timeout'].includes(reason)?1:0)
    if(reason==='revoked')assert.equal(c.everywhere(),undefined)
  })

test('everywhere: a cancelled slow review cannot replace the next confirmation',async()=>{
  const f=allDevices(),c=f.client,call=f.host.requestProfile
  await c.scan()
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  f.host.requestProfile=async(r,m,p)=>{
    if(p.action==='inspect'){started.resolve();await gate.promise}
    return call(r,m,p)
  }
  const slow=c.reviewEverywhere().catch(()=>null)
  await started.promise;f.host.requestProfile=call
  const latest=await c.reviewEverywhere()
  gate.resolve();await slow
  assert(!c.everywhere());await c.enableEverywhere(latest)
  assert.equal(c.everywhere().sha,f.rev)
})

for(const mode of ['on','off','source change','other window','unload','failed verification'])
  test('one-click setup while discovery is pending: '+mode,async()=>{
    const f=allDevices(),c=f.client,call=f.host.requestProfile
    f.add('west')
    const gate=Promise.withResolvers(),started=Promise.withResolvers()
    f.host.requestProfile=async(r,m,p)=>{
      if(p.action==='list' && r.connectionId==='west'){started.resolve();await gate.promise}
      if(mode==='failed verification' && p.action==='inspect' && r.connectionId==='base')return {ok:false}
      return call(r,m,p)
    }
    const scan=c.scan();await started.promise
    assert.equal(typeof c.startEverywhere,'function')
    const start=c.startEverywhere()
    assert(c.preparingEverywhere());assert(!c.everywhere());assert.deepEqual(f.installs(),[])
    if(mode==='off')c.disableEverywhere()
    if(mode==='other window')createRuntime(f.host,f.context,()=>{}).disableEverywhere()
    if(mode==='source change')c.settings.setSource('https://other.example/repo')
    if(mode==='unload')f.disposers.forEach(d=>d())
    gate.resolve();await Promise.all([scan,start])
    assert(!c.preparingEverywhere());assert.equal(!!c.everywhere(),mode==='on')
    assert.deepEqual(f.installs(),mode==='on'?['west-default']:[])
    if(mode==='failed verification')assert(c.setupProblem())
  })

test('everywhere: a second window turning off invalidates an outstanding confirmation',async()=>{
  const f=allDevices(),c=f.client;await c.scan()
  const preview=await c.reviewEverywhere()
  createRuntime(f.host,f.context,()=>{}).disableEverywhere()
  await assert.rejects(c.enableEverywhere(preview),/changed/)
  assert(!c.everywhere())
})

test('everywhere: a second window preserves other profile skips',async()=>{
  const f=allDevices(),c=f.client,other=createRuntime(f.host,f.context,()=>{})
  f.add('west');f.add('east');await c.scan();await other.scan()
  c.select(1,false);other.select(2,false)
  await other.enableEverywhere(await other.reviewEverywhere())
  assert.deepEqual(f.installs(),[])
})

test('everywhere: an uncertain write stays manual even after renewal and restart',async t=>{
  const f=allDevices(),c=f.client,call=f.host.requestProfile
  let attempts=0
  f.host.requestProfile=async(r,m,p)=>{
    if(p.action==='install'){attempts++;throw Error('timeout')}
    return call(r,m,p)
  }
  f.add('west');await c.scan();await c.enableEverywhere(await c.reviewEverywhere())
  const later=Date.now()+600000;t.mock.method(Date,'now',()=>later)
  await c.scan();c.disableEverywhere()
  const other=createRuntime(f.host,f.context,()=>{});await other.scan()
  await other.enableEverywhere(await other.reviewEverywhere())
  assert.equal(attempts,1)
})

test('everywhere: an inactive profile disabled after the review never receives a toggle',async()=>{
  const f=allDevices(),c=f.client
  f.add('west');f.plugins.set('west-default',{...f.installed,status:'not enabled'})
  await c.scan();const preview=await c.reviewEverywhere()
  f.plugins.get('west-default').status='disabled'
  await c.enableEverywhere(preview)
  assert.equal(c.rows()[1].state,'disabled')
  assert(!f.calls.some(c=>c.args.action==='toggle'))
})

async function trustedLab(){
  const f=fixture(),client=createRuntime(f.host,f.context,()=>{})
  f.fleet.sources.push({connectionId:'away',installId:'other',label:'Laptop',reachable:true})
  const add=profile=>f.fleet.agents.push({connectionId:'away',connectionKind:'remote',connectionLabel:'Laptop',profile})
  add('tester');add('skip')
  await client.scan();client.select(2,false)
  const entry=client.rows()[1]
  await client.apply(client.revision(),undefined,[entry])
  assert.equal(client.autoProfiles(entry.install)?.sha,f.rev)
  return {...f,client,add,entry,installs:()=>f.calls.filter(c=>c.args.action==='install').map(c=>c.key)}
}

for(const outcome of ['ready','disabled','expired','revoked','missing'])test('first list delayed by gateway startup: '+outcome,async t=>{
  const f=await trustedLab(),call=f.host.requestProfile,now=Date.now()
  f.add('sound')
  f.host.requestProfile=async(r,m,p)=>{
    if(p.action==='list' && r.targetProfile==='sound')throw Error('profile still starting')
    return call(r,m,p)
  }
  await f.client.scan();await f.client.scanIfChanged()
  assert.equal(f.client.rows().find(r=>r.route.targetProfile==='sound').state,'unavailable')
  assert.equal(f.installs().length,1)
  f.host.requestProfile=call
  if(outcome==='expired')t.mock.method(Date,'now',()=>now+180000)
  if(outcome==='revoked')f.client.revokeAutoProfiles('other')
  if(outcome==='disabled')f.plugins.set('other-sound',{...f.installed,status:'disabled'})
  if(outcome==='missing'){
    f.fleet.agents.pop();await f.client.scan();f.add('sound')
  }
  await f.client.scan();f.plugins.delete('other-sound');await f.client.scan()
  assert.deepEqual(f.installs(),outcome==='ready'?['other-tester','other-sound']:['other-tester'])
})

test('an automatic install cannot overwrite another window’s uncertain manual write',async()=>{
  const f=await trustedLab(),call=f.host.requestProfile
  const other=createRuntime({...f.host,requestProfile:async(r,m,p)=>{
    if(p.action==='install'){attempts++;throw Error('timeout')}
    return call(r,m,p)
  }},f.context,()=>{})
  let attempts=0,inspections=0,marker
  f.add('late')
  f.host.requestProfile=async(r,m,p)=>{
    if(r.targetProfile==='late'){
      if(p.action==='inspect')inspections++
      if(p.action==='install')attempts++
      if(m==='profiles.list' && inspections===2 && !marker){
        await other.scan()
        const row=other.rows().find(x=>x.route.targetProfile==='late')
        await other.apply(other.revision(),[row])
        marker=structuredClone(f.context.storage.get('setup-pending-v1'))
      }
    }
    return call(r,m,p)
  }
  await f.client.scan()
  assert(marker?.[JSON.stringify(['other','late'])])
  assert.equal(attempts,1)
  assert.deepEqual(f.context.storage.get('setup-pending-v1'),marker)
})

test('one-time trusted device setup only covers new profiles on the exact approved release',async()=>{
  const f=await trustedLab()
  f.client.shareLabels(true)
  f.add('new');f.add('disabled');f.plugins.set('other-disabled',{...f.installed,status:'disabled'})
  f.fleet.sources.push({connectionId:'second',installId:'third',label:'Another',reachable:true})
  f.fleet.agents.push({connectionId:'second',connectionKind:'remote',connectionLabel:'Another',profile:'fresh'})
  await f.client.scanIfChanged()
  assert.deepEqual(f.installs(),['other-tester','other-new'])
  assert(!JSON.stringify(f.client.shared()).includes('new'))
  f.plugins.delete('other-new');f.plugins.delete('other-disabled');await f.client.scan()
  assert.deepEqual(f.installs(),['other-tester','other-new'],'never reinstall a removed plugin')
  f.client.revokeAutoProfiles('other');f.add('later');await f.client.scan()
  assert.equal(f.client.autoProfiles('other'),undefined);assert.equal(f.installs().length,2)
})

for(const [phase,title] of [
  ['install','revoking while installing a replacement cancels its automatic setup grant'],
  ['fingerprint','a second window can revoke while a replacement is being fingerprinted'],
  ['first opt-in','a later turn-off cancels an opt-in even when already off'],
  ['unchanged','renewal preserves previously observed profiles absent from the current roster'],
])test(title,async t=>{
  const f=await trustedLab(),call=f.host.requestProfile,sha='b'.repeat(40)
  const other=createRuntime(f.host,f.context,()=>{})
  if(phase==='first opt-in')other.revokeAutoProfiles('other')
  f.client.settings.setSource(f.src)
  f.host.requestProfile=async(r,m,p)=>{
    const result=await call(r,m,p)
    if(p.action==='inspect')result.sha=sha
    if(p.action==='install'){
      f.plugins.get('other-'+r.targetProfile).installed_sha=sha
      if(phase==='install')f.client.revokeAutoProfiles('other')
    }
    return result
  }
  // A renewed grant must not forget a profile temporarily absent from its roster.
  f.fleet.agents=f.fleet.agents.filter(a=>a.profile!=='tester')
  f.add('next');await f.client.scan()
  const entry=f.client.rows().find(r=>r.route.targetProfile==='next')
  assert.equal(entry.review.sha,sha)
  if(phase==='fingerprint' || phase==='first opt-in'){
    const digest=crypto.subtle.digest.bind(crypto.subtle)
    t.mock.method(crypto.subtle,'digest',async(...args)=>{
      const result=await digest(...args)
      other.revokeAutoProfiles('other')
      return result
    })
  }
  await f.client.apply(f.client.revision(),undefined,[entry])
  assert.deepEqual(f.installs(),['other-tester','other-next'])
  assert.equal(f.client.failed(),false)
  assert.equal(other.autoProfiles('other')?.sha,phase==='unchanged'?sha:undefined)
  if(phase==='unchanged'){
    f.plugins.delete('other-tester');f.add('tester');await f.client.scan()
    assert.deepEqual(f.installs(),['other-tester','other-next'])
  }
})

test('a policy outage cannot turn a timed-out manual install into a fresh profile after restart',async t=>{
  const f=await trustedLab(),call=f.host.requestProfile,now=Date.now()
  let attempts=0
  f.add('new')
  f.host.requestProfile=async(r,m,p)=>{
    if(r.connectionId==='base' && m.endsWith('.policy'))throw Error('offline')
    if(p.action==='install'){attempts++;throw Error('timeout')}
    return call(r,m,p)
  }
  await f.client.scan()
  assert.equal(f.client.pendingPolicies(),1)
  assert.equal(attempts,0)
  const entry=f.client.rows().find(r=>r.route.targetProfile==='new')
  await f.client.apply(f.client.revision(),[entry])
  assert.equal(attempts,1)
  assert.equal(f.client.rows().find(r=>r.route.targetProfile==='new').state,'unconfirmed')
  f.disposers.splice(0).forEach(d=>d())
  t.mock.method(Date,'now',()=>now+180000)
  f.host.requestProfile=call
  const client=createRuntime(f.host,f.context,()=>{})
  f.add('fresh');await client.scan()
  assert.equal(client.pendingPolicies(),0)
  assert.deepEqual(f.installs(),['other-tester','other-fresh'])
  assert.equal(client.rows().find(r=>r.route.targetProfile==='new').state,'install')
})

test('disabled, skipped and unattempted profiles seen during a policy outage stay manual',async()=>{
  const f=await trustedLab(),call=f.host.requestProfile
  f.host.requestProfile=async(r,m,p)=>{
    if(r.connectionId==='base' && m.endsWith('.policy'))throw Error('offline')
    return call(r,m,p)
  }
  f.add('disabled');f.add('skipped');f.add('waiting')
  f.plugins.set('other-disabled',{...f.installed,status:'disabled'})
  await f.client.scan()
  assert.equal(f.client.pendingPolicies(),1)
  f.client.select(f.client.rows().findIndex(r=>r.route.targetProfile==='skipped'),false)
  f.plugins.delete('other-disabled');f.host.requestProfile=call
  await f.client.scan()
  assert.equal(f.client.pendingPolicies(),0)
  assert.deepEqual(f.installs(),['other-tester'])
  assert.ok(f.client.autoProfiles('other').known.includes('skipped'))
})

for(const timing of ['before','after'])test(`a manual attempt ${timing} another window opts in is not retried`,async t=>{
  const f=fixture(),call=f.host.requestProfile
  const first=createRuntime(f.host,f.context,()=>{}),second=createRuntime(f.host,f.context,()=>{})
  f.fleet.agents.push({...f.fleet.agents[0],profile:'tester'})
  await first.scan()
  f.fleet.agents.push({...f.fleet.agents[0],profile:'later'})
  await second.scan()
  const optIn=()=>first.apply(first.revision(),undefined,[first.rows()[1]])
  let tries=0
  f.host.requestProfile=async(r,m,p)=>{
    if(p.action!=='install' || r.targetProfile!=='later')return call(r,m,p)
    tries++
    if(timing==='before')throw Error('timeout')
    return {ok:false}
  }
  if(timing==='after')await optIn()
  await second.apply(second.revision(),[second.rows()[2]])
  assert.equal(tries,1)
  if(timing==='before'){
    assert.equal(second.rows()[2].state,'unconfirmed')
    await optIn()
  }
  assert.ok(first.autoProfiles('alpha'))
  const later=Date.now()+180000
  t.mock.method(Date,'now',()=>later)
  await first.scan()
  assert.equal(tries,1)
})

test('future setup does not follow a replacement, source change, policy change or unconfirmed write',async()=>{
  for(const kind of ['source','replace','denied','ambiguous','failure','changed-capabilities','revoke']){
    const f=await trustedLab(),old=f.host.requestProfile
    if(kind==='source')f.client.settings.setSource('https://example.org/new.git')
    if(kind==='replace')f.fleet.sources[1].installId='elsewhere'
    if(kind==='denied')f.client.settings.exclude('other',true,'new')
    if(kind==='ambiguous')f.add('new')
    let tries=0,probes=0
    f.host.requestProfile=async(r,m,p)=>{
      if(r.profile==='new' && p.action==='inspect'){
        if(kind==='changed-capabilities')return {...await old(r,m,p),capabilities:{declared:['new'],hash:'other'}}
        if(kind==='revoke' && ++probes===2)f.client.revokeAutoProfiles('other')
      }
      if(r.profile==='new' && p.action==='install'){tries++;throw Error('uncertain')}
      return old(r,m,p)
    }
    f.add('new');await f.client.scan();await f.client.scan()
    assert.equal(tries,kind==='failure'?1:0,kind)
    assert.deepEqual(f.installs(),['other-tester'])
  }
})

test('new gateway, later profile, offline reconnect and disposal without automatic installs or duplicate approvals',async()=>{
  const f=fixture();let rev=0
  const client=createRuntime(f.host,f.context,()=>rev++)
  await client.scan();assert.equal(client.rows()[0].state,'ready')
  f.fleet.sources.push({connectionId:'other',installId:'west',label:'Laptop',reachable:true})
  f.fleet.agents.push({connectionId:'other',connectionKind:'remote',connectionLabel:'Laptop',profile:'public',targetProfile:'tester'})
  await client.scanIfChanged()
  assert.equal(client.rows()[1].state,'install');assert.equal(f.plugins.size,1)
  await Promise.all([client.apply(),client.apply()]);assert.equal(f.plugins.size,2)
  assert.equal(f.calls.filter(c=>c.args.action==='install').length,1)
  f.fleet.agents.push({...f.fleet.agents[1],profile:'another',targetProfile:'art'})
  await client.scanIfChanged()
  assert.equal(client.rows().filter(x=>x.selected).length,1)
  await client.exclude('west',true)
  assert.equal(f.rules.get('alpha-default').install,'west')
  assert.equal(client.rows().filter(x=>x.selected).length,0)
  f.fleet.sources[1].reachable=false;await client.scanIfChanged()
  assert.equal(client.rows()[1].state,'offline')
  f.fleet.sources[1].reachable=true;await client.scanIfChanged()
  assert.equal(client.rows()[1].state,'excluded')
  await client.exclude('west',false)
  assert.equal(client.rows()[2].state,'install')
  f.disposers.forEach(d=>d());const before=f.calls.length
  await client.pump();assert.equal(f.calls.length,before);assert.ok(rev>0)
})

test('a missed exclusion reaches a returning profile, survives client restart and is never an auto-grant',async()=>{
  const f=fixture(),call=f.host.requestProfile
  let reject=true
  const writes=[]
  f.host.requestProfile=async (...args)=>{
    if(args[1].endsWith('.policy') && args[2].change){
      writes.push(args[2].change)
      if(reject)throw Error('offline')
    }
    return call(...args)
  }
  const first=createRuntime(f.host,f.context,()=>{})
  await first.scan();assert.deepEqual(await first.exclude('west',true),['Studio'])
  assert.equal(first.settings.allows('west','tester'),false)
  assert.equal(first.pendingPolicies(),1)
  assert.equal(writes.length,1,'an explicit choice is not sent twice in one operation')
  f.disposers.splice(0).forEach(d=>d());reject=false
  const again=createRuntime(f.host,f.context,()=>{})
  await again.scan();assert.deepEqual(f.rules.get('alpha-default'),{install:'west',blocked:true})
  assert.equal(again.pendingPolicies(),0)
  const prior=writes.length;await again.scan();assert.equal(writes.length,prior)
  f.fleet.sources[0].reachable=false;await again.scanIfChanged()
  f.fleet.sources[0].reachable=true;f.rules.clear();await again.scanIfChanged()
  assert.deepEqual(f.rules.get('alpha-default'),{install:'west',blocked:true})
  assert(writes.every(c=>c.blocked===true));assert(!f.calls.some(c=>c.args.action==='install'))
  const later=createRuntime(f.host,{...f.context,storage:new Map()},()=>{})
  await later.scan();assert.equal(later.settings.allows('west','tester'),false)
  assert.equal(writes.length,prior+1)
  f.disposers.forEach(d=>d())
})

test('pause is reconciled even when locally disabled, without relay, installer, or automatic re-enable',async()=>{
  const f=fixture(),call=f.host.requestProfile
  let paused=false,miss=true
  const writes=[]
  f.host.requestProfile=async (...args)=>{
    if(!args[1].endsWith('.policy'))return call(...args)
    const change=args[2].change
    if(change){writes.push(change);if(miss)throw Error('offline');paused=change.enabled===false}
    return {enabled:!paused,excluded:[]}
  }
  const c=createRuntime(f.host,f.context,()=>{})
  await c.scan();await c.pump();await c.setEnabled(false);assert(!paused)
  f.calls.length=0;miss=false;await c.scanIfChanged();assert(paused)
  const prior=writes.length;await c.scanIfChanged();assert.equal(writes.length,prior)
  assert(writes.every(c=>c.enabled===false));assert(!f.calls.some(c=>c.method.endsWith('.index') || c.args.action==='install'))
  f.disposers.forEach(d=>d())
})

test('a late exclusion write cannot undo a more recent explicit choice on this Desktop',async()=>{
  const f=fixture(),call=f.host.requestProfile
  let arrived,release
  const blocked=new Promise(r=>arrived=r),slow=new Promise(r=>release=r)
  const writes=[]
  f.host.requestProfile=async (...args)=>{
    const change=args[2].change
    if(change?.blocked){arrived();await slow}
    if(change)writes.push(change.blocked)
    return call(...args)
  }
  const c=createRuntime(f.host,f.context,()=>{})
  c.settings.exclude('west',true)
  const scanning=c.scan();await blocked
  const lift=c.exclude('west',false)
  await new Promise(resolve=>setImmediate(resolve));release()
  await Promise.all([scanning,lift])
  assert.deepEqual(writes,[true,false]);assert.equal(f.rules.get('alpha-default').blocked,false)
  assert(c.settings.allows('west','default'))
  f.disposers.forEach(d=>d())
})

test('only the excluded profile is repaired and a learned denial is never forwarded to another gateway',async()=>{
  const f=fixture(),call=f.host.requestProfile
  f.fleet.sources.push({connectionId:'away',installId:'other',label:'Away',reachable:true})
  f.fleet.agents.push({connectionId:'away',connectionKind:'remote',profile:'id',targetProfile:'tester'})
  f.plugins.set('other-tester',f.installed)
  const writes=[],held=new Map([['base',[['remote','other']]],['away',[]]])
  f.host.requestProfile=async (route,method,args)=>{
    if(!method.endsWith('.policy'))return call(route,method,args)
    const rules=held.get(route.connectionId)
    if(args.change){writes.push([route.connectionId,args.change]);rules.push([args.change.install,args.change.target])}
    return {enabled:true,excluded:structuredClone(rules)}
  }
  const c=createRuntime(f.host,f.context,()=>{})
  c.settings.exclude('other',true,'tester');await c.scan();await c.scan()
  assert.deepEqual(writes.map(r=>r[0]).sort(),['away','base'])
  for(const [,change] of writes)assert.deepEqual(change,{install:'other',target:'tester',blocked:true})
  assert(c.settings.allows('other','default'));assert(!c.settings.allows('other','tester'))
  assert(!c.settings.allows('remote','other'));assert(!held.get('away').some(([i])=>i==='remote'))
  f.disposers.forEach(d=>d())
})

test('a failed read after unblocking keeps the restriction visible and retries only the read',async()=>{
  const f=fixture(),call=f.host.requestProfile
  f.rules.set('alpha-default',{install:'west',blocked:true})
  let unreadable=false
  f.host.requestProfile=async (...args)=>{
    if(unreadable && args[1].endsWith('.policy') && !args[2].change)throw Error('offline')
    return call(...args)
  }
  const c=createRuntime(f.host,f.context,()=>{})
  await c.scan();assert(!c.settings.allows('west','tester'))
  unreadable=true
  assert.deepEqual(await c.exclude('west',false),['Studio'])
  assert(!c.settings.allows('west','tester'))
  assert.equal(c.pendingPolicies(),1)
  assert.equal(f.rules.get('alpha-default').blocked,false)
  unreadable=false;await c.scanIfChanged()
  assert(c.settings.allows('west','tester'));assert.equal(c.pendingPolicies(),0)
  assert.deepEqual(f.calls.filter(c=>c.args.change).map(c=>c.args.change),[{install:'west',blocked:false}])
  f.disposers.forEach(d=>d())
})

test('a client disposed during verification cannot finish an explicit permission grant',async()=>{
  const f=fixture(),call=f.host.requestProfile
  const c=createRuntime(f.host,f.context,()=>{})
  await c.scan();await c.exclude('west',true);f.calls.length=0
  f.host.requestProfile=async (...args)=>{
    if(args[1].endsWith('.capabilities'))f.disposers.forEach(d=>d())
    return call(...args)
  }
  await c.exclude('west',false)
  assert(!f.calls.some(c=>c.args.change?.blocked===false))
  assert.equal(f.rules.get('alpha-default').blocked,true)
})

test('papering over an unchanged roster never discards unsubmitted choices or reauthorizes a blocked profile',async()=>{
  const f=fixture(),client=createRuntime(f.host,f.context,()=>{})
  f.fleet.agents.push({...f.fleet.agents[0],profile:'other',targetProfile:'green'})
  await client.scan();client.select(1,false)
  const revision=client.revision()
  await client.scan();assert.equal(client.rows()[1].selected,false)
  assert.equal(client.revision(),revision)
  f.rules.set('alpha-default',{install:'alpha',blocked:true})
  await client.scan();assert.equal(client.settings.allows('alpha','default'),false)
  assert.equal(client.rows().some(x=>x.selected),false)
})

test('a page of long-running jobs does not starve workers beyond the parallelism budget',async()=>{
  const f=fixture(),call=f.host.requestProfile,seen=new Set(),sizes=[]
  const jobs=Array.from({length:19},(_,i)=>({key:'job-'+i,state:'running',relay:true,protocol:2,parent_install:'alpha',
    parent:'local-main',slot:i+1,install:'alpha',profile:'default',turn:1}))
  f.host.requestProfile=async(r,m,p)=>{
    if(m.endsWith('.index')){sizes.push(p.active);return {jobs,more:false}}
    if(m.endsWith('.lease')){seen.add(p.key);return {job:null}}
    return call(r,m,p)
  }
  const client=createRuntime(f.host,f.context,()=>{})
  await client.scan()
  for(let n=0;n<6;n++){
    await client.pump(); await new Promise(resolve=>setImmediate(resolve))
  }
  assert.equal(seen.size,jobs.length)
  assert.ok(sizes.includes(true),'subsequent pumps should not fetch the complete history')
  f.disposers.forEach(d=>d())
})

test('approved roster handoff contains labels only and is limited to the visible coordinating profile',async()=>{
  const f=fixture(),callbacks={}
  f.context.onRequest=(n,cb)=>callbacks[n]=cb
  f.fleet.sources.push({connectionId:'away',label:'Away',installId:'remote-id',reachable:true})
  f.fleet.agents.push({connectionId:'away',connectionKind:'remote',connectionLabel:'Away',profile:'id',targetProfile:'test'})
  const host={...f.host,state:{focusedSessionOwner:{get:()=>({connectionId:'base',profile:'default'})},focusedStoredSessionId:{get:()=> 'local-chat'}}}
  const client=createRuntime(host,f.context,()=>{})
  await client.scan()
  const req={payload:{profile:'default',install:'alpha'},sessionId:'local-chat',windowShowsSession:true,windowServesProfile:true,signal:{aborted:false},decline:()=>null}
  assert.equal(typeof callbacks.devices,'function')
  assert.equal(callbacks.devices(req),null)
  await client.apply()
  assert.equal(callbacks.devices(req),null,'plugin setup alone does not opt into discovery')
  client.shareLabels(true)
  const reply=callbacks.devices(req)
  assert.deepEqual(reply,[{label:'Studio',profiles:['default']},{label:'Away',profiles:['test']}])
  assert.equal(callbacks.devices({...req,windowServesProfile:false}),null)
  assert.equal(callbacks.devices({...req,payload:{profile:'default',install:'other'}}),null)
  assert.equal(callbacks.devices({...req,sessionId:'other'}),null)
  f.fleet.sources[1].label='https://gateway.invalid:8888'
  await client.scan()
  assert.deepEqual(callbacks.devices(req),[{label:'Studio',profiles:['default']}])
  f.fleet.sources[1].label='Away'
  await client.scan()
  await client.exclude('remote-id',true)
  assert.equal(callbacks.devices(req).length,1)
  f.disposers.forEach(d=>d());assert.equal(callbacks.devices(req),null)
})

for(const phase of ['queued','verifying','applying'])for(const change of ['exclude','pause','replace','dispose']){
  test(`do not disclose a ${phase} repository after ${change}`,async()=>{
    const f=fixture(),call=f.host.requestProfile,client=createRuntime(f.host,f.context,()=>{})
    client.settings.setSource(f.src)
    for(let i=1;i<=4;i++){
      const id='remote'+i
      f.fleet.sources.push({connectionId:id,installId:id,label:id,reachable:true})
      f.fleet.agents.push({connectionId:id,connectionKind:'remote',profile:'tester'})
    }
    if(phase==='applying')await client.scan()
    const gate=Promise.withResolvers(),started=Promise.withResolvers(),sent=[]
    let active=0,listed=false,checks=0
    f.host.requestProfile=async (route,method,args)=>{
      const last=route.connectionId==='remote4'
      if(last && method==='profiles.list' && listed){
        checks++
        if(phase==='verifying'){started.resolve();await gate.promise}
      }
      if(last && args.action==='list'){
        listed=true
        if(phase==='applying'){started.resolve();await gate.promise}
      }
      if(args.action==='inspect'){
        sent.push([route.connectionId,args.identifier])
        if(phase==='queued' && !last){if(++active===3)started.resolve();await gate.promise}
      }
      return call(route,method,args)
    }
    const work=phase==='applying'?client.apply(client.revision(),client.rows().filter(r=>r.install==='remote4')):client.scan()
    await started.promise
    if(change==='pause')client.settings.setEnabled(false)
    if(change==='exclude')client.settings.exclude('remote4',true)
    if(change==='replace')client.settings.setSource('https://example.org/replacement.git')
    if(change==='dispose')f.disposers.forEach(d=>d())
    gate.resolve();await work
    assert(!sent.some(([id])=>id==='remote4'),'stale repository disclosed')
    if(phase==='queued'){assert.equal(sent.length,3);assert.equal(checks,0)}
    assert(!f.calls.some(c=>c.args.action==='install'))
    if(change!=='dispose')f.disposers.forEach(d=>d())
  })
}

function legacyWorker(inspect) {
  const f=fixture(),call=f.host.requestProfile,owner={profile:'default',connectionId:'base'}
  delete f.installed.installed_source;delete f.installed.installed_sha
  f.fleet.sources.push({connectionId:'away',installId:'other',label:'Laptop',reachable:true})
  f.fleet.agents.push({connectionId:'away',connectionKind:'remote',connectionLabel:'Laptop',profile:'tester'})
  const listeners=new Set()
  let sid='local-chat'
  f.host.state={focusedSessionOwner:{get:()=>owner},focusedStoredSessionId:{get:()=>sid,
    listen(fn){listeners.add(fn);return ()=>listeners.delete(fn)}}}
  f.focus=id=>{sid=id;for(const listener of listeners)listener(id)}
  f.host.requestProfile=async (route,method,args)=>{
    if(args.action==='inspect')await inspect()
    const result=await call(route,method,args)
    if(method.endsWith('.capabilities') && args.installation)result.public_revision=f.rev
    return result
  }
  return {...f,owner,client:createRuntime(f.host,f.context,()=>{})}
}

const launchText='Use Linked Work to launch three separate parallel threads on my other device, Laptop, using the tester profile.\n1. System overview\n2. System health\n3. Software overview\nDo not perform these tasks locally.'
async function launchFixture(mode='off') {
  const f=legacyWorker(async()=>{}),call=f.host.requestProfile
  f.mode=mode
  f.host.requestProfile=async(route,method,args)=>{
    if(method!=='config.get')return call(route,method,args)
    assert.equal(route.connectionId,'base');assert.deepEqual(args,{profile:'default',key:'approvals.mode'})
    if(f.mode==='error')throw Error('offline')
    return {value:f.mode}
  }
  await f.client.scan()
  f.parent={...f.client.rows().find(r=>r.install==='alpha'),stored:'local-chat'}
  f.items=['overview','health','software'].map(task=>({machine:'Laptop',profile:'tester',task}))
  f.send=async(text=launchText,extra={})=>{
    const hint=await f.client.note({text,attachments:undefined,...extra},f.owner)
    return hint?.text.match(/request_ref="([a-f0-9]{32})"/)?.[1]
  }
  return f
}

test('one explicit text batch can start once under the coordinating profile’s Off mode',async()=>{
  const f=await launchFixture(),ref=await f.send()
  assert.ok(ref)
  const permit=f.client.claimLaunch(f.parent,ref,f.items)
  assert.ok(permit);assert.equal(await permit.check(),true)
  assert.equal(f.client.claimLaunch(f.parent,ref,f.items),null)
  f.mode='manual';assert.equal(await permit.check(),false)
})

test('the three-thread read-only check can include negative safety constraints',async()=>{
  const f=await launchFixture()
  assert.ok(await f.send(launchText+'\nCheck installed software versions. Do not modify anything or install anything.'))
  assert.ok(await f.send('Use Linked Work to ask Laptop’s tester to reply READY.'))
  assert.ok(await f.send('Use Linked Work to ask Laptop using the tester profile to report uptime.'))
  assert.ok(await f.send('Please use Linked Work to run a task on Laptop with the tester profile: report uptime.'))
})

test('manual, smart, missing or unreadable modes cannot supply a launch reference',async()=>{
  const f=await launchFixture()
  for(const mode of ['manual','smart','error',null,false,'OFF','auto']){
    f.mode=mode;assert.equal(await f.send(),undefined)
  }
})

test('regeneration, restored input and stale composer references always need review',async()=>{
  const f=await launchFixture(),ref=await f.send()
  const restored=await f.client.note({text:launchText},f.owner)
  assert.doesNotMatch(restored.text,/request_ref=/)
  assert.equal(f.client.claimLaunch(f.parent,ref,f.items),null)
  const later=await f.send();assert.ok(later)
  assert.equal(f.client.claimLaunch({...f.parent,stored:'local-other'},later,f.items),null)
})

test('profile setup cancels a pending automatic start, even after setup has finished',async()=>{
  const f=await launchFixture(),ref=await f.send()
  await f.client.apply()
  assert.equal(f.client.claimLaunch(f.parent,ref,f.items),null)
})

test('a fresh draft can bind once, leaving and returning cannot revive a launch',async()=>{
  const f=await launchFixture()
  f.focus(null)
  const first=await f.send();assert.ok(first)
  f.focus('local-chat')
  assert.ok(f.client.claimLaunch(f.parent,first,f.items))
  const second=await f.send();assert.ok(second)
  f.focus('local-elsewhere');f.focus('local-chat')
  assert.equal(f.client.claimLaunch(f.parent,second,f.items),null)
})

test('an explicit launch does not wait on unrelated plugin inventory during cold start',async()=>{
  const f=legacyWorker(async()=>{}),original=f.host.requestProfile,gate=Promise.withResolvers()
  const agents=f.host.agents
  let probes=0
  f.host.agents=()=>{probes++;return agents()}
  f.host.requestProfile=async(route,method,args)=>{
    if(method==='config.get')return {value:'off'}
    if(method==='plugins.manage')await gate.promise
    return original(route,method,args)
  }
  const scan=f.client.scan()
  let timer
  try {
    const request=f.client.note({text:launchText,attachments:[]},f.owner)
    const result=await Promise.race([request,new Promise(resolve=>{timer=setTimeout(resolve,300)})])
    assert.match(result?.text || '',/request_ref=/)
    assert.equal(probes,1,'reuse the initial device lookup instead of a second cold probe')
  } finally {clearTimeout(timer);gate.resolve();await scan}
})

test('never arm for ambiguous destinations, review requests, attachments or setup',async()=>{
  const f=await launchFixture()
  for(const text of ['Explain Linked Work.','Could you '+launchText,'Do not '+launchText,
    launchText+' Wait for approval.',launchText+' Send the project.',launchText+' Install the plugin.',
    launchText+' Show me the plan first.',launchText+' Do not start yet.',launchText+' Ask me first.',
    launchText.replace('Laptop','Somewhere'),launchText.replace('tester','other')]){
    assert.equal(await f.send(text),undefined,text)
  }
  assert.equal(await f.send(launchText,{attachments:[{}]}),undefined)
  f.fleet.sources.push({connectionId:'duplicate',label:'Laptop',installId:'different',reachable:true})
  await f.client.scan();assert.equal(await f.send(),undefined)
})

test('a different destination, missing profile, file request, override or extra job leaves the whole batch for review',async()=>{
  const f=await launchFixture()
  for(const mismatch of [{machine:'Studio'},{profile:'default'},{profile:undefined},{project:'current'},{model:'opus'},{reasoning:'high'},{provider:'hub'}]){
    const ref=await f.send();assert.ok(ref)
    assert.equal(f.client.claimLaunch(f.parent,ref,[...f.items.slice(1),{...f.items[0],...mismatch}]),null)
    assert.equal(f.client.claimLaunch(f.parent,ref,f.items),null)
  }
  assert.equal(f.client.claimLaunch(f.parent,await f.send(),[...f.items,f.items[0]]),null)
})

test('a new message, replacement, lost focus, revoked policy or unloaded plugin cancels pending launches',async()=>{
  for(const change of ['new','replace','focus','exclude','unload']){
    const f=await launchFixture(),ref=await f.send()
    assert.equal(f.client.claimLaunch(f.parent,'stale',f.items),null)
    const permit=f.client.claimLaunch(f.parent,ref,f.items);assert.ok(permit)
    if(change==='new')await f.send('Hello')
    if(change==='replace')f.fleet.sources[1].installId='replaced'
    if(change==='focus')f.host.state.focusedStoredSessionId.get=()=> 'local-other'
    if(change==='exclude')f.client.settings.exclude('other',true)
    if(change==='unload')f.disposers.forEach(d=>d())
    assert.equal(await permit.check(),false,change)
  }
})

test('the first request and text worker are ready before optional Git inspection finishes',async()=>{
  const gate=Promise.withResolvers(),started=Promise.withResolvers()
  const f=legacyWorker(()=>{started.resolve();return gate.promise})
  const scan=f.client.scan(),draft={text:'Use Linked Work to ask Laptop’s tester to reply READY.'}
  const first=f.client.note(draft,f.owner)
  try {
    await started.promise
    const hint=await first
    assert.equal(hint.userText,draft.text)
    assert.match(hint.text,/::linked-work/)
    assert(f.calls.some(c=>c.method.endsWith('.policy')))
    assert.equal(workerReadiness(f.client.rows().find(r=>r.install==='other'),false),'worker')
  } finally {gate.resolve();await scan;f.disposers.forEach(d=>d())}
  assert.equal(f.client.rows().find(r=>r.install==='other').state,'install')
})

test('optional Git inspection timeout leaves confirmed absence usable for text alone',async()=>{
  let attempts=0
  const f=legacyWorker(()=>{attempts++;throw Error('timed out')})
  await f.client.scan()
  const row=f.client.rows().find(r=>r.install==='other')
  assert.equal(attempts,1)
  assert.equal(workerReadiness(row,false),'worker')
  assert.equal(workerReadiness(row,true),'setup')
  assert(!row.selected && !row.review)
  await f.client.apply()
  assert(!f.calls.some(c=>c.args.action==='install'))
  f.disposers.forEach(d=>d())
})

test('the first explicit request waits for discovery but normal chat never waits',async()=>{
  const f=fixture(),call=f.host.requestProfile,gate=Promise.withResolvers()
  const owner={profile:'default',connectionId:'base'}
  f.host.state={focusedSessionOwner:{get:()=>owner},focusedStoredSessionId:{get:()=> 'local-chat'}}
  f.host.requestProfile=async (...args)=>{await gate.promise;return call(...args)}
  const runtime=createRuntime(f.host,f.context,()=>{})
  const scan=runtime.scan()
  const normal={text:'What is left before release?'}
  const explicit={text:'Use Linked Work to ask Studio’s tester to reply READY.'}
  assert.equal(runtime.note(normal,owner),normal)
  const first=runtime.note(explicit,owner)
  gate.resolve();await scan
  const hint=await first
  assert.equal(hint.userText,explicit.text)
  assert.match(hint.text,/::linked-work/)
  assert(!f.calls.some(c=>c.method==='prompt.submit' || c.args.action==='install'))
  f.disposers.forEach(d=>d())
})

test('a pending first request cannot follow focus into another chat',async()=>{
  const f=fixture(),owner={profile:'default',connectionId:'base'}
  let sid='local-chat'
  f.host.state={focusedSessionOwner:{get:()=>owner},focusedStoredSessionId:{get:()=>sid}}
  const runtime=createRuntime(f.host,f.context,()=>{})
  const scan=runtime.scan()
  const first=runtime.note({text:'Use Linked Work to confirm READY.'},owner)
  sid='local-other';await scan
  assert.equal(await first,null)
  f.disposers.forEach(d=>d())
})

test('current-chat discovery offers only a card format, never the private roster or an implicit launch',async()=>{
  const f=fixture(),hooks={}
  f.fleet.sources.push({connectionId:'west',installId:'x',reachable:true,label:'NeverReveal'})
  f.fleet.agents.push({connectionId:'west',profile:'research',targetProfile:'research',connectionKind:'remote',connectionLabel:'NeverReveal'})
  const runtime=createRuntime(f.host,f.context,()=>{})
  await runtime.scan()
  const draft={text:'Please delegate a packaging check to Studio.',attachments:[]}
  const owner={profile:'default',connectionId:'base'}
  assert.equal(typeof runtime.note,'function')
  const withNote=runtime.note(draft,owner)
  assert.equal(withNote.userText,draft.text);assert.equal(withNote.attachments,draft.attachments)
  assert.ok(withNote.text.startsWith(draft.text));assert.match(withNote.text,/::linked-work/)
  assert.doesNotMatch(withNote.text,/NeverReveal|research|alpha|test@example/)
  assert.equal(runtime.note(withNote,owner),withNote)
  for(const text of ['How does the network work?','/test Studio','Do not delegate to Studio.','My studio lamp is broken']){
    const normal={text};assert.equal(runtime.note(normal,owner),normal)
  }
  runtime.settings.setEnabled(false);assert.equal(runtime.note(draft,owner),draft)
  f.disposers.forEach(d=>d())
})


test('back link survives a new client and refuses stale or ambiguous routes and unrelated sessions',async()=>{
  const f=fixture(),call=f.host.requestProfile
  f.fleet.sources.push({connectionId:'new',installId:'beta',label:'Studio 2',reachable:true})
  f.fleet.agents.push({connectionId:'new',profile:'renamed-id',targetProfile:'tester',connectionKind:'remote',connectionLabel:'Studio 2'})
  f.plugins.set('beta-tester',f.installed)
  const job={key:'abc',protocol:2,state:'delivered',parent_install:'alpha',parent:'local-origin',stored:'local-work',install:'beta',profile:'tester',title:'Review',slot:1,batch:'round'}
  const known=[job]
  f.host.requestProfile=async(r,m,p)=>m.endsWith('.index')?{jobs:r.connectionId==='base' && !p.active?known:[],more:false}:call(r,m,p)
  const runtime=createRuntime(f.host,f.context,()=>{})
  await runtime.scan();await runtime.pump()
  assert.equal(typeof runtime.parentFor,'function')
  const owner={profile:'renamed-id',connectionId:'new'}
  const parent=()=>runtime.parentFor(owner,'local-work')
  assert.equal(parent().stored,'local-origin');assert.equal(parent().label,'Studio')
  assert.equal(parent().route.connectionId,'base')
  assert.ok(!runtime.parentFor(owner,'local-sibling'));assert.ok(!runtime.parentFor({...owner,profile:'tester'},'local-work'))
  f.fleet.sources[1].installId='another-machine';await runtime.scan();assert.ok(!parent())
  f.fleet.sources[1].installId='beta';await runtime.scan();assert.equal(parent().stored,'local-origin')
  runtime.settings.exclude('beta',true);assert.ok(!parent());runtime.settings.exclude('beta',false)
  f.fleet.sources[0].reachable=false;await runtime.scan();assert.ok(!parent())
  f.disposers.forEach(d=>d());assert.ok(!parent())
})

test('revoking label sharing closes active windows immediately, not just future setups',async()=>{
  const f=fixture(),callbacks={}
  f.context.onRequest=(n,cb)=>callbacks[n]=cb
  f.host.state={focusedSessionOwner:{get:()=>({connectionId:'base',profile:'default'})},focusedStoredSessionId:{get:()=> 'local-chat'}}
  const client=createRuntime(f.host,f.context,()=>{})
  await client.scan();client.shareLabels(true)
  const request={payload:{profile:'default',install:'alpha'},sessionId:'local-chat',windowShowsSession:true,windowServesProfile:true,signal:{aborted:false},decline:()=>null}
  assert.equal(callbacks.devices(request).length,1)
  f.fleet.sources[0].label='Renamed without re-approval'
  await client.scan()
  assert.equal(callbacks.devices(request),null)
  client.shareLabels(true)
  assert.equal(callbacks.devices(request)[0].label,'Renamed without re-approval')
  client.settings.share(false)
  assert.equal(callbacks.devices(request),null)
  f.disposers.forEach(d=>d())
})


test('an interrupted install reconciles the exact reviewed revision and never replays automatically after a reload',async()=>{
  const f=fixture(),call=f.host.requestProfile
  f.fleet.agents.push({...f.fleet.agents[0],profile:'later'})
  const client=createRuntime(f.host,f.context,()=>{})
  await client.scan();assert.equal(client.rows()[1].state,'install')
  let persisted,finished
  const started=new Promise(resolve=>{persisted=resolve}),pause=new Promise(resolve=>{finished=resolve})
  f.host.requestProfile=async (...args)=>{
    if(args[2].action==='install'){persisted();await pause}
    return call(...args)
  }
  const installing=client.apply();await started
  f.disposers.forEach(d=>d())
  const replacement=createRuntime(f.host,f.context,()=>{})
  await replacement.scan()
  const [next]=replacement.rows().filter(r=>r.route.targetProfile==='later')
  finished();await installing
  assert.equal(next.state,'unconfirmed');assert.equal(next.selected,false)
  await replacement.scan();assert.equal(replacement.rows()[1].state,'ready')
  assert.equal(f.calls.filter(c=>c.args.action==='install').length,1)
})

test('declined setup is remembered after restarting and does not hide a different new profile',async()=>{
  const f=fixture(),client=createRuntime(f.host,f.context,()=>{})
  f.fleet.agents.push({...f.fleet.agents[0],profile:'later'})
  await client.scan();client.select(1,false);f.disposers.forEach(d=>d())
  f.fleet.agents.push({...f.fleet.agents[0],profile:'fresh'})
  const second=createRuntime(f.host,f.context,()=>{})
  await second.scan();assert.equal(second.rows()[1].selected,false);assert.equal(second.rows()[2].selected,true)
  await second.apply();assert.equal(f.plugins.has('alpha-later'),false);assert.equal(f.plugins.has('alpha-fresh'),true)
})


test('immediate reconciliation includes an interrupted review and removes it after reset',async()=>{
  const f=fixture(),call=f.host.requestProfile
  let records=[]
  f.host.requestProfile=async(r,m,p)=>m.endsWith('.index')?{jobs:p.active?[]:records,more:false}:call(r,m,p)
  const client=createRuntime(f.host,f.context,()=>{})
  await client.scan();await client.pump()
  records=[{key:'pending',state:'reserved',protocol:2,parent_install:'alpha',parent:'local-main',
    batch:'sync-job-1',turn:1,profile:'test',install:'beta',slot:1}]
  await client.pump(true,true);assert.equal(client.links()[0]?.state,'reserved')
  records=[];await client.pump(true,true);assert.deepEqual(client.links(),[])
})
