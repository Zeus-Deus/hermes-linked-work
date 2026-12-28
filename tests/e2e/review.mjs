// Exercise the real compiled component and the host's exact React/Query versions.
import { createRequire,registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import path from 'node:path'
import {readFileSync,realpathSync} from 'node:fs'
// A controlled component test, not a substitute for the two real Desktop clients.
const {HERMES_CHECKOUT:stock,TEST_PYTHON:python}=process.env
assert(stock && python,'Set HERMES_CHECKOUT and TEST_PYTHON in a disposable workspace')
const src=path.resolve(process.env.TEST_PACKAGE || path.join(import.meta.dirname,'../..'))
assert.equal(realpathSync(src),src)
execFileSync(python,['-IB',path.join(import.meta.dirname,'../../scripts/package.py'),'--check-runtime',src])
const load=createRequire(path.join(stock,'apps/desktop/package.json'))
const {JSDOM}=load('jsdom'),dom=new JSDOM('<!doctype html><body></body>',{url:'https://test.invalid/'})
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,Node:dom.window.Node,MutationObserver:dom.window.MutationObserver})
const React=load('react'),{render,fireEvent,waitFor,act,cleanup}=load('@testing-library/react')
const {QueryClient,QueryClientProvider,useQuery}=load('@tanstack/react-query')
const h=React.createElement, atom=v=>{const listeners=new Set();return {get:()=>v,set:n=>{v=n;for(const f of listeners)f()},subscribe:f=>{listeners.add(f);return()=>listeners.delete(f)}}}
const useValue=a=>React.useSyncExternalStore(a.subscribe,a.get)
const fleet={sources:[{label:'Laptop',connectionId:'c1',installId:'origin',reachable:true},{label:'Studio',connectionId:'c2',installId:'dest',reachable:true}],agents:[
  {profile:'laptop/main',targetProfile:'default',connectionId:'c1',connectionLabel:'Laptop',connectionKind:'remote'},
  {profile:'studio/main',targetProfile:'default',connectionId:'c2',connectionLabel:'Studio',connectionKind:'remote'},
  {profile:'studio/test',targetProfile:'tester',connectionId:'c2',connectionLabel:'Studio',connectionKind:'remote'}]}
const state={focusedStoredSessionId:atom('local-stable'),focusedSessionOwner:atom({connectionId:'c1',profile:'laptop/main'})}
const calls=[],ticks=[],disposals=[],contributions=new Map(),denials=new Map()
let outage=true,failedCatalog=false,failedBatch=false,failedPolicy=false,failedOrigin=false
let pendingOrigin,emptyWorkers=false
const host={state,agents:async()=>structuredClone(fleet),requestProfile:async (route,m,p)=>{
 const install=fleet.sources.find(f=>f.connectionId===route.connectionId).installId
 const profile=route.targetProfile
 calls.push({install,m,profile,change:p.change})
 if(m==='profiles.list')return {install_id:install}
 if(m==='plugins.manage'){
  assert.equal(p.action,'list')
  if(emptyWorkers && install!=='origin')return {plugins:[]}
  if(outage && profile==='tester')throw Error('test cold boot')
  if(failedOrigin && install==='origin')throw Error('origin probe unavailable')
  return {plugins:[{name:'hermes-linked-work',key:'hermes-linked-work',version:'0.7.0',status:'enabled'}]}
 }
 if(m.endsWith('.capabilities'))return {install,profile,available:true,protocol:2,relay:true,workspace:1}
 if(m.endsWith('.policy')){
  if(failedPolicy && (p.change?install==='origin':profile==='tester'))throw Error('policy unavailable')
  const receiver=JSON.stringify([install,profile])
  if(p.change)denials.set(receiver,p.change.blocked?[[p.change.install,'*']]:[])
  return {enabled:true,excluded:denials.get(receiver) || []}
 }
 if(m.endsWith('.batch') && failedBatch)throw Error('brief read unavailable')
 if(m.endsWith('.batch') && pendingOrigin)await pendingOrigin.promise
 if(m.endsWith('.index') && install==='origin' && !p.active)return {jobs:[{protocol:2,key:'previous',parent_install:'origin',
   parent:'local-earlier',stored:'local-check',profile:'tester',install:'dest',state:'delivered',title:'Private title'}],more:false}
 if(m.endsWith('.batch') || m.endsWith('.index'))return {jobs:[],more:false}
 if(m==='model.options' && failedCatalog)throw Error('catalog unavailable')
 if(m==='model.options')return {providers:[{slug:'mock',models:['codex/gpt-6.3-astra-900k','venice/opus'],capabilities:{'codex/gpt-6.3-astra-900k':{reasoning_efforts:['high']}}}]}
 throw Error('unexpected RPC '+m)
}}
const Switch=({checked,onCheckedChange,...props})=>h('input',{...props,type:'checkbox',role:'switch',checked,onChange:()=>onCheckedChange(!checked)})
globalThis.sdk={host,useQuery,atom,useValue,Button:({variant,size,...props})=>h('button',props),Checkbox:()=>null,Switch,Input:'input',Codicon:()=>null,AgentOrb:()=>null}
const client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}})
const linkKey=['hermes-linked-work','session-links','v1']
globalThis.sdk.queryClient=client
const sdk='export const {host,useQuery,atom,useValue,Button,Checkbox,Switch,Input,Codicon,AgentOrb,queryClient}=globalThis.sdk;export const Popover=({open,children})=>open?children:children[0],PopoverTrigger=({children})=>children,PopoverContent=({children})=>children,STATUSBAR_AREAS={right:"statusBar.right"},SESSION_LINKS_AREA="sessionList.links",COMPOSER_AREAS={top:"composer.top"},TRANSCRIPT_DIRECTIVE_AREA="directives",SESSION_ROW_AREAS={},PALETTE_AREA="palette",APPROVAL_RESPOND_TIMEOUT_MS=14000;'
const reactURL=pathToFileURL(load.resolve('react')).href
const hooks=registerHooks({resolve(id,context,next){
 if(id==='@hermes/plugin-sdk')return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(sdk)}
 if(id==='react')return {shortCircuit:true,url:reactURL}
 return next(id,context)
}})
const source=readFileSync(src+'/plugin.js','utf8')
assert(source.startsWith('// Generated by node build.mjs.'))
const plugin=(await import(pathToFileURL(src+'/plugin.js'))).default
const ctx={storage:new Map(),setInterval:(fn,delay)=>ticks.push([fn,delay]),onDispose:fn=>disposals.push(fn),
  register:row=>contributions.set(row.id,row),registerSettingsPage:row=>contributions.set('settings',row)}
