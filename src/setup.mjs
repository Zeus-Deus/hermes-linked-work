import { routeOf, clean } from './core.mjs'
import { verify } from './dispatch.mjs'

export const packageName = 'hermes-linked-work'
export const packageVersion = '0.10.0'
export const publicRepository = 'https://github.com/Zeus-Deus/hermes-linked-work.git'
// A distribution may supply a reviewed HTTPS / catalog source or a staged, local Git checkout.
// This object is replaced only by the packager, never by chat text or an inventory response.
export const distribution = null
const exactRevision = /^[a-f0-9]{40}$/
const prefKey = 'device-policy-v2'

export function reviewedSource(identifier, revision, staged = false) {
  if (revision && !exactRevision.test(revision)) throw Error('A full Git revision is required.')
  if (!clean(identifier, 512) || /[\s\\?#]/.test(identifier)) throw Error('Expected a repository URL.')
  if (identifier === 'catalog:' + packageName) return {catalog_name:packageName, revision}
  const url = new URL(identifier)
  if (url.username || url.password || url.search || url.hash || url.pathname === '/')
    throw Error('Use a repository URL without credentials.')
  const local = staged && revision && url.protocol === 'file:' && !url.host && identifier.startsWith('file:///')
  if (!local && (url.protocol !== 'https:' || !url.host)) throw Error('Use an HTTPS Git repository.')
  return {identifier, revision}
}

export function settingsStore(storage, notify = () => {}) {
  const read = () => storage.get(prefKey, {}) || {}
  const save = patch => {
    if (storage.set(prefKey, {...read(),...patch}) === false) throw Error('Could not save your settings.')
    notify()
  }
  return {
    read, share:enabled=>save({deviceNames:!!enabled}), hints:enabled=>save({hints:!!enabled}), enabled:()=>read().enabled !== false,
    setEnabled:enabled=>save({enabled:!!enabled}),
    allows(install, profile) {
      const p=read()
      return !!install && p.enabled !== false && !p.excluded?.includes(install) &&
        !p.excluded?.includes(JSON.stringify([install,profile]))
    },
    exclude(install, disabled, profile) {
      const key=profile ? JSON.stringify([install,profile]) : install
      const excluded=new Set(read().excluded || [])
      if (disabled) excluded.add(key)
      else excluded.delete(key)
      save({excluded:[...excluded]})
    },
    source() { return read().repository ? reviewedSource(read().repository) : distribution },
    setSource(raw) { if (raw) reviewedSource(raw); save({repository:raw || ''}) },
  }
}

export function targetsOf(fleet) {
  const rows=[]
  for (const agent of fleet?.agents || []) {
    const source=fleet.sources.find(s=>s.connectionId===agent.connectionId)
    if (!source?.reachable || !clean(source.installId) || agent.reachable===false) continue
    const route=routeOf(agent)
    if (!clean(route.profile) || !clean(route.targetProfile) || !route.connectionId) continue
    const label=source.label || agent.connectionLabel || 'This computer'
    rows.push({route,install:source.installId,label})
  }
  return rows
}

export const address = t => JSON.stringify([t.install,t.route.targetProfile])
export const sameRoute = (a,b) => !!a && !!b && address(a)===address(b) &&
  a.route.connectionId===b.route.connectionId && a.route.profile===b.route.profile && a.route.mode===b.route.mode

// Resolve once when the review opens. A refresh may restore the same choice,
// but a replacement with an identical display name needs a fresh selection.
export function reviewTarget(targets,selected) {
  const matches=selected?targets.filter(t=>sameRoute(t,selected) && t.label===selected.label):targets
  return matches.length===1?matches[0]:undefined
}

// A fresh laptop need not use the same local registry IDs. Fail closed on ambiguous matches.
export function locate(targets, install, profile) {
  const matches=targets.filter(t=>t.install===install && t.route.targetProfile===profile)
  return matches.length===1 ? matches[0] : null
}

export async function boundedMap(items, n, fn) {
  const result=[]
  let cursor=0
  await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{
    while(cursor<items.length) {
      const i=cursor++
      result[i]=await fn(items[i],i)
    }
  }))
  return result
}

export function pluginRequest(host, target, verb, fields={}, timeout=25000) {
  const params={...fields, profile:target.route.targetProfile}
  if (target.stored) params.session_id=target.stored
  return host.requestProfile(target.route, 'plugin.'+packageName+'.'+verb, params, timeout)
}

export async function capability(host, target, installation=false) {
  const caps=await pluginRequest(host,target,'capabilities',installation?{installation:true}:{})
  if (!target.install || caps?.install!==target.install || caps.profile!==target.route.targetProfile)
    throw Error('Changed profile')
  return caps
}

// The URL is fixed by the package. Only the local installation can supply a source;
// a receiver can attest its own revision, never select another machine's repository.
export function publicRevision(caps) {
  const rev=caps?.public_revision
  return caps?.protocol===2 && caps.available!==false && typeof rev==='string' && exactRevision.test(rev) ? rev : undefined
}

const managePlugin = (host,t,action,data={})=>host.requestProfile(t.route,'plugins.manage',
  {action,...data,profile:t.route.targetProfile},120000)

