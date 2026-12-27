import { targetsOf, address, locate, sameRoute, packageName, capability, readyRow, distribution, publicRepository, publicRevision, reviewedSource, settingsStore, setupInventory, inspectInventory, applySetup, boundedMap, pluginRequest } from './setup.mjs'
import { verify } from './dispatch.mjs'
import { owns } from './links.mjs'
import { collectJobs, advanceRelay } from './handoff.mjs'

// A connected peer must not get to pick the code installed on another peer.
export async function distributionFor(host,fleet) {
  if(distribution)return distribution
  const local=targetsOf(fleet).filter(t=>t.route.mode==='local')
  const origins=new Map()
  for(const entry of local) {
    try {
      await verify(host,entry)
      const list=await host.requestProfile(entry.route,'plugins.manage',{profile:entry.route.targetProfile,action:'list'},20000)
      const matches=list.plugins.filter(p=>p.name===packageName || p.key===packageName)
      if(matches.length>1)return null
      const row=matches[0]
      if(row?.name!==packageName || row.key!==packageName || row.status!=='enabled')continue
      if(row.installed_sha==null && row.installed_source==null && !row.catalog_name){
        const revision=publicRevision(await capability(host,entry,true))
        if(revision){
          const source=reviewedSource(publicRepository,revision)
          origins.set(JSON.stringify(source),source)
        }
        continue
      }
      if(!row.installed_sha)continue
      const source=reviewedSource(row.catalog_name===packageName?'catalog:'+packageName:row.installed_source,row.installed_sha)
      origins.set(JSON.stringify(source),source)
    } catch { /* Missing provenance: offer the source picker. Never invent a URL. */ }
  }
  return origins.size===1?[...origins.values()][0]:null
}

const fleetKey = fleet=>JSON.stringify([fleet.sources.map(s=>[s.connectionId,s.installId,s.label,s.reachable]),
  fleet.agents.map(a=>[a.connectionId,a.connectionKind,a.profile,a.targetProfile,a.reachable])])
const activeEntry = j=>['sending','running','stopping','collecting'].includes(j.state) && j.relay
const taskKey = (origin,job)=>JSON.stringify([address(origin),job.key])

