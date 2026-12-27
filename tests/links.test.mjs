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
