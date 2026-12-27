import { pluginRequest, boundedMap } from './setup.mjs'
import { grantStamp } from './handoff.mjs'

const blockPattern=/^[0-9a-f]{64}$/
const fileBackground=new Set(['scan','freeze','commit_manifest','materialize','describe','changes','apply','review_copy'])
export const bytesLabel=n=>n>=1073741824?`${(n/1073741824).toFixed(2)} GiB`:n>=1048576?
  `${(n/1048576).toFixed(1)} MiB`:n>=1024?`${Math.ceil(n/1024)} KiB`:`${n} B`

function fileAssert(ok,msg='Could not verify the transferred data.') {
  if(!ok)throw Object.assign(Error(msg),{linkedReason:msg})
}

export function freezeRequest(review,omit,confirmed) {
  if(!review || (review.submodule_count && confirmed!==review.review))return null
  return {action:'freeze',review:review.review,exclude:[...omit],...(review.submodule_count?{omit_submodules:true}:{})}
}

export function missingAssets(files,error) {
  const missing=new Set(Array.isArray(error?.missing)?error.missing:[])
  return files.filter(f=>missing.has(f.path)).map(f=>f.path)
}

export async function runFileRPC(host,destination,params,validate=()=>{}) {
  const request={...params}
  if(fileBackground.has(params.action))request.operation=crypto.randomUUID()
  let delay=110
  for(;;){
    await validate()
    const result=await pluginRequest(host,destination,'files',request,30000)
    fileAssert(result && typeof result==='object')
    if(result.error) {
      const message=String(result.error).slice(0,120)
      const error=Object.assign(Error(message),{linkedReason:message,fileProblem:result.file_problem})
      if(request.action==='freeze' && result.file_problem==='assets' && Array.isArray(result.missing)){
        error.missing=result.missing.slice(0,32)
        error.missingCount=Number.isSafeInteger(result.missing_count)?result.missing_count:error.missing.length
      }
      throw error
    }
    if(!result.pending)return result
    fileAssert(request.operation)
    await new Promise(resolve=>setTimeout(resolve,delay))
    delay=Math.min(1800,Math.ceil(delay*1.5))
  }
}

// A reconnect always asks the receiver which blocks verified. A lost acknowledgment
// is not proof of failure. No file data is persisted in Desktop, logs, or prompts.
export async function bridgeFiles(scope,direction,stamp) {
  const {ctx,parent,target,job,bound,guard,report}=scope
  const outgoing=direction==='send'
  fileAssert(outgoing || direction==='return')
  let lastCheck=0,renewal,lastUpdate=0,transmitted=0
  const healthy=async()=>{
    fileAssert(ctx.active() && [parent,target].every(t=>ctx.settings.allows(t.install,t.route.targetProfile)), 'Transfer paused')
    if(Date.now()-lastCheck>=8000) {
      if(!renewal)renewal=guard().then(()=>{lastCheck=Date.now()}).finally(()=>{renewal=null})
      await renewal
    }
  }
  const callSide=(side,dest)=>(action,args={})=>runFileRPC(ctx.host,dest,
    {key:job.key,turn:job.turn,direction,side,action,...(side==='worker'?{stamp}:{}),...args},healthy)
  const origin=callSide('origin',parent)
  const worker=callSide('worker',outgoing?target:{...target,stored:bound.stored})
  const [send,receive]=outgoing?[origin,worker]:[worker,origin]
  const progress=async (label,force=false)=>{
    if(!force && Date.now()-lastUpdate<1800)return
    lastUpdate=Date.now()
    await report({progress:label})
  }
  await healthy()
  await progress(outgoing?'Checking project files':'Preparing the return commit',true)
  const {ref,length,skipped}=await send('describe')
  fileAssert(blockPattern.test(ref) && Number.isSafeInteger(length) && length>0 && length<=128*1024*1024)
  if(outgoing)fileAssert(ref===job.workspace.snapshot)
  const descriptor={ref,length}
  const request=await receive('receive',descriptor)
  fileAssert(Array.isArray(request.pages) && request.pages.length<=256)
  for(const index of request.pages){
    fileAssert(Number.isSafeInteger(index) && index>=0 && index<256)
    const {blob}=await send('page',{index})
    fileAssert((await receive('page_put',{...descriptor,index,blob})).ok)
  }
  const info=await receive('commit_manifest',descriptor)
  fileAssert(info.ok && Number.isSafeInteger(info.bytes) && info.bytes>=0)
  let offset=0
  do {
    const missing=await receive('missing',{...descriptor,offset})
    fileAssert(Array.isArray(missing.batches) && missing.batches.length<=256)
    if(missing.next!==null)fileAssert(Number.isSafeInteger(missing.next) && missing.next>offset && missing.next<=info.blocks)
    let failure
    await boundedMap(missing.batches,3,async hashes=>{
      if(failure)return
      try {
        fileAssert(Array.isArray(hashes) && hashes.length>0 && hashes.length<=256 && hashes.every(v=>blockPattern.test(v)))
        const {blob}=await send('read',{hashes})
        if(failure)return
        const result=await receive('put',{...descriptor,hashes,blob})
        fileAssert(Number.isSafeInteger(result.bytes) && result.bytes>0)
        transmitted+=result.bytes
        await progress(`${outgoing?'Sending':'Returning'} · ${bytesLabel(transmitted)} transferred · ${bytesLabel(info.bytes)} project`)
      } catch(e) {failure ||= e}
    })
    if(failure)throw failure
    offset=missing.next
  }while(offset!==null)
  await guard()
  await progress(`${outgoing?'Preparing worktree':'Verifying changes'} · ${bytesLabel(transmitted)} transferred`,true)
  const result=await receive('materialize',descriptor)
  fileAssert(result.ref===ref && (outgoing?!!result.cwd:/^[a-f0-9]{40}$/.test(result.commit)))
  return {...result,transmitted,...(!outgoing && Number.isSafeInteger(skipped) && skipped>0?{skipped}:{})}
}

