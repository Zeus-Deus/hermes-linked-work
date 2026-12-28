import { targetsOf, address, locate, sameRoute, packageName, capability, readyRow, distribution, publicRepository, publicRevision, reviewedSource, settingsStore, checkPackage, setupInventory, inspectInventory, applySetup, boundedMap, pluginRequest } from './setup.mjs'
import { verify } from './dispatch.mjs'
import { owns, fingerprint } from './links.mjs'
import { collectJobs, advanceRelay } from './handoff.mjs'
import { launchIntent, launchWindow } from './launch.mjs'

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
// Discovery alone never authorizes an install. Saved opt-ins pin the reviewed release and device.
export function createRuntime(host,context,changed,files) {
  let alive=true,rows=[],signature='',lastScan=0,snapshot={sources:[],agents:[]}
  let scanning,inventoryReady,discovering,probing,applying,pumping,refreshing=false,failed=false,revision=0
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
  // Per-address overrides avoid clobbering another window's simultaneous skips.
  const skipSlot=key=>'skip-profile-v2-'+key
  const omitted=key=>storage.get(skipSlot(key),null) ?? (storage.get(skipKey,[]) || []).includes(key)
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
    launches.clear()
    const text=draft?.text
    if(!alive || !owner || !settings.enabled() || settings.read().hints===false || draft.userText!==undefined ||
      typeof text!=='string' || /^\s*[\/`]/.test(text) || /::linked-work/i.test(text))return draft
    // The composer supplies the attachments field even when empty. History
    // regeneration calls the same middleware with text alone: review only.
    const intent=Object.hasOwn(draft,'attachments') && !draft.attachments?.length && launchIntent(text)
    if(!intent && /\b(?:don't|do not|never|avoid|without)\b/i.test(text))return draft
    // Install can finish before the first inventory. Only an explicit request
    // waits, and the draft must still belong to this exact chat afterwards.
    if(!intent && !lastScan && scanning && /\blinked work\b/i.test(text)) {
      const sid=host.state.focusedStoredSessionId.get()
      let timer
      const timeout=new Promise(resolve=>{timer=setTimeout(resolve,4000)})
      return Promise.race([inventoryReady,timeout]).finally(()=>clearTimeout(timer)).then(()=>{
        if(!owns(owner,host.state.focusedSessionOwner.get()) || sid!==host.state.focusedStoredSessionId.get())return null
        return lastScan?note(draft,owner):draft
      })
    }
    const origin=rows.find(r=>r.route && owns(r.route,owner))
    if(!origin && !intent)return draft
    if(origin && (!settings.allows(origin.install,origin.route.targetProfile) || origin.state==='disabled'))return draft
    const explicit=/\blinked work\b/i.test(text) || /\b(?:delegate|assign|parallelize|distribute|offload|send|run|use|have|start)\b/i.test(text) &&
      (/\b(?:devices|machines|gateways)\b/i.test(text) || rows.some(r=>r.label?.length>2 && text.toLowerCase().includes(r.label.toLowerCase())))
    if(!explicit)return draft
    const help='[Linked Work · Desktop feature. For explicit assignments call linked_worker propose directly, without listing devices. Use the supplied device and profile even if unlisted. Omit unknown names for the Desktop picker; do not ask for a label. Show the returned directive alone. Without the tool, offer ::linked-work{id="unique-id" title1="title" task1="short safe brief"} for review. Use fresh IDs, consecutive numbers; optional machine1, profile1, provider1, upstream1, model1, reasoning1, context1="extended", project1="current" only as requested. No credentials. Desktop handles launch or review.]'
    const hint=ref=>({...draft,userText:text,text:text+'\n\n'+help+(ref?
      `\n[Include request_ref="${ref}" at the top level of this one linked_worker propose call alongside tasks. Use one batch. Never copy it into briefs or replies. Do not claim a launch or ask for confirmation.]`:'')})
    if(!intent || !host.state?.focusedStoredSessionId)return hint()
    const sid=host.state.focusedStoredSessionId.get()
    return launches.prepare(owner,intent,discovering || snapshot).then(ref=>owns(owner,host.state.focusedSessionOwner.get()) &&
      sid===host.state.focusedStoredSessionId.get()?hint(ref):null)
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
  const launches=launchWindow(state)
  state.claimLaunch=launches.claim
  // A single, explicit decision supersedes old per-device grants, even for
  // offline devices. Turning it off must not resurrect those older grants.
  const scopeKey='everywhere-v1'
  const scopeDecision=()=>storage.get(scopeKey,null)
  const everywhere=()=>{
    const grant=scopeDecision()
    return grant?.id && grant.digest && grant.sha ? grant : undefined
  }
  state.everywhere=everywhere
  const saveScope=value=>{
    if(storage.set(scopeKey,value)===false)throw Error('Could not save automatic setup.')
    launches.clear();starting.clear();changed()
  }
  // A click is the decision. Keep the pending state outside Settings so
  // navigating away doesn't cancel it. Only a verified pin can authorize writes.
  let preparing,setupProblem=''
  state.preparingEverywhere=()=>!!preparing && preparing===scopeDecision()?.id
  state.setupProblem=()=>setupProblem
  state.disableEverywhere=()=>{
    preparing=undefined;setupProblem=''
    saveScope({id:crypto.randomUUID()})
  }
  state.startEverywhere=async()=>{
    if(!alive || !settings.enabled() || everywhere() || state.preparingEverywhere())return
    const id=crypto.randomUUID(),source=sourceKey(),policy=policyKey()
    const current=()=>alive && preparing===id && scopeDecision()?.id===id
    preparing=id;setupProblem=''
    try {
      saveScope({id})
      // Share discovery already in flight rather than requiring a second click.
      if(scanning || applying)await (scanning || applying)
      if(!current())return
      if(source!==sourceKey() || policy!==policyKey())throw Error('Settings changed')
      if(!settled())await scan()
      if(!current())return
      if(source!==sourceKey() || policy!==policyKey())throw Error('Settings changed')
      const verified=await state.reviewEverywhere()
      if(current())await state.enableEverywhere(verified)
    } catch {
      if(alive && preparing===id && (scopeDecision()?.id===id || !scopeDecision()))
        setupProblem='Automatic setup is off. Check your connections, permissions and plugin source, then try again.'
    } finally {
      if(preparing===id){preparing=undefined;if(alive)changed()}
    }
  }
  const settled=()=>alive && !failed && !lagging.size && settings.enabled() && !state.busy() &&
    inspectedSource===sourceKey() && inspectedPolicy===policyKey()
  let offer,reviewId=0
  state.reviewEverywhere=async()=>{
    const request=++reviewId
    offer=null
    if(!settled())throw Error('Check the connected profiles first.')
    const generation=scopeDecision()?.id,sourceChoice=sourceKey(),policy=policyKey()
    const source=settings.source() || await distributionFor(host,snapshot)
    // Inspect from a local profile, including when every worker is ready.
    // A remote worker cannot choose the revision or capability disclosure.
    const local=targetsOf(snapshot).find(t=>t.route.mode==='local' && settings.allows(t.install,t.route.targetProfile))
    if(!source || !local)throw Error('Connect a local profile and check the package source in Advanced.')
    await verify(host,local)
    if(!settled() || sourceChoice!==sourceKey() || policy!==policyKey())throw Error('Settings changed. Review again.')
    const review=await checkPackage(host,local,source)
    if(!review || review.notice)throw Error('Cannot verify this release. Check the source in Advanced.')
    const digest=await fingerprint(review)
    if(request!==reviewId)throw Error('Review superseded.')
    const preview={review}
    offer={preview,generation,sourceChoice,policy,digest,sha:review.sha}
    return preview
  }
  state.enableEverywhere=async preview=>{
    const current=offer
    if(!current || current.preview!==preview || !settled() || current.generation!==scopeDecision()?.id ||
      current.sourceChoice!==sourceKey() || current.policy!==policyKey())throw Error('Settings changed. Review again.')
    offer=null
    saveScope({id:crypto.randomUUID(),sha:current.sha,digest:current.digest})
    await scan()
  }
  // Mark an address before a write, not when it first appears. Offline or
  // starting profiles can join later; failures and removals need manual review.
  const handledKey=key=>'everywhere-handled-v1-'+key
  const handled=(key,grant)=>{
    const prior=storage.get(handledKey(key),null)
    return prior==='manual' || prior===grant.id
  }
  function markHandled(key,grant){
    if(storage.set(handledKey(key),grant.id)===false)throw Error('Could not record automatic setup.')
  }
  const markManual=key=>{
    if(storage.set(handledKey(key),'manual')===false)throw Error('Could not record setup progress.')
  }
  async function setupEverywhere(grant){
    if(!settled())return
    const expected=revision,inventory=rows,eligible=[]
    for(const row of inventory){
      if(!row.route || !row.selected || row.state!=='install' || !row.review || row.review.notice)continue
      const key=address(row)
      if(handled(key,grant) || omitted(key) || pending()[key])continue
      if(row.review.sha===grant.sha && await fingerprint(row.review)===grant.digest)eligible.push(row)
      if(!settled() || inventory!==rows || grant.id!==everywhere()?.id)return
    }
    if(eligible.length)await apply(expected,eligible,[],grant)
  }
  const futureKey=install=>'future-profiles-v1-'+install
  const decision=install=>storage.get(futureKey(install),null)
  const autoProfiles=install=>{
    if(scopeDecision())return
    const grant=decision(install)
    return grant?.id && !grant.revoked?grant:undefined
  }
  const saveFuture=(install,value)=>{
    if(storage.set(futureKey(install),value)===false)throw Error('Could not save automatic setup.')
    changed()
  }
  state.autoProfiles=autoProfiles
  // Keep a unique generation even when off: another window can still be
  // finishing an opt-in that started before this decision.
  state.revokeAutoProfiles=install=>saveFuture(install,{id:crypto.randomUUID(),revoked:true})
  const releaseKey=row=>fingerprint([row.install,row.route.connectionId,row.route.mode,row.label,row.review])
  const knownProfiles=(install,fleet=snapshot)=>fleet.agents.filter(agent=>fleet.sources.some(source=>
    source.connectionId===agent.connectionId && source.installId===install)).map(agent=>agent.targetProfile || agent.profile)
  // Record observations synchronously, independently of policy and write eligibility.
  // A new gateway route can be visible before its first successful list. Keep a
  // brief, window-local grace period for that read only, never for a write.
  const starting=new Map()
  function rememberProfiles(install,fleet=snapshot,fresh){
    const grant=install && autoProfiles(install)
    if(!Array.isArray(grant?.known))return
    const known=new Set(grant.known),before=known.size
    for(const profile of knownProfiles(install,fleet)){
      if(!profile || known.has(profile))continue
      known.add(profile)
      fresh?.set(JSON.stringify([install,profile]),grant)
    }
    if(known.size!==before)saveFuture(install,{...grant,known:[...known]})
  }
  async function setupNewProfiles(fresh){
    const grant=everywhere()
    if(grant)return setupEverywhere(grant)
    const waiting=new Map(starting)
    starting.clear()
    if(!alive || failed || !settings.enabled() || lagging.size || applying || scanning)return
    const inventory=rows,expected=revision,grants=new Map(),writes=pending()
    for(const row of inventory){
      if(!row.route)continue
      const key=address(row),prior=waiting.get(key)
      const grant=fresh.get(key) || (prior && prior.until>Date.now() && sameRoute(prior.row,row) &&
        prior.source===sourceKey() && prior.policy===policyKey() && prior.grant)
      if(!grant || writes[key] || grant.id!==autoProfiles(row.install)?.id || omitted(key))continue
      if(row.state==='unavailable'){
        starting.set(key,prior || {row,grant,source:sourceKey(),policy:policyKey(),until:Date.now()+90000})
        continue
      }
      if(row.state!=='install' || !row.selected || !row.review)continue
      if(row.review.sha===grant.sha && await releaseKey(row)===grant.digest)grants.set(key,grant.id)
      if(!alive || rows!==inventory || revision!==expected || scanning || applying)return
    }
    if(grants.size)await apply(expected,inventory.filter(r=>r.route && grants.has(address(r))),[],grants)
  }
  context.onDispose(()=>{alive=false;launches.dispose();records.clear();failures.clear();lagging.clear()})
  function update(value) {if(alive && JSON.stringify(rows)!==JSON.stringify(value)){rows=value;revision++;changed()}}
  function select(index,selected) {
    if(state.busy() || !alive)return
    if(rows[index]?.route){
      const target=address(rows[index])
      if(storage.set(skipSlot(target),!selected)===false){failed=true;changed();return}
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
    const requested=sourceKey(),choices=policyKey(),fresh=new Map()
    const current=()=>alive && sourceKey()===requested && policyKey()===choices
    let release
    inventoryReady=new Promise(resolve=>{release=resolve})
    scanning=(async()=>{
      try {
        discovering=fleet || host.agents()
        const latest=await discovering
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
        const settled=await host.agents()
        if(fleetKey(latest)!==fleetKey(settled))throw Error('Roster changed')
        if(!current())return
        const previous=pending(),writes={...previous}
        for(const row of probed)if(row.route){
          const key=address(row)
          const prior=writes[key],grant=everywhere()
          if(prior)markManual(key)
          else if(grant && !handled(key,grant) && (readyRow(row) || row.state==='disabled'))markHandled(key,grant)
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
        const scopes=new Set(targetsOf(settled).map(address))
        for(const key of records.keys())if(!scopes.has(key))records.delete(key)
        // A profile that left is read again when it returns, not remembered as late.
        for(const key of lagging)if(!scopes.has(key))lagging.delete(key)
        for(const {installId} of settled.sources)rememberProfiles(installId,settled,fresh)
        // Even an expired write from an earlier client counts as an attempt.
        for(const key of Object.keys(previous))fresh.delete(key)
        if(JSON.stringify(writes)!==JSON.stringify(previous))rememberWrites(writes)
        const publish=inventory=>{
          snapshot=settled; signature=fleetKey(settled); lastScan=Date.now(); failed=false
          update(inventory.map(r=>r.selected && omitted(address(r))?{...r,selected:false,explicit:false}:r))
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
      finally {release();discovering=null;probing=null;scanning=null;changed()}
    })()
    changed()
    await scanning
    if(alive && !failed)void pump()
    try {await setupNewProfiles(fresh)} catch {failed=true;changed()}
  }
  async function apply(expected=revision,scope,future=[],grants=null) {
    if(!alive || failed || expected!==revision || !settings.enabled() || scanning || inspectedSource!==sourceKey() || inspectedPolicy!==policyKey())return
    if(applying)return applying
    // An inline review is consent for its visible rows only. Match the exact
    // objects from this inventory; never promote an empty or stale scope to all.
    const inventory=rows
    const captured=scope===undefined?inventory:inventory.filter(row=>scope.includes(row))
    if(!captured.length)return
    const optIns=scope?[]:future.filter(row=>captured.includes(row)).map(row=>[row,decision(row.install)?.id])
    if(!grants)launches.clear()
    const permitted=(install,profile)=>{
      if(!grants)return true
      const key=JSON.stringify([install,profile])
      if(lagging.size || omitted(key))return false
      if(grants.id)return everywhere()?.id===grants.id
      return !!autoProfiles(install)?.id && grants.get(key)===autoProfiles(install).id
    }
    const publish=result=>{
      const replacements=new Map(captured.map((row,i)=>[row,result[i]]))
      update(inventory.map(row=>replacements.get(row) || row))
    }
    const issued=new Map()
    const check={allows:(install,profile)=>alive && inspectedSource===sourceKey() && inspectedPolicy===policyKey() && settings.allows(install,profile) && permitted(install,profile),
      writing:(row,action)=>{
        // Another window may have opted in since this manual review opened.
        const key=address(row)
        starting.delete(key)
        if(!grants)rememberProfiles(row.install)
        // Preflight awaited the gateway. Recheck shared progress at dispatch.
        const writes=pending()
        // Restrict writes here, not in allows(): the post-install inventory
        // must still verify activation. A crash or timeout stays manual even
        // if the user later renews the fleet-wide grant.
        if(writes[key] || (grants?.id && handled(key,grants)))return false
        markManual(key)
        const marker={id:crypto.randomUUID(),action,time:Date.now(),
          sha:row.review?.sha || (/^[a-f0-9]{40}$/.test(row.updateTarget)?row.updateTarget:null)}
        rememberWrites({...writes,[key]:marker})
        issued.set(row,JSON.stringify(marker))
        return true
      }}
    applying=applySetup(host,check,captured,publish).then(async results=>{
      if(!alive)return
      const writes={...pending()}
      let cleared=false
      for(const [i,row] of results.entries()){
        const marker=issued.get(captured[i])
        if(!marker || row.state==='unconfirmed')continue
        const key=address(row)
        if(JSON.stringify(writes[key])!==marker)continue
        delete writes[key]
        cleared=true
      }
      if(cleared)rememberWrites(writes)
      publish(results)
      for(const [row,generation] of optIns){
        const installed=results[captured.indexOf(row)]
        if(!row.selected || row.state!=='install' || !row.review || row.review.notice ||
          !readyRow(installed) || installed.revision!==row.review.sha)continue
        const digest=await releaseKey(row)
        if(!check.allows(row.install,row.route.targetProfile))continue
        const prior=decision(row.install)
        if(prior?.id!==generation)continue
        const known=new Set([...(prior?.known || []),...knownProfiles(row.install)])
        saveFuture(row.install,{id:crypto.randomUUID(),digest,sha:row.review.sha,known:[...known]})
      }
      if(!grants && alive && settings.read().deviceNames===true){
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
    starting.clear()
    launches.clear()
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
