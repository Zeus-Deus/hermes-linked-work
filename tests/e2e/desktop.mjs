// Real isolated Electron, synthetic prompts and histories. See tests/e2e/README.md.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import { spawn, execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { catalog } from './catalog.mjs'

const scenario=process.argv[2]
const launchCase=['auto','auto-files','auto-deny','review'].includes(scenario)
const activity=process.env.TEST_ACTIVITY
assert(!activity || scenario==='travel','Optional Activity comparison belongs to the travel test')
const {HERMES_CHECKOUT:stock,TEST_PYTHON:python,TEST_DISPLAY:display,TEST_OUTPUT:output,TMPDIR:tmp}=process.env
assert(['travel','project','setup','approval','https','batch','offline','quick','picker'].includes(scenario) || launchCase)
assert(stock && python && output && tmp && display,'Provide an isolated test display and workspace')
assert.equal(path.join(process.env.XDG_RUNTIME_DIR,process.env.WAYLAND_DISPLAY),display)
assert(fs.statSync(display).isSocket())
assert(!process.env.HERMES_E2E_CORE_KEEP,'Never retain test logins')
const desktop=process.env.TEST_APP || path.join(stock,'apps/desktop')
const tools=process.env.TEST_TOOLS || path.join(stock,'apps/desktop')
const load=file=>import(pathToFileURL(file))
const core=file=>load(path.join(tools,'e2e/core',file+'.ts'))
const h=await core('harness')
const {startScriptedProvider,gate}=await core('provider')
const {startRemoteBackend}=process.env.TEST_REMOTE ? await load(process.env.TEST_REMOTE) : await core('remote-helpers')
const {chromium}=createRequire(path.join(tools,'package.json'))('@playwright/test')
const electron=createRequire(path.join(desktop,'package.json'))('electron')
const source=path.resolve(process.env.TEST_PACKAGE || path.join(import.meta.dirname,'../..'))
const files=JSON.parse(execFileSync(python,['-IB',path.join(import.meta.dirname,'../../scripts/package.py'),'--check-runtime',source],{encoding:'utf8'}))
const combined=['https','offline'].includes(scenario)
fs.mkdirSync(output,{mode:0o700})
const root=fs.mkdtempSync(path.join(tmp,'lw-desktop-'))
process.env.HERMES_E2E_CORE_ROOT=root
process.env.HERMES_E2E_PYTHON=python
const store=path.join(root,'hermes-linked-work')
const runtime=process.env.TEST_RUNTIME || path.join(root,'toolstore')
const boxes=[],remotes=[],gates=[],errors=[]
let app,page,provider,api,gitService,sourceUrl
function copyPackage(dest,selected=files){
  assert(dest.startsWith(root+'/') && !fs.existsSync(dest))
  fs.mkdirSync(dest,{recursive:true,mode:0o700})
  for(const name of selected){
    const origin=path.join(source,name);assert.equal(fs.realpathSync(origin),origin)
    fs.mkdirSync(path.dirname(path.join(dest,name)),{recursive:true})
    fs.copyFileSync(origin,path.join(dest,name),fs.constants.COPYFILE_EXCL)
  }
}
const staged=()=>{
  copyPackage(store)
  if(scenario==='offline')return null
  const git=(...args)=>execFileSync('git',['-C',store,...args],{encoding:'utf8',env:{PATH:process.env.PATH,
    HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}}).trim()
  git('init','--quiet','--template=','-b','main');git('add','--all')
  git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','Fixture')
  return git('rev-parse','HEAD')
}
function sandbox(label){
  const box=h.createCoreSandbox(label);boxes.push(box)
  assert(box.root.startsWith(root+'/') && box.home.startsWith(box.root+'/'))
  fs.mkdirSync(box.home+'/launch-demo');fs.mkdirSync(box.root+'/run',{mode:0o700,recursive:true})
  fs.writeFileSync(box.userDataDir+'/window-state.json',JSON.stringify({x:0,y:0,width:1440,height:1010,isMaximized:false}))
  return box
}
function envFor(box){
  return h.coreAppEnv(box,{HERMES_DESKTOP_HERMES_ROOT:stock,PYTHONPATH:stock,HERMES_DESKTOP_ISOLATED_BACKEND:'1',
    HERMES_RUNTIME_DIR:runtime,PYTHONDONTWRITEBYTECODE:'1',XDG_CONFIG_HOME:box.home+'/.config',
    XDG_CACHE_HOME:box.home+'/.cache',XDG_DATA_HOME:box.home+'/.local/share',XDG_STATE_HOME:box.home+'/.local/state',
    PATH:box.bin+':'+path.dirname(python)+':'+process.env.PATH,ELECTRON_OZONE_PLATFORM_HINT:'wayland'})
}
function seed(box,home,action,rows=[]){
  execFileSync(python,[path.join(import.meta.dirname,'seed.py'),action,JSON.stringify(rows)],{cwd:stock,
    env:{...envFor(box),LINKED_LAB_ROOT:root,HERMES_HOME:home},stdio:['ignore','ignore','inherit']})
}
function history(box){
  seed(box,box.hermesHome,'history',[
    ['menu_review','Review the pause menu','Is the menu ready?','The menu is ready to preview.'],
    ['notes_cleanup','Release notes','What changed?','The notes now include the Linux install steps.'],
    ['cache_review','Inspect the build cache','Where is the cache growing?','The largest files are the cached shaders.'],
    ['local-'+randomUUID().replaceAll('-',''),'Launch build','What is left before we can ship the Linux build?',
      'The trailer needs a final render, and the Linux package needs a clean smoke test. They can run in parallel.']])
}
function prepareProfile(box,sub='',ready=false,mode='manual'){
  const home=box.hermesHome+sub
  // Synthetic profiles explicitly retain sessions. The default 3 GiB test
  // runtime should not offer to prune the transcript over the Apply button.
  h.writeProviderHome(home,api.url,'sessions:\n  auto_prune: false\n',mode)
  if(scenario==='offline')copyPackage(home+'/plugins/hermes-linked-work')
  if(!ready)return
  copyPackage(home+'/plugins/hermes-linked-work',files.filter(n=>n.endsWith('.py') || n.startsWith('skills/') || n==='plugin.yaml'))
  seed(box,home,'models')
}
async function remote(label,tester=false){
  const box=sandbox(label.toLowerCase()),enabled=launchCase || ['travel','batch'].includes(scenario) || (scenario==='picker' && label==='Laptop')
  prepareProfile(box,'',enabled,scenario.startsWith('auto') && label==='Laptop'?'off':'manual')
  if(tester)prepareProfile(box,'/profiles/tester',enabled)
  if(label==='Laptop')history(box)
  const backend=await startRemoteBackend(box);remotes.push(backend)
  assert.equal(new URL(backend.url).hostname,'127.0.0.1')
  return {box,backend,connect:client=>({id:client+'-'+label.toLowerCase(),kind:'remote',label,
    url:backend.url,authMode:'token',token:{encoding:'plain',value:backend.token}})}
}
async function close(){
  const target=app;app=null;page=null
  if(!target)return
  const {child,browser}=target
  if(browser)await browser.close().catch(()=>{})
  if(child.exitCode==null && child.signalCode==null){
    const exited=once(child,'exit');child.kill('SIGTERM')
    const force=setTimeout(()=>child.kill('SIGKILL'),15000)
    try {await exited}finally{clearTimeout(force)}
  }
}
async function start(box,connections,revision){
  let code=fs.readFileSync(store+'/plugin.js','utf8')
  if(revision){
    // Test the same release-source injection a distributor would use, with a
    // path visible only to these test backends. No other code is instrumented.
    assert(code.includes('const distribution = null'))
    code=code.replace('const distribution = null','const distribution = '+JSON.stringify({identifier:pathToFileURL(store).href,revision}))
  }
  const dir=box.hermesHome+'/desktop-plugins/hermes-linked-work'
  if(scenario==='quick'){
    assert(!fs.existsSync(box.hermesHome+'/plugins/hermes-linked-work'))
  } else if(combined){
    const installed=path.join(box.hermesHome,'plugins/hermes-linked-work/plugin.js')
    assert.equal(fs.readFileSync(installed,'utf8'),code,'Wrong installed UI')
  } else {
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(dir+'/plugin.js',code)
  }
  const primary=connections[0].id
  const registry={version:2,primary,lastUsed:primary,launchMode:'primary',connections}
  // The legacy list is imported once per userData directory. On relaunch,
  // add the new synthetic connection through the current shared store instead.
  assert(fs.realpathSync(box.hermesHome).startsWith(root+'/'))
  assert(fs.realpathSync(box.userDataDir).startsWith(root+'/'))
  if(fs.existsSync(path.join(box.hermesHome,'gateway-connections.json'))){
    const {createGatewayConnectionsStore}=await load(path.join(tools,'electron/gateway-connections-store.ts'))
    const saved=createGatewayConnectionsStore({root:box.hermesHome,userData:box.userDataDir,
      legacyRegistry:()=>registry,decrypt:s=>s?.encoding==='plain'?s.value:''})
    saved.write(registry,saved.readStrict());saved.invalidate()
    assert.deepEqual(saved.readStrict().connections.map(c=>c.id),connections.map(c=>c.id))
  }else fs.writeFileSync(box.userDataDir+'/connections.json',JSON.stringify(registry),{mode:0o600})
  const env=envFor(box)
  const child=spawn(electron,[desktop,'--ozone-platform=wayland','--disable-gpu','--remote-debugging-port=0'],
                    {env,cwd:desktop,stdio:['ignore','ignore','pipe']})
  app={child};let endpoint
  child.stderr.on('data',data=>{
    const found=String(data).match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+)/)
    if(found)endpoint=found[1]
  })
  for(let n=0;n<200 && !endpoint && child.exitCode==null;n++)await pause(100)
  assert(endpoint,'Private Electron did not start')
  app.browser=await chromium.connectOverCDP(endpoint)
  for(let n=0;n<240 && !page;n++){
    page=app.browser.contexts().flatMap(c=>c.pages()).find(p=>p.url().startsWith('hermes://') || p.url().includes('index.html'))
    if(!page)await pause(100)
  }
  assert(page);page.setDefaultTimeout(45000)
  page.on('pageerror',err=>errors.push(err.name))
  console.log('Isolated Electron',child.pid,'renderer',await page.evaluate(()=>navigator.userAgent.split('Electron/').at(-1)))
  await h.composer(page).waitFor({timeout:190000});await pause(1200);await page.keyboard.press('Escape')
  const origin=page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Launch build',{exact:true}).first()
  await origin.waitFor({timeout:155000});await declineIntro()
  if(scenario==='quick')await installFromGit()
  await origin.click()
  await page.getByText('What is left before we can ship the Linux build?',{exact:false}).first().waitFor()
}
async function declineIntro(){
  const no=page.getByRole('button',{name:'No thanks',exact:true})
  if(await no.count())await no.first().click({timeout:1800}).catch(()=>{})
}
const button=(name,area=page)=>area.getByRole('button',{name,exact:true}).first()
const card=()=>page.getByRole('region',{name:'Linked work',exact:true})
const btn=name=>button(name,card())
const snap=async name=>{
  await declineIntro();await page.mouse.move(1100,12);await pause(500)
  await page.evaluate(()=>document.fonts.ready)
  await page.screenshot({path:path.join(output,name+'.png')})
  console.log('Captured',name)
}
const sequence=()=>provider.completions.map(x=>x.marker)
async function command(name){
  await page.keyboard.press('Control+k');await pause(350);await page.keyboard.type(name)
  // The chat palette can have one match but no keyboard selection. Click
  // the exact contributed item (its highlighted text spans several nodes).
  const choice=page.locator(`[data-slot="command-item"][data-value^="${name}"]`)
  await choice.waitFor({state:'visible',timeout:20000})
  assert.equal((await choice.getAttribute('data-value')).split('\u0001')[0],name)
  // The headless compositor can leave the pointer on the previously
  // hovered command. Select with the keyboard after ranking settles.
  await pause(500)
  if(await choice.getAttribute('aria-selected')!=='true')await page.keyboard.press('ArrowDown')
  assert.equal(await choice.getAttribute('aria-selected'),'true')
  await page.keyboard.press('Enter')
  if(name==='Manage linked devices')await page.getByLabel('Enable Linked Work',{exact:true}).waitFor({timeout:30000})
}
async function showProfiles(){
  const summary=page.getByText('Profiles and devices',{exact:true})
  if(!await summary.evaluate(s=>s.closest('details').open))await summary.click()
}
async function settings(){
  if(combined){
    // Hermes ships a combined package's Desktop half switched off until the
    // person enables it. Exercise the real control, not the plugin's own state.
    await page.evaluate(()=>{location.hash='/settings?tab=plugins'})
    await page.getByRole('link',{name:/Manage plugins/}).first().click()
    const search=page.getByRole('textbox',{name:'Search plugins',exact:true}).first()
    await search.fill('linked');await pause(900)
    const installed=page.getByRole('button',{name:/^Installed\b/}).first()
    if(await installed.count() && await installed.getAttribute('aria-pressed')!=='true')await installed.click()
    await pause(900);await snap('filtered')
    const toggle=page.getByRole('switch',{name:/^(hermes[ -])?linked[ -]work$/i}).first()
    await toggle.waitFor({timeout:40000});await toggle.scrollIntoViewIfNeeded();await snap('installed')
    if(await toggle.getAttribute('aria-checked')==='false')await toggle.click()
    await page.waitForFunction(()=>[...document.querySelectorAll('[role="switch"]')].some(x=>
      /^(hermes[ -])?linked[ -]work$/i.test(x.getAttribute('aria-label')||'') && x.getAttribute('aria-checked')==='true'))
    await pause(800)
    assert.equal(await toggle.getAttribute('aria-checked'),'true')
    await snap('enabled')
  }
  await command('Manage linked devices')
}
async function installFromGit(){
  assert.match(sourceUrl,/^https:\/\/127\.0\.0\.1:\d+\/hermes-linked-work\.git$/)
  await page.evaluate(()=>{location.hash='/settings?tab=plugins'})
  await page.getByRole('link',{name:/Manage plugins/}).first().click()
  await button('Install from Git').click()
  const field=page.locator('#plugin-repository-form input')
  await field.fill(sourceUrl);await field.press('Enter')
  const dialog=page.getByRole('dialog').filter({hasText:'hermes-linked-work'})
  const install=button('Install',dialog)
  await install.waitFor();await snap('installer');assert.equal(sequence().length,0)
  await install.click();await dialog.waitFor({state:'hidden',timeout:145000})
  await page.getByRole('button',{name:'Chats',exact:true}).first().click();await declineIntro()
}
async function tracked(box,revision){
  // Check production source discovery without substituting a URL into the UI.
  const child=spawn(python,[path.join(import.meta.dirname,'git_fixture.py')],{
    env:{HOME:root,TMPDIR:tmp,PATH:process.env.PATH,PYTHONDONTWRITEBYTECODE:'1'},
    cwd:root,stdio:['pipe','pipe','inherit']})
  gitService=child
  const data=await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error('Local Git fixture stopped')})])
  const url=String(data[0]).trim()
  assert.match(url,/^https:\/\/127\.0\.0\.1:\d+\/hermes-linked-work\.git$/)
  process.env.GIT_SSL_CAINFO=path.join(root,'lab.crt')
  process.env.GIT_TERMINAL_PROMPT='0'
  sourceUrl=url
  if(scenario!=='https')return
  seed(box,box.hermesHome,'tracked',[url,revision])
  console.log('Verified native install and recorded HTTPS source',revision.slice(0,12))
}
function verifyRevision(home,revision){
  const where=path.join(home,'plugins/hermes-linked-work')
  const sha=execFileSync('git',['-C',where,'rev-parse','HEAD'],{encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:root,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim()
  assert.equal(sha,revision)
  for(const name of files)
    assert(fs.readFileSync(path.join(where,name)).equals(fs.readFileSync(path.join(store,name))),name)
}

async function offlineFlow(first,studio){
  await settings();await showProfiles()
  const region=page.getByRole('region',{name:'Linked Work setup',exact:true}).first()
  const enable=button('Enable on 2 profiles',region)
  await enable.waitFor({timeout:95000})
  assert.equal(await region.getByText(/^Enable · v\d+\.\d+\.\d+$/).count(),2)
  for(const name of ['Studio · default','Studio · tester'])
    assert.equal(await region.getByLabel('Select '+name,{exact:true}).getAttribute('aria-checked'),'true')
  assert.equal(await region.getByText(/Install & enable/).count(),0)
  await snap('offline-enable');await enable.click()
  await region.getByText(/Ready/).nth(2).waitFor({timeout:140000})
  for(const home of [first.hermesHome,studio.box.hermesHome,studio.box.hermesHome+'/profiles/tester']){
    const folder=path.join(home,'plugins/hermes-linked-work')
    assert(!fs.existsSync(path.join(folder,'.git')))
    for(const name of files)assert(fs.readFileSync(path.join(folder,name)).equals(fs.readFileSync(path.join(source,name))),name)
  }
  assert.equal(sequence().length,0);await snap('offline-ready')
  await page.getByRole('button',{name:'Chats',exact:true}).first().click()
  await page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Launch build',{exact:true}).first().click()
  await firstTextTask()
  console.log('PASS unpacked preview, native CLI activation, two profile enables, one reviewed brief, one return.')
}
async function firstTextTask(){
  // Use the advertised first prompt, not a more forgiving test-only example.
  const prompt=fs.readFileSync(path.join(source,'README.md'),'utf8').match(/\*([^*\n]+READY[^*\n]*)\*/)?.[1]
  assert(prompt,'Missing README quick start')
  const task='Reply READY without using tools.'
  provider.scriptPrompt('proposal',prompt,[{text:[`::linked-work{id="offline" machine1="Studio" profile1="tester" title1="Check connection" task1="${task}"}`]}])
  provider.scriptPrompt('worker',task,[{text:['READY']}])
  provider.scriptPrompt('delivered','READY',[{text:['Studio replied READY.']}])
  await h.send(page,prompt);await btn('Start thread').waitFor({timeout:90000})
  assert.deepEqual(sequence(),['proposal'])
  const request=JSON.stringify(provider.completions[0].body.messages.filter(m=>m.role==='user').at(-1))
  assert(request.includes(prompt) && request.includes('::linked-work{'),'README prompt must include the review hint')
  await snap('offline-review');await btn('Start thread').click()
  await card().getByText('Sent to coordinator',{exact:true}).waitFor({timeout:140000})
  await page.getByText('Studio replied READY.',{exact:false}).first().waitFor()
  assert.deepEqual(sequence(),['proposal','worker','delivered']);await snap('offline-result')
}
async function quickStart(first,studio,revision){
  verifyRevision(first.hermesHome,revision)
  assert.equal(sequence().length,0)
  await firstTextTask()
  assert.equal(await button('Review profiles').count(),0,'Text must not prompt for optional receiver setup')
  const sibling=studio.box.hermesHome+'/plugins/hermes-linked-work'
  const receiver=studio.box.hermesHome+'/profiles/tester'
  assert(!fs.existsSync(sibling) && !fs.existsSync(receiver+'/plugins/hermes-linked-work'))
  console.log('PASS Install from Git, agent and UI active immediately, no second switch, one text return and no worker installs.')
  const prompt='Use Linked Work to have Studio’s tester check the current project.'
  provider.scriptPrompt('project-review',prompt,[{text:['::linked-work{id="quickfiles" machine1="Studio" profile1="tester" project1="current" title1="Check project" task1="Check version.txt."}']}])
  await h.send(page,prompt)
  const review=page.getByRole('region',{name:'Linked work',exact:true}).filter({hasText:'Check project'}).last()
  const enable=button('Enable on 1 profile',review)
  await enable.waitFor({timeout:95000})
  assert.equal(await review.getByRole('checkbox',{name:/^Select Studio/}).count(),1)
  await review.getByLabel('Select Studio · tester',{exact:true}).waitFor()
  assert(!fs.existsSync(receiver+'/plugins/hermes-linked-work'))
  await snap('receiver-review');await enable.click()
  await button('Review files',review).waitFor({timeout:145000})
  await button('Review files',review).click()
  await review.getByLabel('Include private.txt',{exact:true}).waitFor()
  assert(await button('Start thread',review).isDisabled())
  verifyRevision(receiver,revision);assert(!fs.existsSync(sibling))
  assert.deepEqual(sequence(),['proposal','worker','delivered','project-review'])
  await snap('receiver-ready')
  console.log('PASS inline setup matched the one requested receiver; no sibling install, file selection or second launch.')
}
async function rosterCheck(){
  // Use only the backend's real request_client callback. No fake replies,
  // no reading saved connection data to fill in the label roster.
  const attempt=async (tag,enabled)=>{
    const prompt=enabled?'Can you list my available linked work devices now?':'Check linked work devices without sharing the live roster.'
    const response=enabled?'The connected labels are available.':'There are no reviewed labels yet.'
    provider.scriptPrompt(tag,prompt,[
      {toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},
      {toolCalls:[{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:{action:'devices'}}]}}]},
      {text:[response]}])
    const origin=page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Launch build',{exact:true}).first()
    if(!await origin.count())await page.getByRole('button',{name:'Chats',exact:true}).first().click()
    await origin.click();await h.composer(page).waitFor()
    await h.send(page,prompt)
    await page.getByText(response,{exact:false}).first().waitFor({timeout:95000})
    const steps=provider.completions.filter(x=>x.marker===tag)
    const tools=steps.at(-1).body.messages.filter(m=>m.role==='tool')
    const exposed=JSON.stringify(tools.at(-1)?.content || '')
    assert(exposed.includes('devices') && exposed.includes('last_seen'),'No device tool response')
    assert(!/installed_sha|connectionId|installId|127\.0\.0\.1|https?:|ticket/i.test(exposed))
    for(const text of ['Laptop','Studio','tester','sound'])assert.equal(exposed.includes(text),enabled,`Consent mismatch: ${text}`)
    console.log('Verified label sharing',enabled,steps.length,'model calls')
  }
  await attempt('namesoff',false)
  // Also exercise reopening the registered settings URL from a live chat.
  await page.evaluate(()=>{location.hash='/settings?tab=plugins&plugin=hermes-linked-work%3Adevices'})
  await page.getByLabel('Enable Linked Work',{exact:true}).waitFor()
  const share=page.getByLabel('Share device names',{exact:true})
  if(!await share.isVisible())await page.getByText('Advanced',{exact:true}).last().click()
  await share.waitFor();assert.equal(await share.getAttribute('aria-checked'),'false');await share.click()
  assert.equal(await share.getAttribute('aria-checked'),'true')
  await attempt('nameson',true)
}
async function setup(box,studio,revision){
  const enable=scenario==='https'?'Enable on 2 profiles':'Enable on 3 profiles'
  await settings();await page.emulateMedia({colorScheme:'dark'})
  const region=page.getByRole('region',{name:'Linked Work setup',exact:true}).first()
  const master=()=>page.getByRole('switch',{name:'Automatically enable everywhere'})
  if(scenario==='https'){
    await page.getByText('2 devices · 3 profiles · 1 ready',{exact:true}).waitFor({timeout:95000})
    assert.equal(await master().getAttribute('aria-checked'),'false');assert(!await region.isVisible())
    if(process.env.TEST_EXPLICIT_SOURCE==='1'){
      const advanced=page.getByText('Advanced',{exact:true}).last()
      await advanced.click();await page.getByLabel('Package repository',{exact:true}).fill(sourceUrl)
      await button('Check source').click();await advanced.click()
      await page.getByText('2 devices · 3 profiles · 1 ready',{exact:true}).waitFor({timeout:95000})
    }
    await snap('settings-off')
    await showProfiles();await button('Check again',region).click()
    await page.getByText('Profiles and devices',{exact:true}).click()
    await page.getByText(/profiles · Checking…/).first().waitFor({timeout:3000})
    assert(await master().isEnabled(),'Automatic setup must be available during discovery')
    await master().click()
    assert.equal(await master().getAttribute('aria-checked'),'true')
    assert.equal(await page.getByRole('region',{name:'Confirm automatic setup'}).count(),0)
    assert.equal(await button('Enable everywhere').count(),0)
    await snap('checking');await master().click()
    assert.equal(await master().getAttribute('aria-checked'),'false')
    await page.getByText('2 devices · 3 profiles · 1 ready',{exact:true}).waitFor({timeout:95000})
    assert(!fs.existsSync(studio.box.hermesHome+'/plugins/hermes-linked-work/plugin.yaml'))
    await master().click()
    assert.equal(await master().getAttribute('aria-checked'),'true')
    // Leave Settings while verification is pending: setup belongs to Desktop,
    // not the lifetime of the switch component.
    await page.getByRole('button',{name:'Chats',exact:true}).first().click()
    await h.composer(page).waitFor()
    await page.getByRole('button',{name:'Linked Work: Ready',exact:true}).waitFor({timeout:200000})
    await command('Manage linked devices')
    await page.getByText(new RegExp(revision.slice(0,10))).first().waitFor()
    await page.getByText('2 devices · 3 profiles · All ready',{exact:true}).waitFor({timeout:200000})
    assert.equal(await master().getAttribute('aria-checked'),'true');await snap('settings-on')
    await showProfiles()
  }else{
    await showProfiles();await button(enable).waitFor({timeout:95000});await snap('setup');await button(enable).click()
  }
  await region.getByText(/Ready/).nth(2).waitFor({timeout:190000})
  for (const home of [box.hermesHome,studio.box.hermesHome,studio.box.hermesHome+'/profiles/tester'])verifyRevision(home,revision)
  await snap('ready')
  // Add a profile after setup without changing any existing profile.
  prepareProfile(studio.box,'/profiles/sound')
  if(scenario!=='https')await button('Check again',region).click()
  const installed=studio.box.hermesHome+'/profiles/sound/plugins/hermes-linked-work/plugin.yaml'
  if(scenario!=='https'){
    await button('Enable on 1 profile',region).waitFor({timeout:95000})
    await region.getByLabel('Select Studio · sound',{exact:true}).waitFor()
    assert(!fs.existsSync(installed));await snap('new-profile')
    await button('Enable on 1 profile',region).click()
  }
  await region.getByText(/Ready/).nth(3).waitFor({timeout:130000});assert(fs.existsSync(installed))
  const share=page.getByLabel('Share device names',{exact:true})
  if(!await share.isVisible())await page.getByText('Advanced',{exact:true}).last().click()
  await share.waitFor();assert.equal(await share.getAttribute('aria-checked'),'false','Setup did not consent to device discovery')
  const storage=page.getByLabel('Storage profile',{exact:true})
  await storage.selectOption({label:'Studio · tester'})
  const location=path.join(studio.box.home,'Example projects');fs.mkdirSync(location,{mode:0o700})
  await page.getByLabel('Directory on destination').fill(location)
  await button('Save').last().click();await page.getByText('New workspaces will use this folder.',{exact:true}).waitFor()
  assert(fs.statSync(path.join(location,'Linked Work')).isDirectory())
  await button('Use default').click();await page.getByText('New workspaces will use profile storage.',{exact:true}).waitFor()
  verifyRevision(studio.box.hermesHome+'/profiles/sound',revision)
  assert.equal(sequence().length,0)
  if(scenario==='https'){
    await rosterCheck()
    // Reopen the same Desktop home after a separate installation has been
    // added to Connections. It inherits the explicit everywhere decision.
    await close()
    const consoleBox=await remote('Console')
    await start(box,[{id:'local',kind:'local',label:'Laptop'},studio.connect('home'),consoleBox.connect('home')])
    await page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Console',{exact:true}).first().waitFor({timeout:60000})
    await command('Manage linked devices')
    await page.emulateMedia({colorScheme:'dark'})
    await page.getByText('3 devices · 5 profiles · All ready',{exact:true}).waitFor({timeout:200000})
    await snap('new-gateway');verifyRevision(consoleBox.box.hermesHome,revision)
    assert.equal(await master().getAttribute('aria-checked'),'true');await master().click()
    assert.equal(await master().getAttribute('aria-checked'),'false')
    assert.equal(await page.getByLabel('Enable Linked Work',{exact:true}).getAttribute('aria-checked'),'true')
    await snap('off-still-ready')
    prepareProfile(consoleBox.box,'/profiles/extra');await showProfiles()
    await page.getByLabel('Select Console · extra',{exact:true}).waitFor({timeout:120000})
    assert(!fs.existsSync(consoleBox.box.hermesHome+'/profiles/extra/plugins/hermes-linked-work/plugin.yaml'))
    await page.getByText('3 devices · 6 profiles · 5 ready',{exact:true}).waitFor({timeout:95000})
    // The restart replaced the page that owned the initial setup locator.
    const current=page.getByRole('region',{name:'Linked Work setup',exact:true})
    await current.getByText(/^Ready/).nth(4).waitFor()
    assert.equal(await current.getByText(/^Ready/).count(),5)
    verifyRevision(consoleBox.box.hermesHome,revision)
    console.log('PASS automatic setup off: five existing profiles still ready, new profile untouched.')
    assert.equal(sequence().length,6)
    console.log('Verified later gateway after restart, then turned off automatic setup before adding another profile.')
  }
  console.log('PASS batch setup, late profile, no implicit install, settings, workspace root and reset')
}
const footerChip=()=>page.getByRole('button',{name:/^Linked Work:/})
async function checkFooter(tone){
  const chip=footerChip(),popup=page.getByRole('dialog',{name:'Linked Work status'})
  const expected=tone==='normal'?/^Linked Work: Ready$/:/^Linked Work: 2 profiles to review$/
  await chip.waitFor({timeout:60000})
  // The neutral icon is also used during discovery and errors can be amber.
  // Wait for the settled profile summary, not just the first matching color.
  let previous=''
  for(let n=0;n<120;n++){
    const label=await chip.getAttribute('aria-label')
    if(label!==previous)console.log('Footer state',label)
    previous=label
    if(expected.test(label))break
    await pause(1000)
  }
  assert.match(previous,expected)
  assert.equal(await chip.getAttribute('data-tone'),tone)
  // Use Desktop's own chip reorder control in the disposable profile. The
  // plugin itself never changes a user's chosen footer layout.
  const item=page.locator('[data-status-item="hermes-linked-work:footer"]')
  const folder=page.locator('[data-status-item="workspace-cwd"]')
  if(await folder.isVisible() && await item.getAttribute('tabindex')==='0'){
    await item.focus();await page.keyboard.press('Space');await pause(250)
    for(let i=0;i<3;i++){await page.keyboard.press('ArrowLeft');await pause(220)}
    await page.keyboard.press('Space');await pause(400)
    console.log('Before workspace:',(await chip.boundingBox()).x<(await folder.boundingBox()).x)
  }
  await page.emulateMedia({colorScheme:'dark'})
  await declineIntro();await h.composer(page).click();await pause(400)
  assert.equal(await button('Review profiles').count(),0)
  assert((await chip.getAttribute('aria-label')).includes(tone==='normal'?'Ready':'to review'))
  await snap('footer-'+tone)
  const pos=await chip.boundingBox();console.log('Footer icon',tone,pos)
  assert(pos.width<40 && pos.height<42)
  await chip.hover();await popup.waitFor();await pause(400)
  assert(await h.composer(page).evaluate(el=>el.contains(document.activeElement)),'Hover must not steal focus')
  await page.screenshot({path:path.join(output,'hover-'+tone+'.png')})
  await popup.hover();await pause(360);assert(await popup.isVisible())
  await page.mouse.move(900,100);await popup.waitFor({state:'hidden',timeout:3000})
  await chip.hover();await popup.waitFor();await chip.click();await page.mouse.move(900,100);await pause(450)
  assert(await popup.isVisible(),'Click pins the open preview')
  await page.keyboard.press('Escape');await popup.waitFor({state:'hidden',timeout:3000})
  await chip.focus();await page.keyboard.press('Enter');await popup.waitFor()
  await button('Open settings',popup).click()
  await page.getByLabel('Enable Linked Work',{exact:true}).waitFor()
  await page.getByText('Could not refresh the connected profiles.',{exact:false}).waitFor({state:'hidden',timeout:65000})
  await showProfiles()
  const profiles=page.getByRole('region',{name:'Linked Work setup'})
  await profiles.getByText('Laptop · default',{exact:true}).waitFor()
  for(const name of ['Studio · default','Studio · tester']){
    const row=profiles.getByText(name,{exact:true}).locator('..')
    await row.getByText(tone==='normal'?/^Ready/:/^Needs a package source/).waitFor()
  }
  await snap('settings-'+tone)
  assert.equal(sequence().length,0)
  await page.getByRole('button',{name:'Chats',exact:true}).first().click()
  await page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Launch build',{exact:true}).first().click()
  await h.composer(page).waitFor()
  console.log('PASS footer hover, focus, pin, dismissal, settings and return',tone)
}
async function pickerFlow(first){
  const laptop=await remote('Laptop'),studio=await remote('Studio',true)
  await start(first,[laptop.connect('home'),studio.connect('home')])
  await checkFooter('review')
  // Use real tool results, including the first chat's empty label list.
  const prompt='Use Linked Work to ask a connected profile to reply READY. Let me pick.'
  const task='Reply READY without using tools.'
  const tool=args=>({toolCalls:[{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:args}]}}]})
  const lastResult=()=>String(provider.completions.at(-1).body.messages.filter(m=>m.role==='tool').at(-1)?.content)
  let roster,batch
  provider.scriptPrompt('choose',prompt,[
    {toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},tool({action:'devices'}),
    {get toolCalls(){roster=lastResult();return tool({action:'propose',tasks:[{title:'Check connection',task}]}).toolCalls}},
    {get text(){batch=/request-[a-f0-9]{32}/.exec(lastResult())?.[0];return [batch?`::linked-work{id="${batch}"}`:'Missing proposal.']}}])
  provider.scriptPrompt('worker',task,[{text:['READY']}])
  provider.scriptPrompt('reply','READY',[{text:['Studio replied READY.']}])
  await h.send(page,prompt)
  const picker=page.getByLabel('Device and profile · Check connection',{exact:true})
  await picker.waitFor({timeout:90000});assert(batch)
  assert(roster.includes('picker') && !/Studio|tester|Laptop|connectionId|installId/.test(roster))
  assert.equal(await picker.inputValue(),'');assert(await btn('Start thread').isDisabled())
  await snap('choose-profile')
  await picker.selectOption({label:'Studio · default'})
  await card().getByText(/Worker only/).waitFor()
  assert.deepEqual(sequence(),['choose','choose','choose','choose'])
  await snap('selected-profile');await btn('Start thread').click()
  await card().getByText('Sent to coordinator',{exact:true}).waitFor({timeout:130000})
  await page.getByText('Studio replied READY.',{exact:false}).first().waitFor()
  assert.deepEqual(sequence().slice(4),['worker','reply']);await snap('picker-result')
  console.log('PASS empty roster to real proposal, local picker, reviewed default profile and one return.')
}
async function launchFlow(first){
  const laptop=await remote('Laptop'),studio=await remote('Studio',true)
  await start(first,[laptop.connect('home'),studio.connect('home')])
  if(scenario==='review')await checkFooter('normal')
  const prompt='Use Linked Work to launch three separate parallel threads on my other device, Studio, using the default profile.\n\n1. System overview\n2. System health\n3. Software overview\n\nDo not modify anything or install anything. Do not perform these tasks locally.'
  const tasks=['System overview','System health','Software overview'].map(title=>({
    title,machine:'Studio',profile:'default',task:`Report ${title.toLowerCase()}.`}))
  if(scenario==='auto-files')tasks[1].project='current'
  const command=`python -c "print('PERMISSION_FIXTURE')"`
  let batch,ref
  provider.scriptPrompt('propose',prompt.split('\n')[0],[
    {toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},
    {get toolCalls(){
      const content=provider.completions.at(-1).body.messages.filter(m=>m.role==='user').at(-1).content
      const request=Array.isArray(content)?content.map(p=>p.text).join(''):content
      ref=/request_ref="([a-f0-9]{32})"/.exec(request)?.[1]
      console.log('Composer hint',request.includes('Desktop feature'),'request reference',!!ref)
      return [{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:{action:'propose',tasks,request_ref:ref}}]}}]
    }},
    {get text(){
      const last=provider.completions.at(-1).body.messages.filter(m=>m.role==='tool').at(-1)
      batch=/request-[a-f0-9]{32}/.exec(String(last.content))?.[0]
      return [batch?`::linked-work{id="${batch}"}`:'Missing proposal.']
    }}])
  for(const [i,t] of tasks.entries()){
    const report=t.title+' verified.'
    const needsApproval=scenario==='auto-deny' && i===1
    const steps=needsApproval?[{toolCalls:[{name:'terminal',args:{command}}]}]:[]
    provider.scriptPrompt('check-'+i,t.task,[...steps,{text:[report]}])
    provider.scriptPrompt('return-'+i,report,[{text:['Received result '+i+'.']}])
  }
  await h.send(page,prompt)
  const startButton=btn('Start 3 threads')
  await card().waitFor({timeout:95000})
  assert(batch);assert.equal(!!ref,scenario.startsWith('auto'),'Only the Off mode should receive a fresh request reference')
  if(scenario==='auto-files'){
    await btn('Review files').waitFor({timeout:95000})
    assert(await startButton.isDisabled());await snap('files-review')
    assert.deepEqual(sequence(),['propose','propose','propose'])
    console.log('PASS one project item blocks the entire automatic batch');return
  }
  if(scenario==='review'){
    await startButton.waitFor();await snap('manual-review');assert.deepEqual(sequence(),['propose','propose','propose'])
    await startButton.click()
  }
  if(scenario.startsWith('auto')){
    await card().getByText(/of 3 threads complete/).or(startButton).first().waitFor({timeout:50000})
    assert(!await startButton.isVisible(),'Off mode incorrectly requested manual Start')
    if(scenario==='auto-deny'){
      await btn('Deny').waitFor({timeout:85000})
      assert.equal(await card().locator('pre').first().innerText(),command)
      await snap('worker-approval');await btn('Deny').click()
    }
  }
  await card().getByText('3 of 3 threads complete',{exact:true}).waitFor({timeout:125000})
  for(const [i] of tasks.entries()){
    await page.getByText('Received result '+i+'.',{exact:false}).first().waitFor()
    const runs=provider.completions.filter(x=>x.marker==='check-'+i)
    if(scenario==='auto-deny' && i===1){
      assert.equal(runs.length,2)
      assert.match(JSON.stringify(runs[1].body.messages.filter(m=>m.role==='tool')),/denied|deny|rejected/i)
    }else assert.equal(runs.length,1)
    assert.equal(sequence().filter(m=>m==='return-'+i).length,1)
  }
  assert.equal(await page.getByText(/request_ref=/).count(),0)
  await snap('three-complete')
  console.log('PASS',scenario,'three single submissions and returns; no remote permission changes')
}
async function batchFlow(first){
  const laptop=await remote('Laptop'),studio=await remote('Studio',true)
  await start(first,[laptop.connect('home'),studio.connect('home')])
  const prompt='Have Studio run five independent checks for the Linux release.'
  const tasks=['Controller input','Menu navigation','Save files','Audio playback','Graphics settings'].map((title,i)=>({
    title,machine:'Studio',profile:i%2?'default':'tester',task:`Check ${title.toLowerCase()} and report the result.`,
    ...(i===0?{provider:'AI Gateway',model:'Opus',upstream:'Venice'}:{}),
    ...(i===1?{provider:'AI Hub',model:'Opus',upstream:'Claude Code',reasoning:'high'}:{})
  }))
  // Echo the ID the real linked_worker tool produced, never a seeded card.
  let batch
  provider.scriptPrompt('proposal',prompt,[
    {toolCalls:[{name:'tool_search',args:{queries:['linked_worker']}}]},
    {toolCalls:[{name:'tool_call',args:{calls:[{name:'linked_worker',arguments:{action:'propose',tasks}}]}}]},
    {get text(){
      const tools=provider.completions.at(-1).body.messages.filter(m=>m.role==='tool')
      const id=/request-[a-f0-9]{32}/.exec(String(tools.at(-1)?.content))?.[0]
      if(id)batch=id
      return [id?`::linked-work{id="${id}"}`:'Proposal missing.']
    }}])
  const held=gate();gates.push(held)
  for(const [index,task] of tasks.entries()){
    const report=task.title+' checked.'
    const sequence=index===0?[{toolCalls:[{name:'todo_list',args:{todos:[
      {id:'open',status:'completed',content:'Open the controller menu'},
      {id:'check',status:'in_progress',content:'Verify each control'}]}}]}]:[]
    provider.scriptPrompt('review-'+index,task.task,[...sequence,{text:[task.title,' checked.'],...(index===0?{holdAfterFirstChunk:held}:{})}])
    provider.scriptPrompt('returned-'+index,report,[{text:[report]}])
  }
  await h.send(page,prompt)
  await btn('Start 5 threads').waitFor({timeout:95000})
  assert(batch);assert.deepEqual(sequence(),['proposal','proposal','proposal'])
  await card().getByText(/venice\/opus/i).first().waitFor()
  await card().getByText(/claude\/opus.*high/i).first().waitFor()
  await snap('review-five');await btn('Start 5 threads').click()
  await card().getByText(/Worker checklist · 1 of 2 complete/).first().waitFor({timeout:130000})
  await card().getByText('Sent to coordinator',{exact:true}).nth(3).waitFor({timeout:170000})
  assert(!sequence().includes('returned-0'));await snap('checklist');held.open()
  await card().getByText('5 of 5 threads complete',{exact:true}).waitFor({timeout:140000})
  await page.getByText('Controller input checked.',{exact:false}).first().waitFor({timeout:60000})
  assert.equal(await card().getByText('Sent to coordinator',{exact:true}).count(),5)
  for(const [i,t] of tasks.entries()){
    const work=provider.completions.filter(x=>x.marker==='review-'+i)
    assert.equal(work.length,i===0?2:1)
    if(i<2)assert.equal(work[0].body.model,i===0?'venice/opus':'claude/opus')
    const events=provider.completions.filter(x=>x.marker==='returned-'+i)
    assert.equal(events.length,1)
    const message=events[0].body.messages.filter(m=>m.role==='user').at(-1).content
    assert(String(message).includes(batch));assert(String(message).includes(t.profile))
  }
  await snap('complete-five')
  console.log('PASS actual stored proposal, five filtered assignments, two explicit routes, checklist and five single returns.')
}
async function travel(first){
  const laptop=await remote('Laptop'),studio=await remote('Studio',true)
  const open=(box,client)=>start(box,[laptop.connect(client),studio.connect(client)])
  await open(first,'home')
  const prompt='Have Studio check the release using Codex 6.3 Astra on high with the extended context.'
  const brief='Verify the release.'
  const request='::linked-work{id="trip" machine1="Studio" task1="Verify the release." title1="Review archive" model1="6.3 Astra" upstream1="Codex" reasoning1="high" context1="extended"}'
  const held=gate();gates.push(held)
  provider.scriptPrompt('propose',prompt,[{text:[request]}])
  provider.scriptPrompt('review',brief,[{text:['I checked',' the release and the archive opens.'],holdAfterFirstChunk:held}])
  provider.scriptPrompt('final','the release and the archive opens.',[{toolCalls:[{name:'linked_worker',
    args:{action:'follow_up',batch:'trip',slot:1,text:'Verify the checksum.'}}]},{text:['I asked for one more verification.']}])
  provider.scriptPrompt('followup','Verify the checksum.',[{text:['The checksum matches the release manifest.']}])
  provider.scriptPrompt('conclude','checksum matches the release manifest.',[{text:['Both checks passed on Studio.']}])
  provider.scriptPrompt('manual','Describe the checksum.',[{text:['It matches the SHA-256 entry in the manifest.']}])
  await h.send(page,prompt)
  const profile=card().getByLabel('Profile · Studio',{exact:true})
  await profile.waitFor({timeout:95000});assert.equal(await btn('Start thread').isDisabled(),true);await snap('choose')
  await profile.selectOption('tester');await card().getByText(/astr.*900k.*high/i).first().waitFor()
  // In-flight setup discovery must not destroy an unsubmitted review. Add a
  // profile while the user is deciding, then observe the refreshed selector.
  prepareProfile(studio.box,'/profiles/sound')
  assert.equal(await button('Review profiles').count(),0)
  await profile.locator('option[value="sound"]').waitFor({state:'attached',timeout:95000})
  assert.equal(await profile.inputValue(),'tester','Inventory refresh cleared the selected worker')
  await card().getByText(/astr.*900k.*high/i).first().waitFor()
  assert(!fs.existsSync(studio.box.hermesHome+'/profiles/sound/plugins/hermes-linked-work/plugin.yaml'))
  console.log('Verified review survived a new profile without installing or sending a task.')
  await snap('model');assert.equal(provider.completions.length,1)
  await btn('Start thread').click();await card().getByText('Working',{exact:true}).first().waitFor({timeout:80000})
  await snap('home-working')
  assert.equal(provider.completions.find(x=>x.marker==='review')?.body.model,'codex/gpt-6.3-astra-900k')
  await close()
  const other=sandbox('travel');prepareProfile(other)
  assert.notEqual(first.userDataDir,other.userDataDir)
  if(activity){
    // Load only a caller-supplied, reviewed desktop bundle. No Activity data,
    // settings, companion backend or pre-created review receipts.
    assert.equal(fs.realpathSync(activity),activity);assert(fs.statSync(activity).isFile())
    const dir=path.join(other.hermesHome,'desktop-plugins/hermes-activity')
    fs.mkdirSync(dir,{recursive:true});fs.copyFileSync(activity,path.join(dir,'plugin.js'),fs.constants.COPYFILE_EXCL)
  }
  await open(other,'travel');await card().getByText('Working',{exact:true}).first().waitFor({timeout:70000})
  const queue=page.locator('[data-hermes-activity]:visible')
  const worker=queue.locator('button.ha-open').filter({hasText:'Review archive'})
  if(activity){
    await command('Show Hermes Activity');await queue.waitFor()
    await worker.waitFor({timeout:45000})
    assert.match(await worker.innerText(),/tester.*Studio/i)
    await snap('activity-working')
  }
  await snap('travel-working');held.open()
  await page.getByText('Both checks passed on Studio.',{exact:false}).first().waitFor({timeout:137000})
  await card().getByText(/Turn 2/).first().waitFor();await card().getByText('Sent to coordinator',{exact:true}).waitFor()
  assert.equal(await card().getByText('Sent to coordinator',{exact:true}).count(),1);await snap('restored')
  if(activity){
    await worker.click();await footerChip().click();await button('Back to Laptop').waitFor();await footerChip().click()
    await snap('activity-worker')
  }else await card().getByText('Review archive',{exact:true}).first().click()
  await page.getByText('The checksum matches the release manifest.',{exact:true}).first().waitFor()
  await h.send(page,'Describe the checksum.')
  await page.getByText('It matches the SHA-256 entry in the manifest.',{exact:false}).first().waitFor();await snap('worker')
  assert.deepEqual(sequence(),['propose','review','final','final','followup','conclude','manual'])
  const tail=provider.completions.at(-1).body.messages
  assert(tail.some(m=>JSON.stringify(m).includes('checksum matches the release manifest.')))
  assert(tail.some(m=>JSON.stringify(m).includes(brief)))
  await footerChip().click();await button('Back to Laptop').click();await card().getByText(/Turn 2/).first().waitFor();await snap('back')
  if(activity){
    await button('Switch sidebar view',queue).click()
    await page.getByRole('menuitem',{name:'Chats',exact:true}).click()
    await page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Launch build',{exact:true}).first().waitFor()
    await card().getByText(/Turn 2/).first().waitFor();await snap('activity-chats')
    console.log('Verified Activity row on the second client and return to built-in Chats.')
  }
  console.log('PASS new client, automatic follow-up, manual turn and return to parent',sequence())
}
async function configureSource(){
  // Exercise an unmodified standalone bundle in an existing chat. This source
  // is entered by the operator once; the transcript never supplies its value.
  await page.evaluate(()=>{location.hash='/settings?tab=plugins&plugin=hermes-linked-work%3Adevices'})
  await page.getByLabel('Enable Linked Work',{exact:true}).waitFor()
  await page.getByText('Advanced',{exact:true}).last().click()
  await page.getByLabel('Package repository',{exact:true}).fill(sourceUrl)
  await button('Check source').click();await showProfiles();await button('Enable on 3 profiles').waitFor({timeout:95000})
  await page.getByRole('button',{name:'Chats',exact:true}).first().click()
  await page.locator('.portal-sidebar[data-tour="sessions-sidebar"]:visible').getByText('Launch build',{exact:true}).first().click()
  await h.composer(page).waitFor()
}
async function firstRequest(id,task,project=false){
  const prompt=project?'Send Studio the current project. Have tester update the version file and return the change here.':
    'Have Studio run a permission check on its tester profile.'
  provider.scriptPrompt('probe',prompt,[{text:[`::linked-work{id="${id}" machine1="Studio" profile1="tester" ${project?'project1="current" ':''}title1="${project?'Update the version':'Check permissions'}" task1="${task}"}`]}])
  assert.equal(await button('Review profiles').count(),0);await snap('clean-composer')
  await h.send(page,prompt);await card().waitFor({timeout:90000})
  const enable=button('Enable on 3 profiles');await enable.waitFor({timeout:75000});await snap('setup');await enable.click()
  await btn('Start thread').waitFor({timeout:185000});await snap('verified')
  assert.equal(provider.completions.length,1)
  const request=JSON.stringify(provider.completions[0].body.messages.filter(m=>m.role==='user'))
  console.log('Hint consumer roles:',provider.completions[0].body.messages.filter(m=>JSON.stringify(m).includes('Desktop feature')).map(m=>m.role))
  assert(request.includes('Linked Work · Desktop feature'),'current chat did not receive a review hint')
  assert.equal(await page.getByText('Linked Work · Desktop feature',{exact:false}).count(),0,'hidden note is visible')
}
async function approval(studio){
  const task='Check the build environment.'
  const command=`python -c "print('PERMISSION_FIXTURE')"`
  provider.scriptPrompt('worker',task,[{toolCalls:[{name:'terminal',args:{command}}]},{text:['The permission check is finished.']}])
  provider.scriptPrompt('report','The permission check is finished.',[{text:['Studio returned the decision.']}])
  await firstRequest('approval',task);await btn('Start thread').click()
  await btn('Deny').waitFor({timeout:85000});await snap('decision')
  assert.equal(await card().locator('pre').first().innerText(),command)
  await btn('Deny').click()
  await page.getByText('Studio returned the decision.',{exact:false}).first().waitFor({timeout:75000})
  await card().getByText('Sent to coordinator',{exact:true}).waitFor();await snap('denied')
  const result=provider.completions.filter(x=>x.marker==='worker').at(-1).body.messages.filter(m=>m.role==='tool')
  assert.match(JSON.stringify(result),/denied|deny|rejected/i);assert.deepEqual(sequence(),['probe','worker','worker','report'])
  assert.equal(await page.getByText(/could not be confirmed/i).count(),0)
  console.log('PASS one-shot denial on destination. No permission grants or retries.')
}
async function freezeFiles(scope,count){
  await button('Review files',scope).click()
  const drop=scope.getByRole('checkbox',{name:'Include private.txt',exact:true});await drop.click()
  assert.equal(await drop.getAttribute('aria-checked'),'false')
  const skip=scope.getByRole('checkbox',{name:'Continue without submodules',exact:true})
  await skip.waitFor({timeout:20000})
  assert(await button('Use 3 files',scope).isDisabled())
  await skip.click();await button('Use 3 files',scope).click()
  await scope.getByText(/Git LFS content missing/).first().waitFor({timeout:25000})
  assert(await btn('Start thread').isDisabled());assert.equal(sequence().length,count===1?1:4)
  if(count===1)await snap('missing-assets')
  await button('Leave out 1 missing file',scope).click()
  await snap('files-'+count);await button('Use 2 files',scope).click()
  await scope.getByText('2 files ready',{exact:false}).first().waitFor()
  await snap('selected-'+count)
}
async function projectFlow(project,studio){
  const task='Write 1.0 to version.txt and report the change.'
  const command="test ! -e private.txt && test ! -e textures.bin && test ! -e modules/audio && test -e stage.bin && printf '1.0' > version.txt && mkdir Saved && printf LOCAL_ONLY > Saved/cache.txt && git commit -am 'Update version' && printf PROJECT_OK"
  provider.scriptPrompt('worker',task,[{toolCalls:[{name:'terminal',args:{command}}]},{text:['Version file updated to 1.0.']}])
  provider.scriptPrompt('reply','Version file updated to 1.0.',[{text:['Studio returned a change for version.txt. You can review it in the card above.']}])
  await firstRequest('test-files',task,true)
  assert(await btn('Start thread').isDisabled());await freezeFiles(card(),1);assert.equal(sequence().length,1)
  await btn('Start thread').click()
  await card().getByText(/Working|transferred|Preparing worktree|Review changes|Needs you/).first().waitFor({timeout:80000})
  await snap('working')
  await Promise.race([btn('Allow once').waitFor({timeout:140000}),btn('Review changes').waitFor({timeout:140000})])
  if(await btn('Allow once').count()){
    assert.equal(await card().locator('pre').first().innerText(),command)
    await snap('approval');await btn('Allow once').click()
  }
  await btn('Review changes').click({timeout:130000});await btn('View version.txt').click()
  assert.match(JSON.stringify(provider.completions.filter(x=>x.marker==='worker').at(-1).body.messages.filter(m=>m.role==='tool')),/PROJECT_OK/)
  await card().getByText(/\+1\.0/).first().waitFor()
  await card().getByText('Skipped 1 entry on the worker.',{exact:false}).first().waitFor()
  assert.equal(await card().getByText('Saved/cache.txt',{exact:false}).count(),0)
  const parentInput=provider.completions.find(x=>x.marker==='reply')?.body.messages.filter(m=>m.role==='user').at(-1)
  assert.match(JSON.stringify(parentInput),/Skipped 1/);assert.doesNotMatch(JSON.stringify(parentInput),/LOCAL_ONLY|cache.txt/)
  assert(!fs.existsSync(project+'/Saved'));await snap('diff')
  assert.equal(await card().getByText(/used a different route/).count(),0,'Generic adapter mistaken for fallback')
  assert.equal(fs.readFileSync(project+'/version.txt','utf8'),'release candidate\n')
  const disclosure=card().getByText('Review copy & patch on Laptop',{exact:true}).first()
  await disclosure.click();await btn('Prepare review copy').click()
  const paths=disclosure.locator('..').locator('code')
  await paths.nth(1).waitFor({timeout:80000})
  const [copy,patch]=await paths.allTextContents()
  assert([copy,patch].every(p=>p.startsWith(root+'/') && fs.realpathSync(p)===p))
  assert.equal(fs.readFileSync(copy+'/version.txt','utf8'),'1.0')
  assert.match(fs.readFileSync(patch,'utf8'),/diff --git a\/version.txt b\/version.txt/)
  assert.equal(fs.readFileSync(project+'/version.txt','utf8'),'release candidate\n')
  await disclosure.click()
  assert.equal(path.basename(copy),'project');assert.equal(path.dirname(copy),path.dirname(patch))
  fs.renameSync(path.dirname(copy),path.dirname(copy)+'-disconnected')
  await btn('Hide changes').click();await btn('Review changes').click();await disclosure.click()
  await btn('Prepare review copy').waitFor();await disclosure.click()
  console.log('Verified optional review copy, Git patch and inline review after disconnection. Original unchanged.')
  await btn('Apply 1 change').click();await card().getByText('Applied to this project',{exact:false}).first().waitFor()
  assert.equal(fs.readFileSync(project+'/version.txt','utf8'),'1.0');assert.equal(fs.readFileSync(project+'/private.txt','utf8'),'REVIEW_SKIP')
  await snap('applied');assert.deepEqual(sequence(),['probe','worker','worker','reply'])
  const second='Verify the updated version and confirm private files stayed out.'
  const verify="test ! -e private.txt && test ! -e textures.bin && test ! -e modules/audio && test -e stage.bin && test \"$(cat version.txt)\" = 1.0 && printf VERIFIED_PROJECT"
  provider.scriptPrompt('verify',second,[{toolCalls:[{name:'terminal',args:{command:verify}}]},{text:['Updated file verified.']}])
  provider.scriptPrompt('confirmed','Updated file verified.',[{text:['The second worker checked version 1.0.']}])
  await btn('Send updated project').click()
  await card().getByLabel('Next worker').selectOption({label:'Studio · default'})
  await card().getByLabel('Next task').fill(second);await btn('Continue to review').click()
  await freezeFiles(card(),2);await btn('Start thread').click()
  await page.getByText('The second worker checked version 1.0.',{exact:false}).first().waitFor({timeout:120000})
  const results=provider.completions.filter(x=>x.marker==='verify').at(-1).body.messages.filter(m=>m.role==='tool')
  assert.match(JSON.stringify(results),/VERIFIED_PROJECT/)
  assert.deepEqual(sequence(),['probe','worker','worker','reply','verify','verify','confirmed'])
  await card().getByText('Sent to coordinator',{exact:true}).nth(1).waitFor();await snap('verified-again')
  console.log('PASS commit, file selection, apply and second profile verified updated bytes')
}
async function main(){
  fs.mkdirSync(runtime,{recursive:true,mode:0o700})
  const revision=staged()
  provider=await startScriptedProvider();api=await catalog(provider)
  // Desktop can discover its own local gateway after the two remotes.
  // Prepare that profile too, so only the two bare Studio profiles need review.
  const first=sandbox('home');prepareProfile(first,'',scenario==='picker' || scenario==='review')
  if(scenario==='travel')return travel(first)
  if(scenario==='batch')return batchFlow(first)
  if(launchCase)return launchFlow(first)
  if(scenario==='picker')return pickerFlow(first)
  if(scenario==='offline'){
    execFileSync(python,['-m','hermes_cli.main','plugins','enable','hermes-linked-work'],
      {cwd:stock,env:envFor(first),stdio:['ignore','ignore','pipe'],timeout:120000})
  }else if(scenario!=='setup')await tracked(first,revision)
  const studio=await remote('Studio',true)
  history(first)
  const project=path.join(first.home,'launch-demo')
  fs.writeFileSync(project+'/version.txt','release candidate\n');fs.writeFileSync(project+'/private.txt','REVIEW_SKIP')
  fs.writeFileSync(project+'/stage.bin',Buffer.alloc(4131881,35))
  if(scenario==='project'){
    const git=(...args)=>execFileSync('git',['-C',project,...args],{env:{PATH:process.env.PATH,HOME:root,
      GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}})
    git('init','--quiet','--template=','-b','main')
    git('update-index','--add','--cacheinfo','160000,'+'1'.repeat(40)+',modules/audio')
    fs.writeFileSync(project+'/textures.bin','version https://git-lfs.github.com/spec/v1\noid sha256:'+'1'.repeat(64)+'\nsize 1000000000\n')
  }
  await start(first,[{id:'local',kind:'local',label:'Laptop'},studio.connect('home')],scenario==='setup'?revision:null)
  if(scenario==='quick')return quickStart(first,studio,revision)
  if(scenario==='offline')return offlineFlow(first,studio)
  if(['project','approval'].includes(scenario))await configureSource()
  if(scenario==='setup' || scenario==='https')return setup(first,studio,revision)
  if(scenario==='approval')return approval(studio)
  return projectFlow(project,studio)
}
try {
  await main();assert.deepEqual(errors,[])
} catch(e){
  console.error('Failure',e.name,String(e.message).split('Call log:')[0].slice(0,320))
  if(page){
    console.log('Command matches',await page.evaluate(()=>[...document.querySelectorAll('body *')]
      .filter(x=>x.textContent?.trim()==='Manage linked devices' && x.getBoundingClientRect().width)
      .slice(-5).map(x=>[x.tagName,x.getAttribute('role'),x.getAttribute('data-slot'),x.getAttributeNames().filter(n=>n.includes('select') || n.includes('cmdk')),x.getAttribute('data-value')?.startsWith('Manage linked devices')])).catch(()=>[]))
    console.log('Location',await page.evaluate(()=>location.hash.split('?')[0].replace(/^#\/local-.*/, 'chat')).catch(()=>''))
    console.log('Plugin switches',await page.getByRole('switch').evaluateAll(t=>t.map(x=>[x.getAttribute('aria-label'),x.getAttribute('aria-checked')]).filter(v=>/linked/i.test(v[0]))).catch(()=>[]))
    await snap('failure').catch(()=>{})
  }
  process.exitCode=1
} finally {
  for(const g of gates)g.open()
  await close()
  for(const r of remotes)await r.kill()
  for(const b of boxes)b.cleanup()
  if(gitService && gitService.exitCode==null){const ended=once(gitService,'exit');gitService.stdin.end();await ended}
  api?.close();await provider?.close();fs.rmSync(root,{recursive:true,force:true})
}
