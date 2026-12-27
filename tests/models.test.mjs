import test from 'node:test'
import assert from 'node:assert/strict'
import { plan } from '../src/core.mjs'
import { modelsFor, resolvePick, checkPick, launchOptions, routeLabel } from '../src/models.mjs'

const options={model:'claude/opus',provider:'hub',providers:[
  {slug:'hub',name:'AI Gateway',aliases:['AI Hub'],models:['claude/opus','venice/opus','codex/gpt-6.3-astra','codex/gpt-6.3-astra-900k'],
    capabilities:{'claude/opus':{reasoning:true,reasoning_efforts:['medium','high']},'venice/opus':{reasoning:false},'codex/gpt-6.3-astra-900k':{reasoning:true,context_window:872000}}},
  {slug:'direct',name:'Direct',models:['opus']},
  {slug:'inactive',authenticated:false,models:['ignore-me']},
]}

test('numbered or stored proposals are inert; more than four jobs and typed preferences are allowed',()=>{
  const request={id:'review',model1:'Opus',provider1:'AI Hub',upstream1:'Claude Code',reasoning1:'high',context2:'extended'}
  for(let i=1;i<=12;i++){
    request['machine'+i]='East';request['task'+i]='Check '+i
  }
  const items=plan(request)
  assert.equal(items.length,12);assert.equal(items[0].upstream,'Claude Code');assert.equal(items[1].context,'extended')
  assert.equal(plan({...request,provider0:'invalid'}),null)
  assert.equal(plan({...request,context2:'disabled-guardrails'}),null)
  assert.equal(plan({...request,url2:'https://example.org'}),null)
})

test('match actual route slugs, never guess an ambiguous model or a hidden upstream',()=>{
  const catalog=modelsFor(options)
  assert.deepEqual(resolvePick(catalog,{}).pick,{})
  assert.equal(resolvePick(catalog,{model:'Opus'}).state,'choose')
  assert.equal(resolvePick(catalog,{provider:'AI Gateway',model:'Opus'}).state,'choose')
  const chosen=resolvePick(catalog,{provider:'AI Hub',upstream:'Claude Code',model:'Opus',reasoning:'high'})
  assert.deepEqual(chosen.pick,{model:'claude/opus',provider:'hub',reasoning:'high'})
  assert.equal(resolvePick(catalog,{model:'Opus',upstream:'Venice'}).pick.model,'venice/opus')
  for(const name of ['ignore-me','not-listed'])assert.equal(resolvePick(catalog,{model:name}).state,'unavailable')
  assert.equal(resolvePick(catalog,{provider:'direct',upstream:'venice',model:'opus'}).state,'unavailable')
  assert.equal(resolvePick(catalog,{provider:'hub',model:'venice/opus',reasoning:'high'}).state,'unavailable')
  assert.equal(resolvePick(catalog,{model:'claude/opus',reasoning:'max'}).state,'unavailable')
  assert.ok(!JSON.stringify(catalog).includes('api_url'))
})

test('large context selects a real published variant only; no generic suffix added',()=>{
  const c=modelsFor(options)
  const short=resolvePick(c,{upstream:'codex',model:'6.3 Astra'}).pick
  assert.equal(short.model,'codex/gpt-6.3-astra')
  const pick=resolvePick(c,{upstream:'codex',model:'6.3 Astra',context:'extended',reasoning:'high'}).pick
  assert.equal(pick.model,'codex/gpt-6.3-astra-900k')
  assert.equal(resolvePick(c,{model:'opus',context:'extended'}).state,'unavailable')
  const extra={foo:'bar',api_key:Symbol('sensitive')}
  assert.deepEqual(launchOptions({...pick,...extra}),launchOptions(pick))
  assert.match(routeLabel(pick),/900k/)
  const info={model:pick.model,provider:'hub',reasoning_effort:'high'}
  checkPick({info},pick)
  for(const delta of [{model:short.model},{provider:'direct'},{reasoning_effort:'low'}])
    assert.throws(()=>checkPick({info:{...info,...delta}},pick))
  assert.throws(()=>checkPick({info:{}},pick))
})


