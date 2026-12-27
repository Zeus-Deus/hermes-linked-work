import { clean } from './core.mjs'
import { verify } from './dispatch.mjs'

const ordinaryEfforts = ['minimal','low','medium','high','xhigh','max','ultra']
const safeRouteText=(value,limit)=>clean(value,limit) && !value.includes('://')
const baseVariant = model => model.replace(/-900k$/i,'')
const words = s => String(s||'').trim().toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const folded = s => words(s).join('')
const routePrefix = s => ({claudecode:'claude',openaicodex:'codex'}[folded(s)] || folded(s))
const hubLabels = new Set(['aigateway','aihub','cliproxy','cliproxyapi'])
const routeEqual = (asked, actual) => String(asked).toLowerCase()===String(actual).toLowerCase()
export const pickKey = pick => JSON.stringify([pick.provider,pick.model])

// Return only display/routing metadata. Never copy provider URLs, key references or pool accounts.
export function modelsFor(payload) {
  const list=[]
  for (const p of payload?.providers || []) {
    if (!safeRouteText(p.slug,160) || p.authenticated===false || !Array.isArray(p.models)) continue
    for (const model of new Set(p.models)) {
      if (!safeRouteText(model,320) || p.unavailable_models?.includes(model)) continue
      const caps=p.capabilities?.[model] || {}
      const efforts = caps.reasoning===false ? [] : Array.isArray(caps.reasoning_efforts)
        ? caps.reasoning_efforts.filter(s=>[...ordinaryEfforts,'none','persistent'].includes(s))
        : [...(caps.can_disable_reasoning?['none']:[]),...ordinaryEfforts,...(caps.persistent_reasoning?['persistent']:[])]
      const aliases=[p.slug,p.name,...(Array.isArray(p.aliases)?p.aliases:[])].filter(x=>safeRouteText(x,160))
      const extended=baseVariant(model)!==model
      list.push({model,provider:p.slug,name:safeRouteText(p.name,160)?p.name:p.slug,aliases,efforts,extended,
        contextWindow:caps.context_window, current:payload.model===model && aliases.includes(payload.provider)})
    }
  }
  return list
}

export async function fetchModels(host,target,refresh=false) {
  await verify(host,target)
  const payload=await host.requestProfile(target.route,'model.options',{
    profile:target.route.targetProfile, explicit_only:true, include_unconfigured:false, refresh,
  },30000)
  return modelsFor(payload)
}

export function resolvePick(catalog, request = {}) {
  const {provider,context,reasoning}=request
  let {model,upstream}=request
  if(!upstream && model && !/[/:]/.test(model)) {
    const explicit=/^(codex|claude code|venice|openrouter)\s+(.+)$/i.exec(model)
    if(explicit){upstream=explicit[1];model=explicit[2]}
  }
  if (![provider,model,upstream,context,reasoning].some(Boolean)) return {state:'default',pick:{},matches:[]}
  if(model && context==='standard' && baseVariant(model)!==model)return {state:'unavailable',matches:[]}
  const effort=effortName(reasoning)
  const wantLarge=context==='extended' || (!context && model && baseVariant(model)!==model)
  const direct=provider && catalog.some(r=>r.aliases.some(a=>folded(a)===folded(provider)))
  const proxy=!direct && hubLabels.has(folded(provider))
  let matches=catalog.filter(r=>{
    if (provider && !r.aliases.some(a=>proxy?hubLabels.has(folded(a)):folded(a)===folded(provider))) return false
    if (upstream) {
      const [tag,...rest]=r.model.split(/[/:]/)
      if (!rest.length || routePrefix(tag)!==routePrefix(upstream)) return false
    }
    if (effort && !r.efforts.includes(effort)) return false
    if ((model || context) && r.extended!==!!wantLarge) return false
    return true
  })
  if (model) {
    const search=baseVariant(model)
    const exact=matches.filter(r=>routeEqual(search,baseVariant(r.model)))
    const tokens=words(search)
    const fuzzy=matches.filter(r=>{
      const parts=words(baseVariant(r.model).split(/[/:]/).at(-1))
      return tokens.length>0 && parts.some((_,i)=>tokens.every((t,j)=>t===parts[i+j]))
    })
    // An unqualified name shared by a native provider and one or more proxy routes is ambiguous.
    matches=/[/:]/.test(search) ? exact : [...new Set([...exact,...fuzzy])]
  } else if (!provider && !upstream) {
    const current=catalog.find(c=>c.current)
    matches=current ? matches.filter(r=>r.provider===current.provider && baseVariant(r.model)===baseVariant(current.model) &&
      (context || current.model===r.model)) : []
  }
  if (matches.length!==1) return {state:matches.length?'choose':'unavailable',matches}
  const chosen=matches[0]
  return {state:'resolved',matches,pick:{provider:chosen.provider,model:chosen.model,...(effort?{reasoning:effort}:{})}}
}

function effortName(value) {
  return value && ({extrahigh:'xhigh',off:'none'}[folded(value)] || folded(value))
}

// A dropdown changing its displayed value must change the exact same launch
// data. Do not silently drop an effort when the selected route lacks it.
export function chosenRoute(catalog,selection,item){
  const auto=resolvePick(catalog,item)
  if(selection?.defaulted)return {pick:{},auto}
  if(!selection?.manual)return {pick:auto.pick,row:auto.pick?.model?auto.matches[0]:undefined,auto}
  const row=catalog.find(m=>pickKey(m)===selection.manual)
  const effort=selection.effort ?? effortName(item.reasoning)
  if(!row)return {auto}
  if(effort && !row.efforts.includes(effort))return {row,auto,unmet:effort}
  return {row,auto,pick:{provider:row.provider,model:row.model,...(effort?{reasoning:effort}:{})}}
}

export function launchOptions(pick={}) {
  const out={}
  if (pick.model || pick.provider) {
    if (!safeRouteText(pick.model,320) || !safeRouteText(pick.provider,160)) throw Error('A full model route is required.')
    out.provider=pick.provider;out.model=pick.model
  }
  if (pick.reasoning) out.reasoning=pick.reasoning
  return out
}

export function checkPick(snap,pick={},cwd) {
  const info=snap?.info || {}
  const provider=info.provider
  if ((pick.model && pick.model!==info.model) || (pick.provider && pick.provider!==provider &&
        !(`custom:${pick.provider}`===provider && info.launch_request?.provider===pick.provider)) ||
      (pick.reasoning && pick.reasoning!==(info.reasoning_effort || info.reasoning_effort_wire || 'none')) ||
      (cwd && (cwd!==info.cwd || info.terminal_backend!=='local')))
    throw Object.assign(Error('Unconfirmed launch'),{
      linkedReason:'The worker did not confirm the requested model or workspace. Check the destination before retrying.'})
  const actual={}
  if (safeRouteText(info.model,320)) actual.model=info.model
  if (safeRouteText(provider,160)) actual.provider=provider
  const effort=info.reasoning_effort || info.reasoning_effort_wire
  if (safeRouteText(effort,32)) actual.reasoning=effort
  return actual
}

export function routeLabel(pick) {
  return pick?.model ? [pick.provider,pick.model,pick.reasoning].filter(Boolean).join(' · ') : 'Profile default'
}