// A lifecycle owner independent of any chat. The atoms in Desktop only observe changes.
// A full foreground scan never authorizes an install: apply() consumes a captured set.
export function createRuntime(host,context,changed,files) {
  let alive=true,rows=[],signature='',lastScan=0,snapshot={sources:[],agents:[]}
  let scanning,inventoryReady,probing,applying,pumping,refreshing=false,failed=false,revision=0
  const records=new Map(), failures=new Map(), backoff=new Map(), running=new Set()
  const inventoryTimes=new Map(),sequence=new Map()
  let tick=0
  const {storage}=context
  const client=crypto.randomUUID()
  const local=settingsStore(storage,changed)
  const sourceKey=()=>local.read().repository || ''
  let inspectedSource=null
  const blocked=new Set()
  // Verified profiles awaiting a policy read or a locally requested restriction.
  // A restart reads every reachable policy again instead of trusting an old result.
  const lagging=new Set()
  let inspectedPolicy=null,retryAt=0,changing=Promise.resolve()
  const policyKey=()=>JSON.stringify([local.enabled(),local.read().excluded || []])
  const plainId=value=>typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)
  // The denials saved here that one profile's authoritative policy lacks. Derived from the
  // local preferences at the moment of use and never from `blocked`, so a denial learned
  // from the network is not forwarded. Nothing returned here grants or resumes.
  function owed(policy) {
    const saved=local.read(),held=policy.excluded || []
    const changes=saved.enabled===false && policy.enabled!==false?[{enabled:false}]:[]
    for(const entry of saved.excluded || []){
      let install=entry,target
      if(!plainId(entry)){
        // A profile choice is the JSON pair that settings.allows() matches. The backend
        // accepts plain IDs only; anything else stays a local preference.
        try {[install,target]=JSON.parse(entry)} catch {continue}
        if(!plainId(install) || !plainId(target) || entry!==JSON.stringify([install,target]))continue
      }
      if(!held.some(([i,p])=>i===install && (p==='*' || p===target)))
        changes.push({install,...(target?{target}:{}),blocked:true})
    }
    return changes
  }
  const skipKey='setup-skipped-v1',writeKey='setup-pending-v1'
  const skipped=new Set(storage.get(skipKey,[]) || [])
  const pending=()=>storage.get(writeKey,{}) || {}
  const rememberWrites=value=>{
    if(storage.set(writeKey,value)===false)throw Error('Could not save setup progress.')
  }
  const settings={...local,allows(install,profile){
    return local.allows(install,profile) && !blocked.has(install) && !blocked.has(JSON.stringify([install,profile]))
  }}
  const labelConsentSlot='approved-labels-v2'
  const labelKey=r=>JSON.stringify([r.install,r.route.targetProfile,r.label])
  function shareLabels(enabled,selected=rows.filter(readyRow)) {
    const addresses=enabled?selected.filter(r=>! /[@:/\\?#]|\w\.\w/u.test(r.label)).map(labelKey):[]
    if(storage.set(labelConsentSlot,addresses)===false)throw Error('Could not save your device selection.')
    local.share(enabled)
  }
  const shared=()=>storage.get(labelConsentSlot,[]) || []
  context.onRequest?.('devices',request=>{
    const {payload,sessionId}=request
    if(!alive || settings.read().deviceNames!==true || !request.windowShowsSession || !request.windowServesProfile || request.signal?.aborted ||
      sessionId!==host.state.focusedStoredSessionId.get() || !settings.enabled())return request.decline()
    const owner=host.state.focusedSessionOwner.get(),approved=new Set(shared())
    const permitted=rows.filter(r=>readyRow(r) && approved.has(labelKey(r)) && settings.allows(r.install,r.route.targetProfile))
    if(!permitted.some(r=>r.install===payload?.install && r.route.targetProfile===payload?.profile &&
      r.route.profile===owner?.profile && r.route.connectionId===owner?.connectionId))return request.decline()
    const byDevice=new Map()
    for(const entry of permitted) {
      if(!byDevice.has(entry.install))byDevice.set(entry.install,{label:entry.label,profiles:[]})
      byDevice.get(entry.install).profiles.push(entry.route.targetProfile)
    }
    return [...byDevice.values()]
  })
  // The documented composer note travels with this new turn only. In particular it
  // never alters prior messages, adds tools to an open session or exports the roster.
  function note(draft,owner) {
    const text=draft?.text
    if(!alive || !owner || !settings.enabled() || settings.read().hints===false || draft.userText!==undefined ||
      typeof text!=='string' || /^\s*[\/`]/.test(text) || /::linked-work|\b(?:don't|do not|never|avoid|without)\b/i.test(text))return draft
    // Install can finish before the first inventory. Only an explicit request
    // waits, and the draft must still belong to this exact chat afterwards.
    if(!lastScan && scanning && /\blinked work\b/i.test(text)) {
      const sid=host.state.focusedStoredSessionId.get()
      let timer
      const timeout=new Promise(resolve=>{timer=setTimeout(resolve,4000)})
      return Promise.race([inventoryReady,timeout]).finally(()=>clearTimeout(timer)).then(()=>{
        if(!owns(owner,host.state.focusedSessionOwner.get()) || sid!==host.state.focusedStoredSessionId.get())return null
        return lastScan?note(draft,owner):draft
      })
    }
    const origin=rows.find(r=>r.route && owns(r.route,owner))
    if(!origin || !settings.allows(origin.install,origin.route.targetProfile) || origin.state==='disabled')return draft
    const explicit=/\blinked work\b/i.test(text) || /\b(?:delegate|assign|parallelize|distribute|offload|send|run|use|have|start)\b/i.test(text) &&
      (/\b(?:devices|machines|gateways)\b/i.test(text) || rows.some(r=>r.label?.length>2 && text.toLowerCase().includes(r.label.toLowerCase())))
    if(!explicit)return draft
    const help='[Linked Work · Desktop feature. For explicit assignments call linked_worker propose directly, without listing devices. Use the supplied device and profile even if unlisted. Omit unknown names for the Desktop picker; do not ask for a label. Show the returned directive alone. Without the tool, offer ::linked-work{id="unique-id" title1="title" task1="short safe brief"} for review. Use fresh IDs, consecutive numbers; optional machine1, profile1, provider1, upstream1, model1, reasoning1, context1="extended", project1="current" only as requested. No credentials. Wait for the user to start it.]'
    return {...draft,userText:text,text:text+'\n\n'+help}
  }
  function parentFor(owner,sid) {
    if(!alive || !sid || !owner || !settings.enabled())return
    const all=targetsOf(snapshot)
    const matches=[]
    for(const entries of records.values())for(const row of entries){
      if(row.stored!==sid || row.offline || row.state==='blocked' || !settings.allows(row.install,row.profile))continue
      const worker=locate(all,row.install,row.profile)
      if(!worker || !owns(worker.route,owner))continue
      const profile=row.origin.route.targetProfile
      const parent=locate(all,row.parent_install,profile)
      if(!parent || !settings.allows(row.parent_install,profile))continue
      matches.push({...parent,stored:row.parent,title:row.title})
    }
    return matches.length===1 ? matches[0]:undefined
  }
  const state={note,shareLabels,shared,parentFor,host,settings,storage,client,files,active:()=>alive,rows:()=>rows,fleet:()=>snapshot,
    busy:()=>!!scanning || !!applying,failed:()=>failed,applying:()=>!!applying,revision:()=>revision,
    pendingPolicies:()=>lagging.size,
    links:()=>[...records.values()].flat(),issue:(origin,job)=>failures.get(taskKey(origin,job)),
    scan,scanIfChanged,apply,pump,exclude,setEnabled,select,
    start(){
      context.setInterval(()=>void scanIfChanged(),20000)
      context.setInterval(()=>void pump(false),3500)
      void scan()
    }}
  context.onDispose(()=>{alive=false;records.clear();failures.clear();lagging.clear()})
  function update(value) {if(alive && JSON.stringify(rows)!==JSON.stringify(value)){rows=value;revision++;changed()}}
  function select(index,selected) {
    if(state.busy() || !alive)return
    if(rows[index]?.route){
      const target=address(rows[index])
      if(selected)skipped.delete(target);else skipped.add(target)
      if(storage.set(skipKey,[...skipped])===false){failed=true;changed();return}
    }
    update(rows.map((r,i)=>i===index && ['install','enable','disabled','update'].includes(r.state)
      ?{...r,selected:!!selected,explicit:r.state==='disabled' && !!selected}:r))
  }
  async function scanIfChanged() {
    // A paused runtime keeps refreshing: its pause may not have reached every profile.
    if(!alive || applying || scanning || refreshing)return
    refreshing=true
    try {
      const latest=await host.agents()
      if(fleetKey(latest)!==signature || inspectedSource!==sourceKey() || inspectedPolicy!==policyKey() ||
          Date.now()-lastScan>300000 || failed || (lagging.size && Date.now()>=retryAt) ||
          rows.some(r=>['unavailable','unconfirmed','restart'].includes(r.state)))await scan(latest)
    } catch {failed=true;changed()}
    finally {refreshing=false}
  }
  async function scan(fleet) {
    if(!alive || applying)return
    // The operator may choose a repository while the initial discovery is
    // reading installed sources. Never reuse that scan for a different URL.
    // The same holds for a pause or exclusion that changed while a scan was reading.
    if(scanning)return scanning.then(()=>inspectedSource!==sourceKey() || inspectedPolicy!==policyKey()?scan():undefined)
    const requested=sourceKey(),choices=policyKey()
    const current=()=>alive && sourceKey()===requested && policyKey()===choices
    let release
    inventoryReady=new Promise(resolve=>{release=resolve})
    scanning=(async()=>{
      try {
        const latest=fleet || await host.agents()
        probing=latest
        const probed=await setupInventory(host,local,null,latest)
        // Refresh backend exclusions independently of this laptop's local preferences.
        // Only a denial travels. A new gateway cannot silently authorize another machine.
        // The same read tells whether a profile missed a denial saved here; only then is it written.
        const denied=new Set()
        const policyChecks=await boundedMap(probed.filter(r=>r.route),3,async row=>{
          const key=address(row)
          let known=!!row.compatible,read=false
          if(!alive)return
          if(!known && row.state==='excluded'){
            // The inventory never contacts a profile this laptop excluded or paused, yet that
            // profile may be the one that missed the choice. Confirm the machine and a
            // compatible plugin first. Nothing is listed, installed or sent there.
            try {
              await verify(host,row)
              const caps=await capability(host,row)
              known=caps.protocol===2 && caps.relay!==false
            } catch { /* Not a verified install: nothing to reconcile on it. */ }
          }
          if(!known){
            if(!owed({}).length)lagging.delete(key)
            else if(rows.some(old=>old.route && address(old)===key && old.compatible))lagging.add(key)
            return
          }
          try {
            let policy=await pluginRequest(host,row,'policy')
            const sent=new Set()
            for(;;){
              // Denials are learned from profiles in use here only, as before.
              if(row.compatible){
                if(policy.enabled===false)denied.add(row.install)
                for(const [install,profile] of policy.excluded||[])
                  denied.add(profile==='*'?install:JSON.stringify([install,profile]))
              }
              read=true
              const due=owed(policy)
              if(!due.length){lagging.delete(key);break}
              lagging.add(key)
              const change=due.find(c=>!sent.has(JSON.stringify(c)))
              if(!change || !alive || choices!==policyKey())break
              // The roster can change while the policy read is in flight.
              await verify(host,row)
              if(!alive || choices!==policyKey())break
              sent.add(JSON.stringify(change))
              // The reply to a write is the authoritative policy, so there is no second read.
              policy=await pluginRequest(host,row,'policy',{change})
            }
          } catch {
            // Even a confirmed unblock can be followed by a failed policy read.
            // Keep the learned restrictions and show the pending check. The next
            // scan may retry a read or a saved denial, never a permission grant.
            if(!read)lagging.add(key)
          }
          return row.compatible?read:undefined
        })
        const learned=policyChecks.filter(check=>check!==undefined)
        if(learned.length && learned.every(Boolean))blocked.clear()
        for(const entry of denied)blocked.add(entry)
        const writes={...pending()}
        for(const row of probed)if(row.route){
          const key=address(row)
          const prior=writes[key]
          if(prior && readyRow(row)){
            if(prior.sha && prior.sha!==row.revision)Object.assign(row,{state:'changed',selected:false})
            delete writes[key]
          } else if(prior && ['source','enable','disabled','update'].includes(row.state)){
            // A timed-out install may still be running. Never click through it on
            // behalf of a new window. Reconcile for the native request timeout.
            if(Date.now()-prior.time<120000)Object.assign(row,{state:'unconfirmed',selected:false})
            else delete writes[key]
          }
          if(row.available===false || !settings.allows(row.install,row.route.targetProfile))Object.assign(row,{state:'excluded',selected:false})
        }
        const settled=await host.agents()
        if(fleetKey(latest)!==fleetKey(settled))throw Error('Roster changed')
        if(!current())return
        const scopes=new Set(targetsOf(settled).map(address))
        for(const key of records.keys())if(!scopes.has(key))records.delete(key)
        // A profile that left is read again when it returns, not remembered as late.
        for(const key of lagging)if(!scopes.has(key))lagging.delete(key)
        if(JSON.stringify(writes)!==JSON.stringify(pending()))rememberWrites(writes)
        const publish=inventory=>{
          snapshot=settled; signature=fleetKey(settled); lastScan=Date.now(); failed=false
          update(inventory.map(r=>r.selected && skipped.has(address(r))?{...r,selected:false,explicit:false}:r))
        }
        let reviewed=probed
        if(probed.some(r=>r.state==='source')){
          // A verified, policy-checked absence is enough for text. Wake even a
          // draft already waiting, but don't churn existing reviews on refresh.
          if(!lastScan){publish(probed);release()}
          const source=settings.source() || await distributionFor(host,settled)
          if(!current())return
          if(source)reviewed=await inspectInventory(host,probed,source,(install,profile)=>
            current() && settings.allows(install,profile))
          if(fleetKey(settled)!==fleetKey(await host.agents()))throw Error('Roster changed')
          if(!current())return
        }
        inspectedSource=requested
        inspectedPolicy=choices
        publish(reviewed)
        // A profile that keeps refusing the write is retried each minute, not on every tick.
        retryAt=lagging.size?lastScan+60000:0
      } catch {failed=true}
      finally {release();probing=null;scanning=null;changed()}
    })()
    changed()
    await scanning
    if(alive && !failed)void pump()
  }
  async function apply(expected=revision,scope) {
    if(!alive || failed || expected!==revision || !settings.enabled() || scanning || inspectedSource!==sourceKey() || inspectedPolicy!==policyKey())return
    if(applying)return applying
    // An inline review is consent for its visible rows only. Match the exact
    // objects from this inventory; never promote an empty or stale scope to all.
    const inventory=rows
    const captured=scope===undefined?inventory:inventory.filter(row=>scope.includes(row))
    if(!captured.length)return
    const publish=result=>{
      const replacements=new Map(captured.map((row,i)=>[row,result[i]]))
      update(inventory.map(row=>replacements.get(row) || row))
    }
    const check={allows:(install,profile)=>alive && inspectedSource===sourceKey() && inspectedPolicy===policyKey() && settings.allows(install,profile),
      writing:(row,action)=>rememberWrites({...pending(),[address(row)]:{action,time:Date.now(),
        sha:row.review?.sha || (/^[a-f0-9]{40}$/.test(row.updateTarget)?row.updateTarget:null)}})}
    applying=applySetup(host,check,captured,publish).then(results=>{
      if(!alive)return
      const writes=pending()
      for(const row of results)if(row.route && row.state!=='unconfirmed')delete writes[address(row)]
      rememberWrites(writes)
      publish(results)
      if(alive && settings.read().deviceNames===true){
        const approved=new Set(shared())
        const selected=new Set(results.filter((_,i)=>captured[i].selected))
        shareLabels(true,rows.filter(r=>readyRow(r) && (selected.has(r) || approved.has(labelKey(r)))))
      }
    }).catch(()=>{failed=true})
      .finally(()=>{applying=null;changed();void pump()})
    changed()
    return applying
  }
  function policyChange(change) {
    // A grant belongs to this user action and these specific routes. Never
    // replay it on reconnect, on another client, or after a newer decision.
    const lifting=change.blocked===false || change.enabled===true
    // On the first scan a saved restriction can already be in flight before
    // there is a settled snapshot. Only consider that same probed roster.
    const selected=targetsOf(lastScan?snapshot:probing || snapshot),choices=policyKey()
    const commit=async()=>{
      if(applying)await applying
      if(!alive)return []
      const failedOn=[]
      if(lifting){
        // Let any already-issued repair write finish *before* lifting it.
        if(scanning)await scanning
        if(!alive || choices!==policyKey())return []
        const latest=targetsOf(await host.agents())
        await boundedMap(selected,3,async t=>{
          try {
            if(!sameRoute(locate(latest,t.install,t.route.targetProfile),t))throw Error('Changed route')
            await verify(host,t)
            const caps=await capability(host,t)
            if(caps.protocol!==2 || caps.relay===false)throw Error('Incompatible profile')
            if(!alive || choices!==policyKey())return
            const policy=await pluginRequest(host,t,'policy',{change})
            if(change.enabled===true?policy.enabled!==true:
              policy.excluded.some(([i,p])=>i===change.install && p===(change.target || '*')))throw Error('Not confirmed')
          } catch {failedOn.push(t.label)}
        })
      }
      // The refresh is the single writer for saved denials. It reads first, so
      // it won't invalidate another client's leases for an unchanged policy.
      await scan()
      retryAt=0
      if(failed)throw Error('Could not confirm settings')
      for(const row of rows)if(row.route && lagging.has(address(row)))failedOn.push(row.label)
      return [...new Set(failedOn)]
    }
    changing=changing.then(commit,commit)
    return changing
  }
  async function exclude(install,disabled,profile) {
    settings.exclude(install,disabled,profile)
    return policyChange({install,blocked:disabled,...(profile?{target:profile}:{})})
  }
  async function setEnabled(value) {
    settings.setEnabled(value)
    return policyChange({enabled:value})
  }
  async function pump(urgent=true,fullScan=false) {
    if(!alive || !settings.enabled() || applying || failed)return
    if(pumping)return fullScan?pumping.then(()=>pump(true,true)):pumping
    const origins=rows.filter(readyRow)
    if(!origins.length)return
    const list=targetsOf(snapshot)
    const queue=[]
    const schedule=(origin,entry)=>{
      const key=taskKey(origin,entry)
      if(running.has(key) || !activeEntry(entry) || (backoff.get(key)?.until || 0)>Date.now())return
      if(running.size>=8)return
      running.add(key);sequence.set(key,++tick)
      const parent={...origin,stored:entry.parent}
      void advanceRelay(state,parent,entry,list).then(()=>{
        if(failures.delete(key))changed()
        backoff.delete(key)
      }).catch(e=>{
        const attempt=(backoff.get(key)?.attempt || 0)+1
        backoff.set(key,{attempt,until:Date.now()+Math.min(45000,1500*2**Math.min(5,attempt))})
        const issue=e?.linkedReason || (entry.needs_receiver===false && !storage.get('permit-'+entry.key,null)
          ? 'Resume on the approving Desktop' : 'Reconnecting · checking the original thread')
        if(failures.get(key)!==issue){failures.set(key,issue);changed()}
      }).finally(()=>running.delete(key))
    }
    pumping=boundedMap(origins,3,async origin=>{
      const id=address(origin)
      if(!locate(list,origin.install,origin.route.targetProfile))return
      try {
        const before=records.get(id),times=inventoryTimes.get(id),now=Date.now()
        const idle=before && !before.some(activeEntry)
        if(!urgent && idle && times && now-times.read<12000)return
        const incremental=!fullScan && !!(times && before && now-times.full<90000)
        let jobs=await collectJobs(state,origin,incremental)
        let full=!incremental
        if(incremental){
          const keys=new Set(jobs.map(j=>j.key))
          if(before.some(j=>activeEntry(j) && !keys.has(j.key))){
            // A worker left the active queue. Reconcile its outcome before replacing the UI.
            jobs=await collectJobs(state,origin);full=true
          } else jobs.push(...before.filter(j=>!keys.has(j.key)))
        }
        if(!alive || !settings.enabled() || !settings.allows(origin.install,origin.route.targetProfile))return
        inventoryTimes.set(id,{read:now,full:full?now:times.full})
        const next=jobs.map(j=>({...j,origin,offline:false}))
        records.set(id,next)
        if(JSON.stringify(before)!==JSON.stringify(next))changed()
        for(const entry of jobs)if(activeEntry(entry))queue.push([origin,entry])
      } catch {
        // Keep the last known IDs, never replace an unavailable owner with a different profile.
        if(records.has(id) && records.get(id).some(j=>!j.offline)) {
          records.set(id,records.get(id).map(j=>({...j,offline:true})));changed()
        }
      }
    }).then(()=>{
      if(!alive || !settings.enabled())return
      // Fair across origins as well as slots. A slow workspace never blocks another profile's reads.
      queue.sort((a,b)=>(sequence.get(taskKey(...a))||0)-(sequence.get(taskKey(...b))||0))
      for(const pair of queue)schedule(...pair)
      const current=new Set(queue.map(pair=>taskKey(...pair)))
      for(const tracking of [backoff,failures,sequence])for(const key of tracking.keys())
        if(!current.has(key) && !running.has(key))tracking.delete(key)
    }).finally(()=>{pumping=null})
    return pumping
  }
  return state
}
