import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
const api = existsSync(new URL('../src/dispatch.mjs', import.meta.url))
  ? await import('../src/dispatch.mjs')
  : {}
const route = { connectionId: 'west', mode: 'remote', profile: 'alias', targetProfile: 'design' }
const job = { route, stored: 'saved', id: 'runtime', install: 'original' }
const approval = { request_id: 'req', command: 'example', choices: ['once', 'deny'], tool_name: 'terminal' }
const accepted = Object.freeze({ ...job, state: 'accepted' })
const gone = Object.assign(new Error('not in memory'), { code: 4001 })
const resumed = { session_id: 'fresh', stored_session_id: 'saved', profile: 'design' }
const waiting = { sessions: [{ session_key: 'saved', status: 'waiting' }] }
function harness(change = {}) {
  const calls = []
  const events = []
  const answers = {
    'profiles.list': { install_id: 'original' },
    'session.create': { session_id: 'runtime', stored_session_id: 'saved' },
    'session.active_list': { sessions: [] },
    'session.resume': resumed,
    'session.title': {},
    'prompt.submit': { status: 'streaming' },
    'approval.pending': { approvals: [approval] },
    'approval.respond': { resolved: 1 },
    ...change,
  }
  const host = {
    retainProfile: async (owner) => {
      assert.equal(owner, route)
      events.push('retain')
      return () => events.push('release')
    },
    requestProfile: async (owner, method, params, timeoutMs) => {
      calls.push({ owner, method, params, timeoutMs })
      events.push(method)
      const value = answers[method]
      if (value instanceof Error) throw value
      return typeof value === 'function' ? value(params) : value
    },
  }
  return { host, calls, events }
}
function afterResume(value) {
  return ({ session_id }) => {
    if (session_id === job.id) throw gone
    assert.equal(session_id, resumed.session_id)
    return value
  }
}
test('cold gateway snapshot uses its verified session key; contradictory bindings are rejected', async () => {
  const cold = { session_id: 'fresh', session_key: 'saved', resumed: 'saved', info: {profile_name: 'design'} }
  const history = afterResume({ messages: [{role:'assistant', text:'Cold reply'}] })
  const {host} = harness({ 'session.history': history, 'session.resume': cold })
  assert.equal((await api.status(host, accepted)).reply, 'Cold reply')
  for (const changed of [{stored_session_id: 'wrong'}, {session_key: 'wrong'}, {info: {profile_name:'other'}}, {resumed: 'other'}]) {
    const isolated = harness({ 'session.history': history, 'session.resume': {...cold, ...changed} })
    assert.equal((await api.status(isolated.host, accepted)).label, 'Unavailable')
    assert.equal(isolated.calls.filter(c=>c.method==='session.history').length,1)
  }
})
test('history resumes the exact stored thread inside one new profile lease', async () => {
  const { host, calls, events } = harness({
    'session.history': afterResume({ messages: [{ role: 'assistant', text: 'Ready' }] }),
  })
  assert.deepEqual(await api.status(host, accepted), { label: 'Reply ready', reply: 'Ready' })
  assert.deepEqual(events, [
    'retain', 'profiles.list', 'session.active_list', 'session.history', 'session.resume', 'session.history', 'release',
  ])
  assert.deepEqual(calls.find((c) => c.method === 'session.resume').params, {
    profile: 'design', session_id: 'saved', omit_messages: true,
  })
  assert.ok(calls.every((c) => c.owner === route && c.params.profile === 'design'))
})
test('status and decision each pin their own pending read; only the write gets the decision timeout', async () => {
  const { host, calls, events } = harness({
    'session.active_list': waiting,
    'approval.pending': afterResume({ approvals: [approval] }),
  })
  const result = await api.status(host, accepted)
  assert.deepEqual(result, { label: 'Needs you', approval })
  assert.ok(await api.respond(host, accepted, result.approval, 'deny', 12345))
  assert.deepEqual(events, [
    'retain', 'profiles.list', 'session.active_list', 'approval.pending', 'session.resume', 'approval.pending', 'release',
    'retain', 'profiles.list', 'approval.pending', 'session.resume', 'approval.pending', 'approval.respond', 'release',
  ])
  assert.deepEqual(calls.at(-1).params, {
    profile: 'design', session_id: 'fresh', request_id: 'req', choice: 'deny',
  })
  assert.equal(calls.at(-1).timeoutMs, 12345)
  assert.ok(calls.slice(0, -1).every((c) => c.timeoutMs !== 12345))
})
test('a different stored thread, profile or invalid runtime never receives a read or a decision', async () => {
  for (const change of [{ stored_session_id: 'other' }, { profile: 'alias' }, { session_id: '' }]) {
    const { host, events } = harness({
      'approval.pending': afterResume({ approvals: [approval] }),
      'session.resume': { ...resumed, ...change },
    })
    await assert.rejects(api.respond(host, accepted, approval, 'once'))
    assert.deepEqual(events, ['retain', 'profiles.list', 'approval.pending', 'session.resume', 'release'])
  }
})
test('recovery is bounded and limited to typed 4001 read failures', async () => {
  for (const error of [gone, new Error('not in memory'), Object.assign(new Error('session not found'), { code: 4007 })]) {
    const { host, events } = harness({ 'session.history': error })
    assert.deepEqual(await api.status(host, accepted), { label: 'Unavailable' })
    const recovery = error === gone ? ['session.resume', 'session.history'] : []
    assert.deepEqual(events, ['retain', 'profiles.list', 'session.active_list', 'session.history', ...recovery, 'release'])
  }
})
test('stale approvals after resume and failed decision writes never cause a replay', async () => {
  const stale = harness({ 'approval.pending': afterResume({ approvals: [] }) })
  await assert.rejects(api.respond(stale.host, accepted, approval, 'once'), /expired/)
  assert.deepEqual(stale.events, ['retain', 'profiles.list', 'approval.pending', 'session.resume', 'approval.pending', 'release'])
  for (const error of [gone, new Error('lost acknowledgement')]) {
    const { host, events } = harness({ 'approval.respond': error })
    await assert.rejects(api.respond(host, accepted, approval, 'once'), error)
    assert.deepEqual(events, ['retain', 'profiles.list', 'approval.pending', 'approval.respond', 'release'])
  }
})
test('creates a fresh thread and uses the mapped profile for every call, without changing permissions', async () => {
  assert.equal(typeof api.start, 'function', 'missing dispatch')
  const { host, calls } = harness()
  const result = await api.start(host, job, { task: 'Inspect', title: 'Review' })
  assert.equal(result.stored, 'saved')
  assert.equal(result.id, 'runtime')
  assert.equal(result.state, 'accepted')
  assert.deepEqual(
    calls.map((c) => c.method),
    ['profiles.list', 'session.create', 'session.title', 'prompt.submit']
  )
  assert.ok(calls.every((c) => c.params.profile === 'design' && c.owner === route))
  assert.equal(calls[1].params.title, undefined)
  assert.deepEqual(calls.at(-1).params, { session_id: 'runtime', profile: 'design', text: 'Inspect' })
})
test('changed installation, missing identity and uncertain receipts never authorize more work', async () => {
  for (const install_id of ['other', '']) {
    const { host, calls } = harness({ 'profiles.list': { install_id } })
    assert.equal((await api.start(host, job, { task: 'Test' })).state, 'blocked')
    assert.equal(calls.length, 1)
  }
  const { host, calls } = harness({ 'prompt.submit': new Error('lost acknowledgement') })
  assert.equal((await api.start(host, job, { task: 'Test' })).state, 'unknown')
  assert.equal(calls.filter((c) => c.method === 'prompt.submit').length, 1)
})
test('one decision is bound to the exact still-pending remote command and session', async () => {
  const { host, calls } = harness()
  assert.ok(await api.respond(host, job, approval, 'once'))
  assert.deepEqual(calls.at(-1).params, {
    session_id: 'runtime',
    request_id: 'req',
    profile: 'design',
    choice: 'once',
  })
  for (const a of [
    { ...approval, command: 'changed' },
    { ...approval, request_id: 'expired' },
    { ...approval, choices: ['deny'] },
    { ...approval, jobs: [1] },
  ]) {
    await assert.rejects(api.respond(host, job, a, 'once'))
  }
  await assert.rejects(api.respond(host, job, approval, 'always'))
  assert.equal(calls.filter((c) => c.method === 'approval.respond').length, 1)
})
test('legacy terminal queue without choices uses only the one-shot contract', async () => {
  const legacy = {
    request_id: 'req',
    command: 'example',
    pattern_key: 'test',
    pattern_keys: ['test'],
    allow_session: false,
    allow_permanent: false,
  }
  const { host, calls } = harness({ 'approval.pending': { approvals: [legacy] } })
  assert.ok(await api.respond(host, job, legacy, 'deny'))
  assert.equal(calls.at(-1).params.choice, 'deny')
  await assert.rejects(api.respond(host, job, { ...legacy, kind: 'network' }, 'once'))
  await assert.rejects(api.respond(host, job, { ...legacy, choices: [] }, 'once'))
})
test('returning a reply appends a visible draft, never sends or replaces user input', async () => {
  const { host } = harness()
  const drafts = []
  host.composer = {
    insertText: (...args) => {
      drafts.push(args)
      return true
    },
  }
  await api.draft(host, job, job, 'worker reply', () => true)
  assert.equal(drafts[0][0], job.stored)
  assert.ok(drafts[0][1].includes('worker reply'))
  assert.equal(drafts[0][2].mode, 'block')
  await assert.rejects(api.draft(host, job, job, 'another reply', () => false))
  assert.equal(drafts.length, 1)
})
test('status preserves the complete reply for the quoted draft, including whitespace', async () => {
  const text = `  ${'a'.repeat(399)}🌿\nImportant last line.\n`
  const { host } = harness({ 'session.history': { messages: [{ role: 'assistant', text }] } })
  let draft
  host.composer = {
    insertText: (_, message) => {
      draft = message
      return true
    },
  }
  const result = await api.status(host, accepted)
  assert.equal(result.reply, text)
  await api.draft(host, job, accepted, result.reply, () => true)
  assert.ok(draft.endsWith(JSON.stringify(text)))
})
test('preview marks only shortened replies and keeps the 400th code point intact', () => {
  const exact = 'a'.repeat(399) + '🌿'
  assert.equal(api.preview(exact), exact)
  assert.equal(api.preview(exact + 'More'), exact + '… [shortened]')
})
test('a stale card cannot override a decision in another window', async () => {
  const { host, calls } = harness({ 'approval.pending': { approvals: [] } })
  await assert.rejects(api.respond(host, job, approval, 'deny'))
  assert.ok(!calls.some((c) => c.method === 'approval.respond'))
})


