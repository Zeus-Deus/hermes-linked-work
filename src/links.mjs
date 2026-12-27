import { clean } from './core.mjs'
import { locate, sameRoute } from './setup.mjs'

const storageKey = 'links-v1'
export const localSession = s => clean(s,128) && /^local-[a-zA-Z0-9._-]+$/.test(s)

export async function fingerprint(items) {
  const data = new TextEncoder().encode(JSON.stringify(items))
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
export const batchKey = (owner, stored, id) => JSON.stringify([owner.connectionId, owner.profile, stored, id])
export const owns = (route, owner) =>
  !!owner && route.connectionId === owner.connectionId && route.profile === owner.profile

// Presentation only. Rebind gateway receipts on a new Desktop by installation
// and target profile. Manual receipts stay pinned to the original client route.
export function sidebarLinks(jobs, local, targets, allows) {
  const byChild = new Map()
  function endpoint(installId, targetProfile, sessionId, pin) {
    if (!localSession(sessionId) || !allows(installId,targetProfile)) return
    const target = locate(targets,installId,targetProfile)
    if (!target || (pin && !sameRoute(target,pin))) return
    const {connectionId,profile} = target.route
    return {connectionId,profile,targetProfile,installId,sessionId}
  }
  function add(parent,child) {
    if (!parent || !child) return
    const key = JSON.stringify(child), prior = byChild.get(key)
    if (JSON.stringify(parent) === key || (prior && JSON.stringify(prior.parent) !== JSON.stringify(parent))) {
      byChild.set(key,null)
    } else if (!byChild.has(key)) byChild.set(key,{parent,child})
  }
  for (const job of jobs) {
    if (job.offline || job.state === 'blocked' || job.origin?.install !== job.parent_install) continue
    add(endpoint(job.parent_install,job.origin.route.targetProfile,job.parent),
        endpoint(job.install,job.profile,job.stored))
  }
  for (const record of local) {
    const parent = record?.parent
    if (!parent?.route || !Array.isArray(record.jobs)) continue
    for (const job of record.jobs) {
      if (!job?.route || job.state !== 'accepted' || job.batch || job.relay) continue
      add(endpoint(parent.install,parent.route.targetProfile,parent.stored,parent),
          endpoint(job.install,job.route.targetProfile,job.stored,job))
    }
  }
  return [...byChild.values()].filter(Boolean)
}

export function parentOf(entries, owner, stored) {
  const matches = entries.filter((entry) =>
    entry.jobs?.some((j) => j.stored && j.stored === stored && owns(j.route, owner))
  )
  return matches.length === 1 ? matches[0].parent : undefined
}

// A pending marker survives a renderer crash. Never turn uncertainty back into a launch button.
export function book(storage) {
  const all = () => storage.get(storageKey, {}) || {}
  return {
    all,
    reserve(key, parent, digest) {
      const records = all()
      if (records[key]) return false
      return storage.set(storageKey, { ...records, [key]: { parent, digest } }) !== false
    },
    attach(key, rows) {
      const records = all()
      const record = records[key]
      if (!record?.jobs || record.jobs.some(j => j.relay) || rows.length !== record.jobs.length || rows.some((row, i) =>
        row.key !== record.jobs[i].key || (record.jobs[i].stored && record.jobs[i].stored !== row.stored))) return false
      const jobs = record.jobs.map((job, i) => ({...job, stored:rows[i].stored, id:rows[i].stored}))
      return storage.set(storageKey, {...records, [key]:{...record, jobs}}) !== false
    },
    checkpoint(key, index, next) {
      const records = all()
      const job = records[key]?.jobs?.[index]
      if (!job?.relay || job.relay.nonce !== next.relay.nonce || job.key !== next.key ||
        (job.stored && job.stored !== next.stored) || job.relay.turn > next.relay.turn) return false
      records[key].jobs[index] = next
      return storage.set(storageKey, records) !== false
    },
    finish(key, jobs) {
      const records = all()
      if (!records[key] || records[key].jobs) return false
      const receipts = jobs.map(({ id, stored, route, state, install, batch, key, relay }) => ({
        ...(relay ? { relay } : {}),
        ...(batch && key ? { batch, key } : {}),
        id,
        stored,
        route,
        state,
        install,
      }))
      return storage.set(storageKey, { ...records, [key]: { ...records[key], jobs: receipts } }) !== false
    },
  }
}