export async function checkPackage(host,target,source) {
  const fields=source.catalog_name ? {catalog_name:source.catalog_name} : {identifier:source.identifier}
  if (source.catalog_name && source.catalog_name!==packageName) throw Error('Wrong catalog entry')
  if (!source.catalog_name) reviewedSource(source.identifier,source.revision,true)
  const checked=await managePlugin(host,target,'inspect',fields)
  if (!checked?.ok || !checked.agent || checked.agent_name!==packageName || !exactRevision.test(checked.sha) ||
      (source.revision && source.revision!==checked.sha)) return null
  const notice='This URL uses an insecure or local scheme. Prefer https:// or git@ for production installs.'
  const staged=source.revision && source.identifier?.startsWith('file:///') && checked.insecure &&
    checked.warnings?.length===1 && checked.warnings[0]===notice
  if(!staged && (checked.insecure || checked.warnings?.length))return null
  const disclosure=checked.capabilities
  if (disclosure && (!Array.isArray(disclosure.declared) || !disclosure.hash)) return null
  return {fields,sha:checked.sha,capabilities:disclosure?.declared || [],hash:disclosure?.hash || '',
    notice:staged?notice:null}
}

async function inspectProfile(host,row,source,allows) {
  // Only inspection is optional. Identity and a successful list must already
  // have established that the profile has no plugin.
  // Verification or the apply preflight's list may have outlived consent.
  if (!allows(row.install,row.route.targetProfile)) return {...row,state:'excluded',selected:false}
  const review=await checkPackage(host,row,source).catch(()=>null)
  return review ? {...row,review,state:'install',selected:true} : {...row,state:'inspect'}
}

async function scanProfile(host,settings,target,source) {
  const row={route:target.route,install:target.install,label:target.label,selected:false}
  if (!settings.allows(row.install,row.route.targetProfile)) return {...row,state:'excluded'}
  try {
    await verify(host,row)
    const list=await managePlugin(host,row,'list')
    if (list.ok===false || !Array.isArray(list.plugins)) return {...row,state:'unavailable'}
    const matches=list.plugins.filter(p=>p.name===packageName || p.key===packageName)
    if (matches.length>1) return {...row,state:'ambiguous'}
    const plugin=matches[0]
    if (plugin) {
      const item={...row,version:plugin.version,key:plugin.key,revision:plugin.installed_sha,
        updateTarget:plugin.update_target || plugin.catalog_sha || null}
      if (plugin.key!==packageName || plugin.name!==packageName) return {...item,state:'ambiguous'}
      if (plugin.status==='disabled') return {...item,state:'disabled'}
      // The gateway's toggle has no expected-status or revision guard. Keep
      // already present, inactive code on the explicit manual review path.
      if (plugin.status==='not enabled') return {...item,state:'enable',selected:true}
      if (plugin.status!=='enabled') return {...item,state:'review'}
      let caps
      const legacy=plugin.installed_sha==null && plugin.installed_source==null && !plugin.catalog_name
      try { caps=await capability(host,row,legacy) } catch { return {...item,state:'restart'} }
      if(legacy && publicRevision(caps)) {
        item.revision=publicRevision(caps)
        item.publicReceipt=true
      }
      item.compatible=caps.protocol===2 && caps.relay!==false
      item.available=caps.available!==false
      item.workspace=caps.workspace===1
      if (plugin.update_available && !plugin.pinned_sha) return {...item,state:'update',selected:true}
      return {...item,state:item.compatible?'ready':'legacy'}
    }
    return source ? inspectProfile(host,row,source,settings.allows) : {...row,state:'source'}
  } catch (e) {
    return {...row,state:[401,403,4003].includes(e?.code)?'permission':'unavailable'}
  }
}

export const readyRow = row=>!!row && row.compatible!==false && row.available!==false && ['ready','next-chat','update'].includes(row.state)

// Only a confirmed *absence* can use a plugin-free worker. A stale dependency,
// an unreachable receiver or an explicit disable is not a blank profile.
export function workerReadiness(row,project){
  if(!row || row.available===false)return 'blocked'
  if(readyRow(row))return project && !row.workspace?'unsupported':'ready'
  if(['install','source','inspect'].includes(row.state))return project?'setup':'worker'
  if(['enable','update'].includes(row.state))return 'setup'
  return 'blocked'
}

export async function setupInventory(host,settings,source=settings.source(),fleet) {
  const reviewKey=()=>{
    const {repository,enabled,excluded}=settings.read()
    return JSON.stringify([repository,enabled,excluded])
  }
  const requested=source && reviewKey()
  fleet ??= await host.agents()
  const targets=targetsOf(fleet)
  const rows=await boundedMap(targets,3,t=>locate(targets,t.install,t.route.targetProfile)
    ? scanProfile(host,settings,t) : {...t,state:'ambiguous',selected:false})
  for (const s of fleet.sources) {
    if (s.reachable && targets.some(t=>t.route.connectionId===s.connectionId)) {
      for(const agent of fleet.agents.filter(a=>a.connectionId===s.connectionId && a.reachable===false)){
        const name=agent.targetProfile || agent.profile
        if(clean(name))rows.push({label:`${s.label || 'Device'} · ${name}`,install:s.installId,state:'offline',selected:false})
      }
    }
    if (!s.reachable || !targets.some(t=>t.route.connectionId===s.connectionId))
      rows.push({label:s.label || s.connectionId,selected:false,state:'offline',install:s.installId})
  }
  return source ? inspectInventory(host,rows,source,(install,profile)=>
    requested===reviewKey() && settings.allows(install,profile)) : rows
}

