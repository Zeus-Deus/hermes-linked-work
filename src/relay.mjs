import { clean } from './core.mjs'
import { control, permitted, handoff } from './auto.mjs'
import { verify } from './dispatch.mjs'
import { fingerprint } from './links.mjs'

// Only this Desktop can authorize one of its connections. A gateway never supplies a route.
export function pin(target) {
  const { connectionId, profile, targetProfile, mode } = target.route
  return JSON.stringify([target.install, connectionId, profile, targetProfile, mode])
}

export function membership(storage) {
  const key = 'relay-pairs-v1'
  const list = () => storage.get(key, []) || []
  const save = rows => {
    if (storage.set(key, rows) === false) throw Error('Cannot save links')
  }
  const match = (parent, target) => list().find(row => row.from === pin(parent) && row.to === pin(target))
  return {
    list, match,
    allowed: (parent, target) => !!match(parent, target),
    enable(parent, target, fromLabel, toLabel) {
      if (!match(parent, target)) save([...list(), {id:crypto.randomUUID(), from:pin(parent), to:pin(target), fromLabel, toLabel}])
    },
    remove(id) { save(list().filter(row => row.id !== id)) },
  }
}

export function modeFor(grant, parent, targets, links) {
  if (!parent?.install || !targets.length || targets.some(t => !t?.install)) return null
  if (grant?.install !== parent.install || (grant.profile && grant.profile !== parent.route.targetProfile)) return null
  if (permitted(grant, parent, targets)) return 'gateway'
  return grant.relay && targets.every(t => links.allowed(parent, t)) ? 'relay' : null
}

function checkLink(condition) {
  if (!condition) throw Error('Cannot verify linked work')
}

export async function checkWorker(host, target) {
  await verify(host, target)
  // Connection-scoped: the gateway rejects even a profile field on this call.
  const result = await host.requestProfile(target.route, 'runtime.describe', {}, 12000)
  checkLink(result?.capabilities?.includes('durable-admission-v1'))
}

export async function prepareRelay(host, links, parent, batch, targets, items) {
  const records = await Promise.all(targets.map(async (target, i) => {
    const link = links.match(parent, target)
    checkLink(link)
    return {link:link.id, nonce:crypto.randomUUID(), slot:i+1, turn:0, expires:Date.now()+86400000,
      digest:await fingerprint(items[i].task)}
  }))
  const jobs = await handoff(host, parent, batch, targets, items, true)
  return jobs.map((job, i) => ({...job, relay:records[i]}))
}

// Do not transmit a new brief or a result after the grant is removed. Re-linking issues
// a new grant ID, so a previously disconnected batch cannot spring back to life.
export function connected(links, parent, job) {
  const pair = links.match(parent, job)
  return !!pair && job.relay.link === pair.id
}

export async function relayStep(host, registry, links, group, index, active = () => true) {
  const {parent, jobs} = registry.all()[group]
  let job = jobs[index]
  const authorized = () => active() && connected(links, parent, job)
  if (!authorized() || job.relay.done) return
  const save = (fields, changes = {}) => {
    job = {...job, ...fields, relay:{...job.relay, ...changes}}
    checkLink(registry.checkpoint(group, index, job))
  }
  const report = async (fields = {}) => {
    checkLink(authorized())
    return control(host, parent, 'relay', {key:job.key, ...fields})
  }
  await verify(host, parent)
  const row = await report()
  const r = job.relay
  checkLink(row.key === job.key && row.batch === job.batch && row.install === job.install &&
    row.profile === job.route.targetProfile && row.slot === r.slot && Number.isInteger(row.turn) &&
    row.turn >= 1 && row.turn <= 4 && (!row.stored || row.stored === job.stored))
  if (row.state === 'returning') return
  if (row.state === 'delivered' || row.state === 'delivery_unknown') {
    if (row.turn === 4 || Date.now() >= r.expires || row.state === 'delivery_unknown') save({}, {done:true})
    return 'settled'
  }
  if (row.state === 'sending' && row.turn === r.turn && r.admission && job.stored) {
    await report({turn:r.turn, stored:job.stored, admission:r.admission})
    return
  }
  checkLink(['sending','running','stopping'].includes(row.state))
  const route = job.route
  const send = async (method, params) => {
    checkLink(authorized())
    return host.requestProfile(route, method, {profile:route.targetProfile, ...params}, 25000)
  }
  const release = await host.retainProfile?.(route)
  try {
    await checkWorker(host, job)
    const turn = row.turn
    if (row.state === 'sending') {
      if (Date.now() >= r.expires) return save({}, {done:true, expired:true})
      checkLink(clean(row.task,500) && turn === r.turn + 1)
      const digest = await fingerprint(row.task)
      if (turn === 1) checkLink(digest === r.digest)
      if (r.pending) checkLink(r.pending === digest)
      if (!job.stored) {
        checkLink(turn === 1)
        const created = await send('session.create', {request_id:r.nonce})
        const sid = created.stored_session_id
        checkLink(clean(sid) && sid.startsWith('local-') && created.session_id === sid)
        save({stored:sid, id:sid})
        if (clean(row.title,72)) await send('session.title', {session_id:sid, title:row.title})
      }
      const sid = job.stored
      const snap = await send('session.resume', {session_id:sid, omit_messages:true})
      checkLink(snap.session_id === sid && snap.stored_session_id === sid)
      if (snap.running || snap.queue_held || snap.prompts?.length || snap.open_requests?.length) return
      save({}, {pending:digest})
      const rec = await send('prompt.submit', {session_id:sid, submission_id:`linked-${r.nonce}-${turn}`, text:row.task})
      checkLink(rec.ref?.session_id === sid && clean(rec.admission_id,256))
      save({}, {pending:null, turn, admission:rec.admission_id})
      await report({turn,stored:sid,admission:rec.admission_id})
      return
    }
    checkLink(row.stored && row.stored === job.stored && row.admission === r.admission && turn === r.turn)
    const params = {session_id:job.stored, admission_id:r.admission}
    const rec = await send('prompt.receipt', {...params,include_result:true})
    checkLink(rec.ref?.session_id === job.stored && rec.admission_id === r.admission)
    if (rec.status === 'queued' || rec.status === 'started') {
      if (row.state === 'stopping' && r.stop !== turn) {
        save({}, {stop:turn})
        await send('prompt.cancel', params)
      }
      return
    }
    checkLink(rec.status === 'terminal' || rec.status === 'unknown')
    const body = Array.from(String(rec.result?.final_response || ''))
    const reply = body.length <= 16000 ? body.join('') : body.slice(0,16000).join('') + '… [shortened; open the thread]'
    await verify(host,parent)
    await report({turn,stored:job.stored,admission:r.admission,outcome:rec.outcome || 'unknown',reply})
  } finally { release?.() }
}
