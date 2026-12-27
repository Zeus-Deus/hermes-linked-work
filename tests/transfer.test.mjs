import test from 'node:test'
import assert from 'node:assert/strict'
import { bridgeFiles, runFileRPC } from '../src/transfer.mjs'

const parent={install:'alpha',stored:'local-a',route:{connectionId:'c',mode:'local',profile:'default',targetProfile:'default'}}
const target={install:'beta',route:{connectionId:'d',mode:'remote',profile:'agent',targetProfile:'build'}}
const snapshot='a'.repeat(64),result='b'.repeat(64),stamp={key:'k'}

function files() {
  const missing=new Set(['a','b','c','d'].map(c=>c.repeat(64)))
  const sent=[],trace=[],progress=[]
  let drop=false,stopped=false,pending=true,deliveries=0
  const host={requestProfile:async (route,method,args)=>{
    const {action,side,direction}=args
    assert.equal(method,'plugin.hermes-linked-work.files')
    assert.equal(route,side==='worker'?target.route:parent.route)
    assert.equal(args.profile,route.targetProfile)
    if(side==='origin')assert.equal(args.session_id,'local-a')
    if(side==='worker'){assert.deepEqual(args.stamp,stamp);assert.equal(args.session_id,direction==='send'?undefined:'local-b')}
    trace.push([side,action])
    const ref=direction==='send'?snapshot:result
    if(action==='describe'){
      if(pending){pending=false;return {pending:true}}
      return {ref,length:133,...(direction==='return'?{skipped:3}:{})}
    }
    if(action==='receive')return {pages:[0]}
    if(action==='page')return {blob:{encoding:'raw',data:'AA=='}}
    if(action==='page_put')return {ok:true}
    if(action==='commit_manifest')return {ok:true,bytes:1000,blocks:4}
    if(action==='missing')return {batches:Array.from(missing,h=>[h]),next:null,bytes:missing.size*250}
    if(action==='read'){sent.push(args.hashes);return {blob:{encoding:'raw',data:'AA=='}}}
    if(action==='put'){
      deliveries++
      missing.delete(args.hashes[0]);if(drop && deliveries===1)throw Error('offline')
      return {bytes:250}
    }
    if(action==='materialize'){
      assert.equal(missing.size,0)
      return {ref,cwd:'/isolated/work',commit:'e'.repeat(40)}
    }
    throw Error('unexpected action')
  }}
  const ctx={host,settings:{allows:()=>true},active:()=>!stopped}
  const scope={parent,target,ctx,bound:{stored:'local-b'},job:{key:'k',turn:1,workspace:{strategy:'snapshot',snapshot}},
    guard:async()=>{if(stopped)throw Error('stopped')},report:async e=>progress.push(e)}
  return {scope,sent,trace,progress,missing,interrupt:()=>{drop=true},stop:()=>{stopped=true}}
}

test('resumable transfer checks what is present; never reruns an acknowledged chunk after an uncertain write',async()=>{
  const f=files();f.interrupt()
  await assert.rejects(bridgeFiles(f.scope,'send',stamp),/offline/)
  const accepted=f.sent[0][0]
  const record=await bridgeFiles(f.scope,'send',stamp)
  assert.equal(record.cwd,'/isolated/work')
  assert.equal(f.sent.filter(a=>a[0]===accepted).length,1)
  assert.equal(f.missing.size,0);assert.ok(f.progress.length>0)
})

test('reverse transfer is scoped to the exact worker and never writes an original file',async()=>{
  const f=files();const summary=await bridgeFiles(f.scope,'return',stamp)
  assert.equal(summary.ref,result)
  assert.ok(f.trace.some(([side,action])=>side==='origin' && action==='materialize'))
  assert.ok(f.trace.every(([,action])=>action!=='apply'))
  f.stop();await assert.rejects(bridgeFiles(f.scope,'send',stamp))
})