export async function inspectInventory(host,inventory,source,allows) {
  const rows=await boundedMap(inventory,3,async row=>{
    if (row.state!=='source') return row
    if (!allows(row.install,row.route.targetProfile)) return {...row,state:'excluded',selected:false}
    // Discovery and policy checks may have taken time. Recheck the machine
    // before sending the source, without mutating the published inventory.
    try { await verify(host,row) } catch { return {...row,state:'unavailable'} }
    return inspectProfile(host,row,source,allows)
  })
  // A shared review must agree on the entire disclosure, not just the commit.
  const reviews=new Set(rows.filter(r=>r.review).map(r=>JSON.stringify(r.review)))
  if (reviews.size>1) for (const r of rows) if(r.review) Object.assign(r,{state:'changed',selected:false})
  return rows
}

function matchesReview(row,review) {
  return !review || (row.revision===review.sha && (!row.publicReceipt || review.fields.identifier===publicRepository))
}

async function applyProfile(host,settings,entry) {
  const {route,install,review}=entry
  const state=value=>({...entry,state:value,selected:false})
  if (!settings.allows(install,route.targetProfile)) return state('excluded')
  const release=review && {...review.fields,revision:review.sha}
  try {
    const latest=locate(targetsOf(await host.agents()),install,route.targetProfile)
    if (!sameRoute(latest,entry) || latest.label!==entry.label) return state('changed')
    if (!settings.allows(install,route.targetProfile)) return state('excluded')
    await verify(host,entry)
    const pre=await scanProfile(host,settings,entry,release)
    if (pre.state==='ready') return matchesReview(pre,review) ? pre : state('changed')
    if (entry.state!==pre.state || entry.version!==pre.version || entry.revision!==pre.revision ||
        entry.updateTarget!==pre.updateTarget ||
        JSON.stringify(pre.review)!==JSON.stringify(entry.review)) return state('changed')
    let action,fields
    if (entry.state==='install') {
      action='install'
      fields={...review.fields,enable:true,force:false,inspected_sha:review.sha}
      if (review.hash) fields.capability_consent={sha:review.sha,hash:review.hash}
    } else if (entry.state==='update') {
      action='update';fields={name:packageName,force:false,accept_capabilities:false}
    } else if (entry.state==='enable' || (entry.state==='disabled' && entry.explicit)) {
      action='toggle';fields={key:packageName,enable:true,force:false}
    } else return state('review')
    await verify(host,entry)
    if (!settings.allows(install,route.targetProfile)) return state('excluded')
    let result,refusal
    // Persist only the operation's identity, never code, URLs, credentials or grants.
    if (settings.writing?.(entry,action)===false) return state('unconfirmed')
    try { result=await managePlugin(host,entry,action,fields) } catch (e) {
      if([401,403,4003].includes(e?.code))refusal='permission'
      else if(e?.code===4000 && e.message?.startsWith('invalid params for plugins.manage: inspected_sha: '))refusal='legacy'
      else if(e?.data?.reason==='source_moved' || e?.data?.reason==='exists')refusal='changed'
    }
    if (result?.scan_blocked || result?.consent_required || result?.ok===false) return state('review')
    const after=await scanProfile(host,settings,latest,null)
    if (after.state!=='ready') return state(refusal || (['restart','permission','legacy'].includes(after.state)?after.state:'unconfirmed'))
    if (!matchesReview(after,review)) return state('changed')
    if (action==='update' && exactRevision.test(entry.updateTarget) && after.revision!==entry.updateTarget) return state('changed')
    if (result?.restart_required || result?.activation?.missing_dependencies?.length) return state('restart')
    return result?.activation?.deferred?.tools?.length ? {...after,state:'next-chat'} : after
  } catch { return state('changed') }
}

export async function applySetup(host,settings,rows,progress) {
  const out=rows.map(row=>({...row}))
  await boundedMap(rows,2,async(row,i)=>{
    if (!row.selected || !row.route) return
    out[i]={...row,state:'working'}; progress([...out])
    out[i]=await applyProfile(host,settings,row); progress([...out])
  })
  return out
}

// A compact request card should not bury the selected receiver
// below an already configured fleet. The original index owns the checkbox.
export function setupRows(rows,compact){
  const indices=rows.map((_,i)=>i)
  if(!compact)return indices
  const pending=indices.filter(i=>!['ready','next-chat'].includes(rows[i].state))
  const rank=i=>['install','enable','update','source','working'].includes(rows[i].state)?0:rows[i].state==='disabled'?1:2
  return pending.length?pending.sort((a,b)=>rank(a)-rank(b)):indices
}
