import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
const links = existsSync(new URL('../src/links.mjs', import.meta.url)) ? await import('../src/links.mjs') : {}
const origin = { connectionId: 'west', profile: 'owner' }
const parent = { route: origin, stored: 'parent', install: 'A' }
const job = { route: { connectionId: 'east', profile: 'render' }, stored: 'worker', install: 'B' }
const example = { parent, jobs: [job] }
test('parent lookup requires the exact source, profile and stored id', () => {
  assert.equal(typeof links.parentOf, 'function', 'missing relationship lookup')
  assert.deepEqual(links.parentOf([example], job.route, 'worker'), parent)
  assert.equal(links.parentOf([example], origin, 'worker'), undefined)
  assert.equal(links.parentOf([example], { ...job.route, profile: 'other' }, 'worker'), undefined)
  assert.equal(
    links.parentOf([example, { ...example, parent: { ...parent, stored: 'other' } }], job.route, 'worker'),
    undefined
  )
})
test('a repeated directive ID cannot pass off an old thread as a different assignment', async () => {
  const original = [{ machine: 'Studio', task: 'Check package' }]
  const digest = await links.fingerprint(original)
  assert.equal(digest, await links.fingerprint(structuredClone(original)))
  assert.notEqual(digest, await links.fingerprint([{ ...original[0], machine: 'Lab' }]))
  assert.notEqual(digest, await links.fingerprint([{ ...original[0], task: 'Other' }]))
})
test('seal a local request before sending, never save a task, never run it twice', async () => {
  const storage = new Map(),
    first = links.book(storage),
    second = links.book(storage)
  const key = links.batchKey(origin, 'parent', 'a')
  assert.equal(first.reserve(key, parent), true)
  assert.equal(first.reserve(key, parent), false)
  assert.equal(second.reserve(key, parent), false)
  first.finish(key, [
    { ...job, task: 'should not persist', reply: 'not stored', state: 'accepted', id: 'live' },
  ])
  assert.equal(JSON.stringify([...storage]).includes('should not persist'), false)
  assert.equal(JSON.stringify([...storage]).includes('not stored'), false)
  assert.equal(links.book(storage).all()[key].jobs[0].stored, 'worker')
  assert.equal(links.book({ get: () => ({}), set: () => false }).reserve(key, parent), false)
})

const laptop = {install:'A',route:{...origin,targetProfile:'main',mode:'local'}}
const studio = {install:'B',route:{...job.route,targetProfile:'tester',mode:'remote'}}
const complete = {origin:laptop,parent_install:'A',parent:'local-first',install:'B',profile:'tester',
  stored:'local-check',state:'delivered',title:'Private title',result:{files:['draft.md']}}
const pair = {parent:{connectionId:'west',profile:'owner',targetProfile:'main',installId:'A',sessionId:'local-first'},
  child:{connectionId:'east',profile:'render',targetProfile:'tester',installId:'B',sessionId:'local-check'}}
const show = (rows,targets=[laptop,studio],allows=()=>true,local=[]) =>
  links.sidebarLinks(rows,local,targets,allows)

test('sidebar projects only scoped IDs, including completed jobs, not user content or duplicate turns',()=>{
  assert.equal(typeof links.sidebarLinks,'function','missing sidebar projection')
  assert.deepEqual(show([complete,{...complete,turn:2}]),[pair])
  const second={...complete,stored:'local-two',state:'running'}
  assert.deepEqual(show([complete,second]),[pair,{...pair,child:{...pair.child,sessionId:second.stored}}])
  const renamed={...studio,route:{...studio.route,connectionId:'other',profile:'new'}}
  assert.deepEqual(show([complete],[laptop,renamed]),[{...pair,child:{...pair.child,connectionId:'other',profile:'new'}}])
})

test('unknown, revoked, self, offline or ambiguous ownership never claims a row',()=>{
  for(const patch of [{parent_install:'B'},{stored:undefined},{stored:'not a session'},{offline:true},{state:'blocked'},
    {profile:'render'},{install:'A',profile:'main',stored:complete.parent}])assert.deepEqual(show([{...complete,...patch}]),[])
  assert.deepEqual(show([complete, {...complete,parent:'local-other'}]),[])
  assert.deepEqual(show([complete],[laptop,studio,studio]),[])
  assert.deepEqual(show([complete],[laptop,{...studio,install:'replacement'}]),[])
  for(const deny of ['A','B'])assert.deepEqual(show([complete],undefined,i=>i!==deny),[])
})

test('manual receipts are pinned to their original route and need an accepted launch',()=>{
  const local={parent:{...laptop,stored:complete.parent},jobs:[{...studio,stored:complete.stored,state:'accepted'}]}
  assert.deepEqual(show([],undefined,undefined,[local]),[pair])
  assert.deepEqual(show([],[laptop,{...studio,route:{...studio.route,connectionId:'other'}}],undefined,[local]),[])
  local.jobs[0].state='unknown'
  assert.deepEqual(show([],undefined,undefined,[local]),[])
})