const proposal={id:'go',machine1:'Studio',task1:'Check the archive.',model1:'6.3 Astra',upstream1:'Codex',reasoning1:'high',context1:'extended'}
try {
 plugin.register(ctx)
 const links=[...contributions.values()].find(c=>c.area==='sessionList.links')?.data.links
 assert(links,'Desktop link provider was not registered')
 const mount=attrs=>h(QueryClientProvider,{client},contributions.get('plan').data.render({attrs,sessionId:'local-stable'}))
 const screen=render(mount(proposal)),selector=()=>screen.getByLabelText('Profile · Studio')
 const button=()=>screen.getByRole('button',{name:'Start thread'})
 await waitFor(()=>assert.equal(selector().value,''))
 fireEvent.change(selector(),{target:{value:'tester'}})
 await screen.findByText(/900k.*high/);assert(button().disabled)
 assert.match(screen.container.textContent,/Cannot check this profile/)
 const tick=ticks.find(([,delay])=>delay===20000)[0]
 outage=false
 await act(async()=>{tick()})
 await waitFor(()=>assert(!screen.container.textContent.includes('Cannot check this profile')))
 await waitFor(()=>assert.equal(selector().value,'tester','A recovered receiver must keep the original selection'),{timeout:800})
 await waitFor(()=>assert(!button().disabled));console.log('Recovered original profile and requested model after transient outage.')
 await act(async()=>{ticks.find(([,delay])=>delay===3500)[0]()})
 await waitFor(()=>assert.equal(links.get().length,1))
 // A late Activity mount must still work after an unobserved cache entry expires.
 client.removeQueries({queryKey:linkKey,exact:true})
 function Activity(){
   const {data}=useQuery({queryKey:linkKey,enabled:false,queryFn:()=>[]})
   return h('output',null,JSON.stringify(data))
 }
 const view=render(h(QueryClientProvider,{client},h(Activity)))
 await waitFor(()=>assert.equal(view.container.textContent,JSON.stringify(links.get())))
 assert.equal(links.get()[0].child.profile,'studio/test')
 assert(!view.container.textContent.includes('Private title'))
 assert.equal(calls.filter(c=>c.m==='prompt.submit').length,0)
 // Invalidate the inventory, holding the requested route unavailable this time.
 failedCatalog=true
 fleet.agents.push({...fleet.agents[2],profile:'studio/sound',targetProfile:'sound'})
 await act(async()=>{tick()})
 const retry=await screen.findByRole('button',{name:'Retry model lookup'})
 assert.equal(selector().value,'tester')
 assert(button().disabled,'A previous catalog cannot enable Start after the new lookup failed')
 failedCatalog=false;fireEvent.click(retry)
 await screen.findByText(/900k.*high/);await waitFor(()=>assert(!button().disabled))
 // A failed parent read must pause launch, not forget the review or send again.
 failedBatch=true
 await act(async()=>{await client.invalidateQueries({queryKey:['hermes-linked-work','batch']})})
 const tryAgain=await screen.findByRole('button',{name:'Try again'})
 assert(!screen.queryByRole('button',{name:'Start thread'}) || button().disabled)
 failedBatch=false;fireEvent.click(tryAgain)
 await waitFor(()=>assert(!screen.queryByRole('button',{name:'Try again'})))
 assert.equal(selector().value,'tester','A failed parent read must not discard the selected worker')
 await waitFor(()=>assert(!button().disabled))
 // Distinguish an unavailable origin probe from an identity change. A manual
 // choice is a draft, not permission to start with a stale destination.
 fireEvent.click(screen.getByRole('button',{name:/^Change model ·/}))
 const model=()=>screen.getByRole('combobox',{name:/^Model ·/})
 const override=JSON.stringify(['mock','venice/opus'])
 fireEvent.change(model(),{target:{value:override}})
 assert.equal(model().value,override)
 failedOrigin=true;fleet.agents.pop()
 await act(async()=>{tick()})
 await screen.findByText(/Cannot check this profile/)
 assert(!screen.queryByRole('button',{name:'Start thread'}))
 const reads=calls.filter(c=>c.m.endsWith('.batch')).length
 pendingOrigin=Promise.withResolvers();failedOrigin=false
 await act(async()=>{tick()})
 await waitFor(()=>assert(calls.filter(c=>c.m.endsWith('.batch')).length>reads,'Origin recovery needs a fresh read'))
 assert(!screen.queryByRole('button',{name:'Start thread'}) || button().disabled,'The old read cannot authorize a launch')
 await act(async()=>{pendingOrigin.resolve();pendingOrigin=null})
 await screen.findByRole('button',{name:'Start thread'})
 assert.equal(selector().value,'tester','A transient origin probe discarded the selected worker')
 await waitFor(()=>assert.equal(model().value,override))
 await waitFor(()=>assert(!button().disabled))
 fireEvent.change(model(),{target:{value:'default'}})
 assert.equal(model().value,'default');assert(!button().disabled)
 fleet.sources[1].installId='replaced'
 await act(async()=>{tick()})
 await waitFor(()=>assert(calls.some(c=>c.install==='replaced' && c.m.endsWith('.policy'))))
 await waitFor(()=>assert.equal(selector().value,'','An installation substitution must reset the review'))
 assert(button().disabled)
 fireEvent.change(selector(),{target:{value:'tester'}});await waitFor(()=>assert(!button().disabled))
 screen.rerender(mount({...proposal,task1:'A different task.'}))
 await screen.findByText('A different task.',{selector:'div'})
 assert.equal(selector().value,'','A different task must not inherit the previous choice')
 assert.equal(calls.filter(c=>c.m==='prompt.submit').length,0)
 // A single eligible route is preselected, but cannot follow a label to a new machine.
 screen.rerender(mount({...proposal,profile1:'tester',title1:'Single target'}))
 await screen.findByText('Single target');await waitFor(()=>assert(!button().disabled))
 assert.equal(selector().value,'tester')
 fleet.sources[1].installId='third'
 await act(async()=>{tick()})
 await waitFor(()=>assert(calls.some(c=>c.install==='third' && c.m.endsWith('.policy'))))
 await waitFor(()=>assert.equal(selector().value,''))
 assert(button().disabled)
 assert(!calls.some(c=>c.m==='prompt.submit' || c.m.endsWith('.begin') || c.m==='session.create'))
 console.log('Verified review recovery, failed catalog, replacement installs, changed task and no submissions.')
 // No model-visible roster is needed to pick a connected profile locally.
 for(const attrs of [{},{machine1:'Unknown'},{machine1:'Studio',profile1:'unknown'}]){
   screen.rerender(mount({id:'select',title1:'Choose destination',task1:'Reply READY.',...attrs}))
   const picker=await screen.findByLabelText('Device and profile · Choose destination')
   assert.equal(picker.value,'');assert(button().disabled)
   const option=[...picker.options].find(o=>o.textContent==='Studio · default')
   assert(option && !option.disabled)
   fireEvent.change(picker,{target:{value:option.value}})
   await waitFor(()=>assert(!button().disabled))
   assert.equal(picker.selectedOptions[0].textContent,'Studio · default')
 }
 assert(!calls.some(c=>c.m==='prompt.submit' || c.m.endsWith('.begin') || c.m==='session.create'))
 console.log('PASS missing or unmatched destination opens a local picker, never launches.')
 // A text-only worker can start immediately. File setup must never select
 // unrelated siblings merely because they are connected to the same gateway.
 emptyWorkers=true;fleet.sources[1].installId='bare'
 await act(async()=>{tick()})
 screen.rerender(mount({id:'quick',machine1:'Studio',profile1:'tester',task1:'Reply READY.'}))
 await screen.findByText(/Worker only/);await waitFor(()=>assert(!button().disabled))
 assert(!screen.queryByRole('region',{name:'Linked Work setup'}))
 const footer=contributions.get('footer')
 assert.equal(footer?.area,'statusBar.right','Linked Work belongs in the right footer group')
 assert.equal(footer.data.toggleLabel,'Linked Work')
 assert(![...contributions.values()].some(c=>c.area==='composer.top'))
 const notice=render(h(footer.data.render))
 const status=notice.getByRole('button',{name:/Linked Work:/})
 assert.equal(status.dataset.tone,'review')
 assert.equal(notice.container.textContent,'','No permanent footer text or expanded setup')
 fireEvent.click(status)
 await notice.findByRole('button',{name:'Open settings'})
 assert(!notice.queryByRole('region',{name:'Linked Work setup'}))
 fireEvent.click(status);notice.unmount()
 // Manual batches have client receipts without a corresponding gateway job.
 const original=state.focusedSessionOwner.get(),opened=[]
 host.openSession=async(sid,opts)=>opened.push([sid,opts.profile])
 const route={connectionId:'c1',profile:'laptop/main',targetProfile:'default',mode:'remote'}
 const worker={connectionId:'c2',profile:'studio/test',targetProfile:'tester',mode:'remote'}
 ctx.storage.set('links-v1',{legacy:{parent:{stored:'local-old',install:'origin',route},
   jobs:[{stored:'local-manual',install:'bare',route:worker,state:'accepted'}]}})
 await act(async()=>{state.focusedSessionOwner.set(worker);state.focusedStoredSessionId.set('local-manual')})
 const legacy=render(h(footer.data.render))
 fireEvent.click(legacy.getByRole('button',{name:/Linked Work:/}))
 const back=legacy.queryByRole('button',{name:'Back to Laptop'})
 assert(back,'Manual receipts must offer the same Back action as the palette')
 fireEvent.click(back);await waitFor(()=>assert.deepEqual(opened,[['local-old','laptop/main']]))
 legacy.unmount();ctx.storage.delete('links-v1')
 await act(async()=>{state.focusedSessionOwner.set(original);state.focusedStoredSessionId.set('local-stable')})
 screen.rerender(mount({id:'files',machine1:'Studio',profile1:'tester',task1:'Review.',project1:'current'}))
 const setup=await screen.findByRole('region',{name:'Linked Work setup'})
 assert(setup.textContent.includes('Studio · tester'))
 assert(!setup.textContent.includes('Studio · default'),'Do not offer to install on a sibling')
 assert(button().disabled)
 assert(!calls.some(c=>c.m==='prompt.submit' || c.m.endsWith('.begin') || c.m==='session.create'))
 screen.rerender(h(QueryClientProvider,{client},contributions.get('settings').render()))
 const master=screen.queryByRole('switch',{name:'Automatically enable everywhere'})
 assert(master && !master.checked,'One opt-in switch should be visible without expanding settings')
 const disclosure=screen.getByText('Profiles and devices')
 assert.equal(disclosure.closest('details').open,false)
 // Hold one worker's inventory while the settings page is already mounted.
 const originalRequest=host.requestProfile,slow=Promise.withResolvers(),checking=Promise.withResolvers()
 const revision='d'.repeat(40),inspections=[]
 fleet.agents[0].connectionKind='local'
 host.requestProfile=async(route,m,p)=>{
   if(m==='plugins.manage' && p.action==='inspect'){
     inspections.push(route.profile)
     return {ok:true,agent:true,agent_name:'hermes-linked-work',sha:revision}
   }
   if(m==='plugins.manage' && p.action==='list' && route.targetProfile==='tester'){
     checking.resolve();await slow.promise
   }
   const result=await originalRequest(route,m,p)
   if(m==='plugins.manage' && p.action==='list' && route.connectionId==='c1')
     return {plugins:result.plugins.map(row=>({...row,installed_source:'https://example.org/linked.git',installed_sha:revision}))}
   return result
 }
 await act(async()=>{tick();await checking.promise})
 assert.match(disclosure.parentElement.textContent,/Checking/)
 assert(!master.disabled,'The switch should accept a click while profiles are being checked')
 fireEvent.click(master)
 assert(master.checked,'A single click must turn on the switch during a slow check')
 assert(!screen.queryByRole('region',{name:'Confirm automatic setup'}))
 assert(!screen.queryByRole('button',{name:'Enable everywhere'}))
 assert(!ctx.storage.get('everywhere-v1')?.digest)
 fireEvent.click(master);assert(!master.checked)
 await act(async()=>{slow.resolve()})
 await waitFor(()=>assert(!disclosure.parentElement.textContent.includes('Checking')))
 assert(!master.checked && !ctx.storage.get('everywhere-v1')?.digest)
 assert(!inspections.includes('laptop/main'),'Turning off during discovery cancels pending setup')
 host.requestProfile=originalRequest;fleet.agents[0].connectionKind='remote'
 await act(async()=>{tick()})
 console.log('PASS immediate switch during discovery, no popup, off cancels pending setup.')
 fireEvent.click(disclosure)
 assert.equal(disclosure.closest('details').open,true)
 fireEvent.click(screen.getByText('Advanced'))
 emptyWorkers=false;fleet.sources[1].installId='third'
 await act(async()=>{tick()})
 await waitFor(()=>assert(screen.container.textContent.includes('Studio · tester') && !screen.container.textContent.includes('Needs a package source')))
 console.log('PASS text without setup and project-only receiver scope.')
 const toggle=()=>screen.getByRole('switch',{name:'Use Studio'})
 // Block, then let one gateway miss the lift while a different one misses a read.
 fireEvent.click(toggle());await waitFor(()=>assert(!toggle().disabled && !toggle().checked))
 failedPolicy=true;fireEvent.click(toggle())
 await waitFor(()=>assert(!toggle().disabled))
 await screen.findByText('Permissions unconfirmed')
 assert.match(screen.container.textContent,/Could not confirm on Laptop/,'Another pending check must not hide a missed grant')
 const before=calls.filter(c=>c.change?.blocked===false)
 assert(before.some(c=>c.install==='origin'))
 assert.deepEqual(denials.get(JSON.stringify(['origin','default'])),[['third','*']])
 failedPolicy=false;fireEvent.click(screen.getByRole('button',{name:'Check now'}))
 await waitFor(()=>assert(!screen.queryByText('Permissions unconfirmed')))
 assert.equal(toggle().checked,false,'A missed grant must still be a restriction')
 assert.deepEqual(calls.filter(c=>c.change?.blocked===false),before)
 console.log('PASS independent policy failures visible; refresh does not grant access.')
 assert.deepEqual(links.get(),[]);assert.deepEqual(client.getQueryData(linkKey),[])
 console.log('PASS older work, late Activity mount, native grouping and replacement identity cleanup.')
 // Independent legacy case: this profile has never used the global switch.
 ctx.storage.delete('everywhere-v1')
 fleet.sources[0].label='Studio'
 fleet.agents[0].connectionLabel='Studio'
 ctx.storage.set('future-profiles-v1-origin',{id:'left',sha:'a'.repeat(40)})
 ctx.storage.set('future-profiles-v1-third',{id:'right',sha:'a'.repeat(40)})
 await act(async()=>{tick()})
 await waitFor(()=>assert.equal(screen.getAllByRole('switch',{name:/Use Studio · device [12]$/}).length,2))
 const revoke=screen.getByRole('button',{name:'Turn off auto-setup on Studio · device 2'})
 fireEvent.click(revoke)
 await waitFor(()=>assert(!screen.queryByRole('button',{name:'Turn off auto-setup on Studio · device 2'})))
 assert(screen.getByRole('button',{name:'Turn off auto-setup on Studio · device 1'}))
 console.log('PASS duplicate names have distinct setup controls; only one grant was revoked.')
} finally {cleanup();disposals.forEach(f=>f());hooks.deregister();client.clear();dom.window.close()}
