const storageKey = 'links-v1'

export async function fingerprint(items) {
  const data = new TextEncoder().encode(JSON.stringify(items))
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}
export const batchKey = (owner, stored, id) => JSON.stringify([owner.connectionId, owner.profile, stored, id])
export const owns = (route, owner) =>
  !!owner && route.connectionId === owner.connectionId && route.profile === owner.profile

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