test('an explicit review copy is prepared as a single long-running operation',async()=>{
  const operations=[]
  const host={requestProfile:async(route,method,p)=>{
    operations.push(p.operation);return operations.length===1?{pending:true}:{commit:'commit-id'}
  }}
  const result=await runFileRPC(host,parent,{action:'review_copy'})
  assert.equal(result.commit,'commit-id');assert(operations[0]);assert.equal(operations[0],operations[1])
})

test('unsafe response is rejected; no raw gateway message is treated as success',async()=>{
  const bad={requestProfile:async()=>({error:'protected'})}
  await assert.rejects(runFileRPC(bad,parent,{action:'scan'}),/protected/)
})


test('review diffs keep whitespace, classify only inside hunks and avoid thousands of empty spans',async()=>{
  const {diffLines}=await import('../src/transfer.mjs')
  assert.equal(typeof diffLines,'function')
  const lines=diffLines('--- before/main\n+++ after/main\n@@ -1,2 +1,2 @@\n  shared\n--- changed\n+++ revised\n')
  assert.deepEqual(lines.map(l=>l.kind),['header','header','hunk','same','remove','add'])
  assert.equal(lines[3].text,'  shared')
  assert.equal(lines[5].text,'+++ revised')
  assert.ok(diffLines('@@ -0,0 +1 @@\n'+'+\n'.repeat(5000)).length<1000)
})


test('already matching edits require confirmation before they become the next comparison point',async()=>{
  const {reviewState}=await import('../src/transfer.mjs')
  assert.equal(typeof reviewState,'function')
  const review={files:[{status:'applied'}],conflicts:0,count:1,integrated:false}
  assert.deepEqual(reviewState(review),{accepted:false,confirm:true,pending:0,title:'Files already match'})
  assert.equal(reviewState({...review,files:[{status:'clean'}]}).pending,1)
  assert.equal(reviewState({...review,files:[{status:'conflict'}],conflicts:1}).confirm,false)
  assert.equal(reviewState({...review,files:[],count:0}).title,'No file changes')
  const done=reviewState({...review,files:[],count:0,integrated:true})
  assert.equal(done.title,'Applied to this project');assert(done.accepted)
  assert.equal(reviewState(undefined).title,'Returned changes')
})


test('missing asset names are only offered for exclusion if they belong to the reviewed list',async()=>{
  const {missingAssets}=await import('../src/transfer.mjs')
  const host={requestProfile:async()=>({error:'Missing LFS files',file_problem:'assets',missing_count:3,
    missing:['file.wav','/private','../escape','file.wav']})}
  const error=await runFileRPC(host,parent,{action:'freeze'}).catch(e=>e)
  assert.equal(error.fileProblem,'assets')
  assert.equal(typeof missingAssets,'function')
  assert.deepEqual(missingAssets([{path:'file.wav'},{path:'other'}],error),['file.wav'])
  assert.equal(error.missingCount,3)
  assert.deepEqual(missingAssets([{path:'other'}],error),[])
})


test('excluding submodules is an explicit choice scoped to the current inventory',async()=>{
  const {freezeRequest}=await import('../src/transfer.mjs')
  const review={review:'first',submodule_count:2,files:[{path:'release'}]}
  assert.equal(typeof freezeRequest,'function')
  assert.equal(freezeRequest(review,[],null),null)
  assert.equal(freezeRequest(review,[],'other'),null)
  assert.deepEqual(freezeRequest(review,[],'first'),{action:'freeze',review:'first',exclude:[],omit_submodules:true})
  assert.deepEqual(freezeRequest({...review,submodule_count:0},['a'],null),{action:'freeze',review:'first',exclude:['a']})
})

test('only the returned snapshot carries the count of filtered worker entries',async()=>{
  assert.equal((await bridgeFiles(files().scope,'return',stamp)).skipped,3)
  assert.equal((await bridgeFiles(files().scope,'send',stamp)).skipped,undefined)
})
