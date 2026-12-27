import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { plan } from '../src/core.mjs'

test('the coordinator guide produces a supported proposal, leaving the first profile open', () => {
  const file = new URL('../skills/linked-work/SKILL.md', import.meta.url)
  assert.ok(existsSync(file), 'missing guide')
  const guide = readFileSync(file, 'utf8')
  const desc = guide.match(/^description: (.+)$/m)[1]
  assert.ok(desc.length <= 60 && desc.endsWith('.'))
  const card = guide.match(/^::linked-work\{([^{}\n]+)\}$/m)[1]
  const attrs = Object.fromEntries([...card.matchAll(/([\w]+)="([^"]*)"/g)].map(([, k, v]) => [k, v]))
  const rows = plan(attrs)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].profile, undefined)
  assert.ok(rows[1].profile)
})


test('agent instructions use reviewed proposals, describe file review, and do not invent short task or time limits',()=>{
  const guide=readFileSync(new URL('../skills/linked-work/SKILL.md',import.meta.url),'utf8')
  const version=readFileSync(new URL('../plugin.yaml',import.meta.url),'utf8').match(/^version: (.+)$/m)[1]
  assert.equal(guide.match(/^version: (.+)$/m)[1],version)
  assert.doesNotMatch(guide,/one to four|three follow-ups|24 hours/i)
  for(const field of ['devices','propose','linked_worker','follow_up','status','stop','provider','upstream','context','reasoning','project'])
    assert.ok(guide.includes(field),field)
  assert.match(guide,/not applied/i)
})