test('resolve common hub labels only if unique, and never cross vendor routes for an exact match',()=>{
  const hub={slug:'hub',name:'AI Gateway',models:['venice/anthropic/claude-opus-5.6','claude-code/claude-opus-5.6','codex/gpt-6.3-astra','codex/gpt-6.3-astra-900k']}
  const catalog=modelsFor({providers:[hub]})
  const req={provider:'AI hub',upstream:'Venice',model:'Opus 5.6'}
  assert.equal(resolvePick(catalog,req).pick?.model,'venice/anthropic/claude-opus-5.6')
  assert.equal(resolvePick(catalog,{...req,provider:'CLI Proxy',upstream:'Claude Code'}).pick.model,'claude-code/claude-opus-5.6')
  assert.equal(resolvePick(catalog,{model:'Codex 6.3 Astra'}).pick?.model,'codex/gpt-6.3-astra')
  assert.equal(resolvePick(catalog,{model:'vendor/opus',provider:'AI Gateway'}).state,'unavailable')
  const two=modelsFor({providers:[hub,{...hub,slug:'gateway-2',name:'CLI Proxy'}]})
  assert.equal(resolvePick(two,req).state,'choose')
  assert.equal(resolvePick(two,{...req,provider:'CLI Proxy'}).pick.provider,'gateway-2')
  assert.equal(resolvePick(catalog,{...req,model:'venice/anthropic/claude-opus-5.6',upstream:'Claude Code'}).state,'unavailable')
})

test('matching provider and model must not allow an unverified profile or nonlocal project folder',()=>{
  const info={model:'m',provider:'x',cwd:'/some-project'}
  assert.throws(()=>checkPick({info},{},info.cwd))
  assert.equal(checkPick({info:{...info,terminal_backend:'local'}},{},info.cwd).model,'m')
  assert.throws(()=>checkPick({info:{...info,terminal_backend:'docker'}},{},info.cwd))
})


test('show no private provider URLs, avoid implicit route changes and use the exact effort when offered',()=>{
  const rows=modelsFor({providers:[{name:'https://example.invalid/path',slug:'hub',aliases:['https://example.invalid/alias'],models:['m','m-900k','https://example.invalid/bad']},
    {slug:'https://example.invalid/provider',name:'Not a slug',models:['x']}]})
  assert.doesNotMatch(JSON.stringify(rows),/https:/)
  assert.equal(rows[0].name,'hub')
  const catalog=modelsFor(options)
  assert.equal(resolvePick(catalog,{model:'6.3 Astra',reasoning:'impossible'}).state,'unavailable')
  assert.equal(resolvePick(catalog,{model:'6.3 Astra',context:'extended',reasoning:'high'}).pick.model,'codex/gpt-6.3-astra-900k')
  assert.equal(resolvePick(catalog,{model:'codex/gpt-6.3-astra-900k',context:'standard'}).state,'unavailable')
  assert.deepEqual(checkPick({info:{model:'m',provider:'hub',reasoning_effort_wire:'high'}},{model:'m',provider:'hub',reasoning:'high'}),
    {model:'m',provider:'hub',reasoning:'high'})
})


test('manual choices and a return to profile default show exactly what Start will use',async()=>{
  const { chosenRoute,pickKey }=await import('../src/models.mjs')
  const catalog=modelsFor(options)
  const item={provider:'hub',model:'Opus',upstream:'Claude Code',reasoning:'high'}
  assert.equal(typeof chosenRoute,'function')
  assert.deepEqual(chosenRoute(catalog,{defaulted:true},item).pick,{})
  assert.equal(chosenRoute(catalog,{defaulted:true},item).row,undefined)
  const manual=pickKey(catalog[0])
  assert.equal(chosenRoute(catalog,{manual},item).pick.reasoning,'high')
  assert.equal(chosenRoute(catalog,{manual,effort:''},item).pick.reasoning,undefined)
  assert.equal(chosenRoute(catalog,{manual,effort:'impossible'},item).pick,undefined)
  assert.equal(chosenRoute(catalog.slice(1),{manual},item).pick,undefined)
  assert.equal(chosenRoute(catalog,{manual:pickKey(catalog[1])},item).pick,undefined)
})