test('canonical one-time decisions require the exact resolved prompt id and do not retry an uncertain reply',async()=>{
  const exact={status:'resolved',prompt_id:approval.request_id}
  for(const answer of [exact,{...exact,prompt_id:'other'},{...exact,status:'already_resolved'},{status:'resolved'},{resolved:1,prompt_id:'other'}]){
    const {host,calls}=harness({'approval.respond':answer})
    const response=api.respond(host,accepted,approval,'deny')
    if(answer===exact)assert.equal(await response,true)
    else await assert.rejects(response,/confirmed/)
    assert.equal(calls.filter(c=>c.method==='approval.respond').length,1)
  }
})

test('a linked approval cannot authorize a manual turn in the same worker chat',async()=>{
  const worker={...accepted,stored:'local-id',id:'local-id',protocol:2,key:'key',turn:1}
  const parent={...accepted,stored:'local-other'}
  const reference={stored:worker.stored,install:worker.install,profile:'design',admission:'a'}
  const stamp={session_id:worker.stored,stored_session_id:worker.stored,execution_generation:8,info:{profile_name:'design'}}
  const active={status:'started',ref:{session_id:worker.stored},admission_id:'a',execution_generation:8}
  const prompt={kind:'approval',prompt_id:approval.request_id,command:approval.command,choices:approval.choices,execution_generation:8}
  const local={runs_on:'local',boundary:{host:'tool_host',availability:'verified',mounts:{scope:'host'},network:{policy:'unrestricted'}}}
  for(const [delta,change,valid] of [[{},{},false],[{},local,true],[{},{...local,runs_on:'device'},false],
    [{},{...local,boundary:{...local.boundary,host:'device'}},false],[{},{...local,file_diff:{}},false],[{execution_generation:9},{},false],[{status:'terminal'},{},false],
    [{admission_id:'b'},{},false],[{},{execution_generation:7},false],[{},{prompt_id:'other'},false],[{},{jobs:['other']},false]]){
    const {host,calls}=harness({'plugin.hermes-linked-work.control_ref':reference,'prompt.receipt':{...active,...delta},
      'session.resume':{...stamp,prompts:[{...prompt,...change}]},'approval.respond':{status:'resolved',prompt_id:approval.request_id}})
    const operation=api.respond(host,worker,approval,'once',8000,parent)
    if(valid)assert.equal(await operation,true)
    else await assert.rejects(operation)
    assert.equal(calls.filter(c=>c.method==='approval.respond').length,valid?1:0)
  }
  const {host}=harness({'plugin.hermes-linked-work.control_ref':reference,'prompt.receipt':active,
    'session.resume':{...stamp,prompts:[{...prompt,...local}]},'approval.respond':{resolved:1}})
  await assert.rejects(api.respond(host,worker,approval,'once',8000,parent),/not confirmed/)
})

test('manual fallback never submits a brief after the review is revoked',async()=>{
  let allowed=true
  const {host,calls}=harness({'session.title':()=>{allowed=false;return {}}})
  const receipt=await api.start(host,job,{title:'Check',task:'Only this'},()=>allowed)
  assert.equal(receipt.stored,'saved')
  assert(!calls.some(c=>c.method==='prompt.submit'));assert.notEqual(receipt.state,'accepted')
})
