import test from 'node:test'
import assert from 'node:assert/strict'
import {book, fingerprint} from '../src/links.mjs'
import * as relay from '../src/relay.mjs'
import {runRelay} from '../src/settings.mjs'

const parent = {install:'local',stored:'local-chat',route:{connectionId:'source',profile:'a',targetProfile:'main',mode:'local'}}
const target = {install:'remote',route:{connectionId:'pc',profile:'b',targetProfile:'tester',mode:'remote'}}
const grant = {install:'local',profile:'main',relay:true,peers:[]}

test('relay access is directional, tied to both installations, profile and connection', () => {
  const storage=new Map(), links=relay.membership(storage)
  assert.equal(links.allowed(parent,target),false)
  links.enable(parent,target,'Studio','Build')
  assert.equal(relay.membership(storage).allowed(parent,target),true)
  assert.ok(!JSON.stringify([...storage]).includes('local-chat'))
  assert.equal(links.allowed(target,parent),false)
  assert.equal(links.allowed({...parent,install:'other'},target),false)
  assert.equal(links.allowed(parent,{...target,route:{...target.route,targetProfile:'other'}}),false)
  assert.equal(relay.modeFor(grant,parent,[target],links),'relay')
  assert.equal(relay.modeFor(grant,parent,[target,{...target,install:'new'}],links),null)
  assert.equal(relay.modeFor({...grant,profile:'wrong'},parent,[target],links),null)
  links.remove(links.list()[0].id)
  assert.equal(links.allowed(parent,target),false)
})

async function example(){
  const storage=new Map(), links=relay.membership(storage), registry=book(storage)
  links.enable(parent,target,'Studio','Build')
  const job={...target, key:'request',batch:'work',state:'sending',turn:1,
    relay:{link:links.match(parent,target).id,nonce:'device',slot:1,turn:0,expires:Date.now()+60000,digest:await fingerprint('Check it')}}
  registry.reserve('group',parent,'digest'); registry.finish('group',[job])
  const remote={key:'request',batch:'work',install:'remote',profile:'tester',slot:1,state:'sending',turn:1,task:'Check it'}
  const calls=[]
  const host={requestProfile:async (route,method,args)=>{
    calls.push({route,method,args})
    switch(method){
      case 'profiles.list':return {install_id:route.connectionId==='source'?'local':'remote'}
      case 'runtime.describe':assert.deepEqual(args,{});return {capabilities:['durable-admission-v1']}
      case 'plugin.hermes-linked-work.relay':
        if(args.admission) Object.assign(remote,{stored:args.stored,admission:args.admission,state:args.outcome?'returning':'running'})
        return {...remote}
      case 'session.create':case 'session.resume':return {session_id:'local-test',stored_session_id:'local-test'}
      case 'session.title':return {}
      case 'prompt.submit':return {admission_id:'receipt',ref:{session_id:'local-test'}}
      case 'prompt.receipt':return {admission_id:'receipt',ref:{session_id:'local-test'},status:'terminal',outcome:'completed',result:{final_response:'Done'}}
      default:throw Error(method)
    }
  }}
  const step=()=>relay.relayStep(host,registry,links,'group',0)
  return {calls,links,registry,step,remote,storage,host}
}

test('only the reviewed brief goes to a new thread and only its exact receipt comes back',async()=>{
  const {step,calls,remote,storage}=await example()
  await step();assert.equal(remote.state,'running')
  await step();assert.equal(remote.state,'returning')
  assert.equal(calls.at(-1).args.reply,'Done')
  assert.equal(calls.filter(c=>c.method==='prompt.submit').length,1)
  assert.doesNotMatch(JSON.stringify([...storage]),/Check it|Done/)
})

test('a substituted brief, different stored id or revoked link cannot send anything',async()=>{
  const {step,calls,remote,links}=await example()
  remote.task='Not approved';await assert.rejects(step())
  assert.equal(calls.some(c=>c.method==='session.create'),false)
  remote.task='Check it';await step();remote.stored='foreign';await assert.rejects(step())
  assert.equal(calls.some(c=>c.method==='prompt.receipt'),false)
  links.remove(links.list()[0].id);calls.length=0;await step();assert.equal(calls.length,0)
  links.enable(parent,target,'Studio','Build');await step();assert.equal(calls.length,0)
})

test('a lost acknowledgment can only replay the binding, never the submitted prompt',async()=>{
  const {step,calls,remote}=await example()
  await step()
  delete remote.stored;delete remote.admission;remote.state='sending'
  await step()
  assert.equal(remote.state,'running')
  assert.equal(calls.filter(c=>c.method==='prompt.submit').length,1)
})

test('a fresh Desktop resumes a pending receipt and sends a follow-up to the original thread',async()=>{
  const {step,remote,storage,host,calls}=await example()
  await step()
  const restored=()=>relay.relayStep(host,book(storage),relay.membership(storage),'group',0)
  await restored()
  Object.assign(remote,{state:'sending',turn:2,task:'Check once more'})
  delete remote.admission
  await restored()
  const submits=calls.filter(c=>c.method==='prompt.submit')
  assert.deepEqual(submits.map(c=>c.args.session_id),['local-test','local-test'])
  assert.deepEqual(submits.map(c=>c.args.text),['Check it','Check once more'])
  assert.notEqual(submits[0].args.submission_id,submits[1].args.submission_id)
  assert.equal(calls.filter(c=>c.method==='session.create').length,1)
})

test('do not forward an unrelated result or send after the destination changes',async()=>{
  const {host,step,calls}=await example()
  const original=host.requestProfile
  host.requestProfile=async (route,method,args)=>method==='profiles.list' && route.connectionId==='pc'
    ? {install_id:'replacement'} : original(route,method,args)
  await assert.rejects(step())
  assert.equal(calls.some(c=>c.method==='session.create'),false)
  host.requestProfile=original
  await step()
  host.requestProfile=async (route,method,args)=>method==='prompt.receipt'
    ? {admission_id:'unrelated',ref:{session_id:'local-test'},status:'terminal',result:{final_response:'wrong'}}
    : original(route,method,args)
  await assert.rejects(step())
  assert.equal(calls.some(c=>c.args.reply),false)
})

test('legacy relay checks both sides before scheduling and after every awaited read',async()=>{
  for(const mode of ['blocked origin','paused during resume','excluded during resume','allowed']){
    const {registry,links,host,calls}=await example()
    let paused=false,blocked=mode==='blocked origin'?'local':''
    const request=host.requestProfile
    host.requestProfile=async (...args)=>{
      const result=await request(...args)
      if(args[1]==='session.resume'){
        if(mode==='paused during resume')paused=true
        if(mode==='excluded during resume')blocked='remote'
      }
      return result
    }
    let dispose,finish
    const finished=new Promise(resolve=>finish=resolve)
    host.retainProfile=async()=>finish
    const settings={enabled:()=>!paused,allows:install=>!paused && blocked!==install}
    runRelay({onDispose:d=>dispose=d,setInterval:()=>{}},registry,links,()=>{},{host,settings})
    if(mode!=='blocked origin')await finished
    dispose()
    assert.equal(calls.filter(c=>c.method==='prompt.submit').length,mode==='allowed'?1:0,mode)
    if(mode==='blocked origin')assert.equal(calls.length,0)
  }
})