async function boundFolder(scope,sid) {
  const {ctx,parent,target,job}=scope
  const stamp=await grantStamp(parent,job)
  const result=await runFileRPC(ctx.host,{...target,stored:sid},{action:'verify_folder',key:job.key,stamp},()=>{
    fileAssert(ctx.active() && [parent,target].every(t=>ctx.settings.allows(t.install,t.route.targetProfile)), 'Transfer paused')
  })
  fileAssert(typeof result.cwd==='string' && result.cwd.startsWith('/'),'Worker project changed')
  return result.cwd
}

export const transfers={
  async authorize(host,parent,row,target){
    const stamp=await grantStamp(parent,row)
    const response=await runFileRPC(host,target,{action:'authorize',stamp,workspace:row.workspace})
    fileAssert(response.ok)
  },
  async verifyFolder(scope,sid,cwd){
    fileAssert(await boundFolder(scope,sid)===cwd,'Worker project changed')
  },
  async prepare(scope){
    // A follow-up edits the existing worktree. Never rebuild it from the
    // original snapshot or rescan an entire game just to send a question.
    if(scope.bound.stored){
      await scope.guard()
      return {cwd:await boundFolder(scope,scope.bound.stored)}
    }
    return bridgeFiles(scope,'send',await grantStamp(scope.parent,scope.job))
  },
  async collect(scope){
    const result=await bridgeFiles(scope,'return',await grantStamp(scope.parent,scope.job))
    return {ref:result.ref,skipped:result.skipped}
  },
}


// Only explicit application advances the next comparison point. Bytes that
// match by coincidence are not proof that the operator accepted the result.
export function reviewState(review) {
  const pending=review?.files.filter(f=>f.status==='clean').length || 0
  const accepted=!!review && !review.conflicts && !pending &&
    (review.integrated===true || !review.count || review.integrated===undefined)
  const confirm=!!review && !review.conflicts && !pending && !accepted
  const title=confirm?'Files already match':!accepted?'Returned changes':
    review.integrated || review.count?'Applied to this project':'No file changes'
  return {accepted,confirm,pending,title}
}

export function diffLines(text){
  const lines=String(text || 'File mode changed').split('\n')
  if(lines.at(-1)==='')lines.pop()
  const result=[]
  let inside=false
  for(const line of lines){
    if(result.length>=600){result.push({kind:'header',text:'More lines in the review copy.'});break}
    let kind=inside?'same':'header'
    if(line.startsWith('@@ ')){inside=true;kind='hunk'}
    else if(inside && line.startsWith('-'))kind='remove'
    else if(inside && line.startsWith('+'))kind='add'
    result.push({kind,text:line})
  }
  return result
}
