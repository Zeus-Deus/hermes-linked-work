// Transcript fields are suggestions, never connection IDs or authorization.
export function clean(value, max = 120) {
  return (
    typeof value === 'string' &&
    value.trim() &&
    value.length <= 2*max && Array.from(value).length <= max &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  )
}

export function plan(attrs) {
  if (!attrs || !clean(attrs.id, 64) || !/^[a-zA-Z0-9_-]+$/.test(attrs.id)) return null
  const grouped = new Map()
  for (const [k,v] of Object.entries(attrs)) {
    if (k === 'id') continue
    const m = /^(machine|profile|title|task|model|provider|upstream|reasoning|context|project)([1-9]\d*)$/.exec(k)
    if (!m || !Number.isSafeInteger(Number(m[2]))) return null
    const i = Number(m[2])
    if (!grouped.has(i)) grouped.set(i,{})
    grouped.get(i)[m[1]] = v
  }
  // Iterate actual entries, never the largest index from an untrusted message.
  return normalizeItems(Array.from({length:grouped.size},(_,i)=>grouped.get(i+1)),500)
}

export function normalizeItems(input, briefLimit=32000) {
  if (!Array.isArray(input) || !input.length) return null
  const limits={machine:120,profile:120,title:72,task:briefLimit,provider:160,model:320,upstream:120,reasoning:30,context:20,project:10}
  const items=[]
  for (const item of input) {
    if (!item || typeof item!=='object' || !clean(item.task,briefLimit)) return null
    if (Object.entries(item).some(([k,v])=>!Object.hasOwn(limits,k) || !clean(v,limits[k]))) return null
    if (item.context && !['standard','extended'].includes(item.context)) return null
    if (item.project && !['current','none'].includes(item.project)) return null
    items.push({...item,...(item.machine?{machine:item.machine.trim()}:{}),title:item.title || Array.from(item.task).slice(0,60).join('')})
  }
  return items
}

export function routeOf(a) {
  return {
    connectionId: a.connectionId,
    profile: a.profile,
    targetProfile: a.targetProfile || a.profile,
    mode: a.connectionKind === 'local' ? 'local' : 'remote',
  }
}

// Match only display labels, never parse connection URLs or look up hosts.
function accountHost(label) {
  return /^[a-z0-9._-]+@([a-z0-9_-]+)$/i.exec(label)?.[1]
}

export function options(fleet, item) {
  if (!item.machine) return []
  const name=item.machine.trim().toLowerCase()
  const match = label=>{
    if(!clean(label,160))return false
    const text=label.trim().toLowerCase()
    return text===name || accountHost(text)===name || accountHost(name)===text
  }
  const agents = fleet.agents.filter((a) => match(a.connectionLabel))
  const devices = new Set(
    [...agents, ...fleet.sources.filter((s) => match(s.label))].map((a) => a.connectionId)
  )
  if (devices.size !== 1) return []
  const [id] = devices
  if (!id || !fleet.sources.some((s) => s.connectionId === id && s.reachable === true)) return []
  const list = fleet.agents.filter((a) => a.connectionId===id && (!a.connectionLabel || match(a.connectionLabel)) &&
    a.reachable !== false && clean(a.profile)).map(routeOf)
  return list.filter(
    (r) =>
      clean(r.targetProfile) &&
      (!item.profile || r.targetProfile === item.profile) &&
      list.filter((other) => other.targetProfile === r.targetProfile || other.profile === r.profile)
        .length === 1
  )
}

export function choose(list, profile) {
  return profile ? list.find((r) => r.targetProfile === profile) : list.length === 1 ? list[0] : undefined
}
