import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
const core = existsSync(new URL('../src/core.mjs', import.meta.url)) ? await import('../src/core.mjs') : {}
const agent = {
  connectionLabel: 'Studio',
  connectionId: 'west',
  profile: 'public',
  targetProfile: 'artist',
  connectionKind: 'remote',
}
const available = (agents) => ({
  agents,
  sources: [...new Set(agents.map((a) => a.connectionId))].map((connectionId) => ({
    connectionId,
    reachable: true,
  })),
})
const find = (agents, profile) => core.options(available(agents), { machine: 'Studio', profile })

test('unique machine and target resolve the mapped profile', () => {
  assert.equal(typeof core.options, 'function', 'missing route resolver')
  assert.deepEqual(find([agent], 'artist'), [
    { connectionId: 'west', profile: 'public', targetProfile: 'artist', mode: 'remote' },
  ])
  assert.deepEqual(find([agent], 'missing'), [])
})
test('an ambiguous machine, alias collision or unreachable target cannot fall through to another account', () => {
  assert.deepEqual(find([agent, { ...agent, connectionId: 'east' }]), [])
  assert.deepEqual(find([agent, { ...agent, profile: 'alternate' }]), [])
  assert.deepEqual(find([{ ...agent, reachable: false }]), [])
  assert.deepEqual(
    core.options(
      { agents: [agent], sources: [{ connectionId: 'west', reachable: false }] },
      { machine: 'Studio' }
    ),
    []
  )
})
test('an unnamed device is a picker, not an implicit choice of the only connected device',()=>{
  const [offer]=core.plan({id:'pick',profile1:'default',task1:'Reply READY.'})
  assert.equal(offer.machine,undefined)
  assert.deepEqual(core.options(available([agent]),offer),[])
  assert.equal(core.plan({id:'pick',machine1:' ',task1:'Reply READY.'}),null)
})

test('match a user-supplied host against a unique account label without guessing across accounts',()=>{
  const login={...agent,connectionLabel:'operator@studio'}
  assert.equal(find([login],'artist')[0]?.connectionId,'west')
  assert.equal(core.options(available([agent]),{machine:'operator@Studio'})[0]?.connectionId,'west')
  assert.deepEqual(find([login,{...login,connectionId:'east',connectionLabel:'other@studio'}]),[])
  assert.deepEqual(core.options(available([login]),{machine:'other@studio'}),[])
  assert.deepEqual(find([{...login,connectionLabel:'https://operator@studio'}]),[])
  assert.deepEqual(find([{...login,connectionLabel:'studio-backup'}]),[])
})

test('a stale choice never silently becomes the last available profile', () => {
  const two = find([agent, { ...agent, profile: 'default', targetProfile: 'default' }])
  assert.equal(core.choose(two), undefined)
  assert.equal(core.choose(two, 'artist').profile, 'public')
  assert.equal(core.choose(two.slice(0, 1), 'default'), undefined)
})
test('reject malformed offers instead of launching a subset', () => {
  const offer = { id: 'batch', machine1: 'Studio', task1: 'Check the layout' }
  assert.equal(core.plan(offer).length, 1)
  for (const extra of [
    { machine3: 'Another', task3: 'Do more' },
    { machine2: 'X' },
    { task1: '  ' },
    { task1: 'a\u202eb' },
    { id: '../oops' },
    { task1: 'a'.repeat(530) },
    { yolo: 'true' },
  ])
    assert.equal(core.plan({ ...offer, ...extra }), null)
})


test('brief validation accepts nonbreaking spaces and counts codepoints without splitting titles',()=>{
  const item={id:'go',machine1:'Studio',task1:'工\u3000場'}
  assert.ok(core.plan(item))
  const unicode='b'.repeat(59)+'🚀'
  assert.equal(core.plan({...item,task1:unicode})?.[0].title,unicode)
  for(const s of ['a\n','a\u061cb','a\ud800','a\u2061b','a\u2029b'])assert.equal(core.plan({...item,task1:s}),null)
})
