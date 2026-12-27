// The trusted coordinator resolves addresses. No connection secrets or transport commands in RPCs.
export function managedStatus(state, live, outcome, progress) {
  if (state === 'running' && live?.label === 'Needs you') return live
  if (state === 'running' && progress === 'Needs you') return {label:'Needs you'}
  if (state === 'delivered') {
    if (outcome === 'unknown') return { label: 'Outcome unknown' }
    if (outcome && outcome !== 'completed') return { label: `Reported: ${outcome}` }
    return { label: 'Sent to coordinator', sent: true }
  }
  const labels = {
    offline: 'Relay unavailable · retrying', unlinked: 'Link removed', expired: 'Link expired',
    launching: 'Creating thread', sending: 'Sending brief', running: 'Working',
    blocked:'Paused by settings', cancelled:'Cancelled', collecting:'Collecting files',
    stopping: 'Requesting stop', stop_requested: 'Stop requested', returning: 'Returning result',
    delivery_unknown: 'Delivery unconfirmed',
  }
  return { label: labels[state] || 'Checking…' }
}

export function permitted(grant, parent, targets) {
  return !!parent && !!grant && grant.install === parent.install && Array.isArray(grant.peers) &&
    targets.length > 0 && targets.every(t => t && grant.peers.some(p =>
      p.install === t.install && p.profile === t.route.targetProfile))
}

export function control(host, parent, method, params = {}) {
  return host.requestProfile(parent.route, 'plugin.hermes-linked-work.' + method, {
    session_id: parent.stored, profile: parent.route.targetProfile, ...params,
  }, 18000)
}

export async function inspectBatch(host, parent, batch, targets, response) {
  const { ok, jobs } = response || await control(host, parent, 'status', { batch })
  if (!ok || !Array.isArray(jobs) || jobs.length !== targets.length) throw Error('Missing receipt')
  return jobs.map((job, i) => {
    const { install, route, key } = targets[i]
    if (job.batch !== batch || job.slot !== i + 1 || !job.key || (key && job.key !== key) ||
      job.profile !== route.targetProfile || job.install !== install ||
      (targets[i].stored && targets[i].stored !== job.stored)) throw Error('Changed receipt')
    return { route, install, batch, key: job.key, state: job.state, stored: job.stored, id: job.stored,
      turn: job.turn, outcome: job.outcome }
  })
}

export async function handoff(host, parent, batch, targets, items, relay = false) {
  const jobs = targets.map((t, i) => ({install:t.install, profile:t.route.targetProfile,
    title:items[i].title, task:items[i].task}))
  let response
  try {
    response = await control(host, parent, 'start', { batch, parent_install:parent.install, jobs,
      ...(relay ? { relay:crypto.randomUUID() } : {}) })
  } catch {
    // Only reconcile by reading the same batch. Never fall back to a second launch.
  }
  if (relay && !response) throw Error('Could not confirm relay reservation')
  const rows = await inspectBatch(host,parent,batch,targets,response)
  if (relay && rows.some(row => row.stored || row.turn !== 1 || row.state !== 'sending'))
    throw Error('Relay reservation already used')
  return rows
}


export function reviewMode(rows){
  if(!rows.some(j=>j.state==='reserved') || rows.some(j=>j.stored))return null
  if(rows.every(j=>j.state==='reserved' && !j.stop))return 'resume'
  return rows.every(j=>j.state==='reserved' || (j.state==='cancelled' && j.stop))?'reset':null
}

export function returnView(row){
  if(!row.workspace || row.state==='blocked')return null
  // The files are verified before the coordinator can accept a new message.
  if(row.result && ['returning','delivered'].includes(row.state))
    return {ref:row.result,turn:row.turn,previous:false,skipped:row.result_skipped||0}
  const prior=row.previous_result
  return !row.result && prior?.ref && prior.turn<row.turn?
    {ref:prior.ref,turn:prior.turn,previous:true,skipped:prior.skipped||0}:null
}

export function rowPresentation(row) {
  const stopping=['stopping','stop_requested'].includes(row.state)
  const actionable=['running','launching','sending','collecting'].includes(row.state)
  return {open:!!row.route && row.state!=='blocked',stopping,canStop:actionable || stopping,
    showFiles:!!returnView(row) || (!!row.workspace && row.state==='delivered' && !!row.file_issue),
    detail:row.progress && !['Working','Needs you'].includes(row.progress)?row.progress:null}
}
