// Included in the single-file renderer by build.mjs. Use the same atoms and primitives as the chat.
import { Switch, Checkbox, Input, COMPOSER_AREAS } from '@hermes/plugin-sdk'
import { address, setupRows } from './setup.mjs'

const panelBox={border,borderRadius:12,marginBlock:12,maxWidth:680,fontSize:14,lineHeight:1.42,overflow:'hidden',overflowWrap:'anywhere'}
const flatRow={...line,paddingInline:0}
const textSelect={border,borderRadius:8,background:'var(--ui-bg-primary, var(--background))',font:'inherit',fontSize:13,
  color:'inherit',padding:'6px 9px',maxWidth:'100%',minWidth:100,textOverflow:'ellipsis'}
const ghost=(label,action,extra={})=>h(Button,{size:'sm',variant:'ghost',onClick:action,...extra},label)
const plural=(n,noun)=>`${n} ${noun}${n===1?'':'s'}`
const setupMessages={
  ready:'Ready',install:'Install & enable',enable:'Enable',disabled:'Disabled by you',excluded:'Not available for delegation',
  'next-chat':'Ready · new tools appear in the next chat',working:'Applying…',offline:'Offline · check again on reconnect',
  permission:'Administrator access needed',changed:'Profile or package changed · check again',
  source:'Needs a package source',inspect:'Cannot verify this release · check the source',
  restart:'Enabled · restart this gateway or check dependencies',unavailable:'Cannot check this profile · reconnect or review access',
  unconfirmed:'No confirmation · check before retrying',legacy:'Incompatible · update in Plugins',
  update:'Update available',review:'Review in Settings → Plugins',ambiguous:'Conflicting profiles · resolve in Connections',
}
const setupActionable=r=>['install','enable','disabled','update'].includes(r.state)
const setupCount=rows=>rows.filter(r=>r.selected && setupActionable(r)).length
const setupKeys=rows=>JSON.stringify(rows.filter(r=>setupActionable(r) || r.state==='source').map(r=>[address(r),r.state,r.review?.sha || r.updateTarget]))

function SetupList({runtime,compact=false,scope}) {
  useValue(signal)
  const all=runtime.rows(),revision=runtime.revision(),busy=runtime.busy()
  const rows=scope?all.filter(row=>scope.includes(row)):all
  const selected=rows.filter(r=>r.selected && setupActionable(r))
  const reviews=[...new Map(selected.filter(r=>r.review).map(r=>[r.review.sha,r.review])).values()]
  const label=selected.every(r=>r.state==='update')?'Update':'Enable'
  const issue=runtime.failed()?'Could not refresh the connected profiles. Check your connection.':null
  const apply=()=>void runtime.apply(revision,scope).catch(()=>warn('Review the setup results and check again.'))
  const count=selected.length
  const containsActions=rows.some(setupActionable)
  const visible=setupRows(rows,compact)
  const summary=visible.length===rows.length?plural(rows.length,'profile'):`${rows.length-visible.length} ready · ${visible.length} to review`
  const rowsUI=h('div',{style:{maxHeight:compact?128:385,overflow:'auto'}},...visible.map(i=>{
    const r=rows[i]
    const name=r.route?`${r.label} · ${r.route.targetProfile}`:r.label
    return h('div',{key:r.route?address(r)+i:name,style:{...line,paddingBlock:10}},
      r.route?h(AgentOrb,{size:25,profile:r.route.profile,connectionId:r.route.connectionId}):icon('remote'),
      title(name,[setupMessages[r.state] || 'Check this profile',r.version && `v${r.version}`].filter(Boolean).join(' · ')),
      setupActionable(r)?h(Checkbox,{'aria-label':'Select '+name,checked:!!r.selected,disabled:busy,
        onCheckedChange:v=>runtime.select(all.indexOf(r),v===true)}):
        h('span',{style:{color:readyRow(r)?accent:muted}},icon(readyRow(r)?'check':r.state==='working'?'sync':'circle-outline')))
  }))
  return h('section',{'aria-label':'Linked Work setup',style:panelBox},
    header(runtime.applying()?'Setting up profiles…':containsActions?'Set up Linked Work':'Linked Work profiles',busy?'Checking…':summary),
    issue?h('div',{role:'alert',style:line},issue):rowsUI,
    ...reviews.map(r=>h('div',{key:r.sha,style:{...line,...note,margin:0,paddingBlock:10}},
      h('div',null,'Runs this plugin on the selected profiles.'),
      h('details',null,h('summary',{style:{cursor:'pointer'}},r.fields.catalog_name?'Hermes catalog':r.fields.identifier?.startsWith('file:')?'Local Git package':r.fields.identifier,' · ',r.sha.slice(0,10)),
        h('div',null,r.fields.identifier || r.fields.catalog_name),h('code',null,r.sha)),
      r.capabilities.length>0 && h('div',null,'Capabilities: ',r.capabilities.join(', ')),
      r.notice && h('span',null,r.notice))),
    rows.some(r=>r.state==='source') && h('div',{style:line},title('Choose a release source','Install from a Git source or select it in Linked Work settings.'),
      compact && ghost('Settings',openSettings)),
    count>0 && h('div',{style:{...note,padding:'6px 16px'}},runtime.settings.read().deviceNames===true?
      'Agents can ask for the names of selected profiles. Change in Advanced.':
      'Device discovery is off. You can still name a destination in chat.'),
    h('div',{style:line},h('span',{style:{...grow,...note}},
      rows.some(r=>r.state==='next-chat')?'You can launch reviewed work here. New agent tools load in a fresh chat.':
        'A worker can take a text task without this plugin. Projects and automatic handover need it.'),
      ghost('Check again',()=>void runtime.scan(),{disabled:busy}),
      count>0 && h(Button,{size:'sm',disabled:busy || !!issue,onClick:apply},
          `${label} on ${plural(count,'profile')}`)))
}

function SetupNotice({runtime}) {
  useValue(signal)
  const [expanded,setExpanded]=useState(false)
  const rows=runtime.rows(),signature=setupKeys(rows)
  const owner=useValue(host.state.focusedSessionOwner)
  const sid=useValue(host.state.focusedStoredSessionId)
  const back=runtime.parentFor(owner,sid)
  if(back)return h('div',{style:{...flex,padding:'3px 8px',gap:6,fontSize:13,flexWrap:'wrap'}},
    icon('link'),h('span',{style:{...grow,color:muted,overflowWrap:'anywhere'}},back.title+' · Linked thread'),
    ghost('Back to '+back.label,()=>{
      const current=runtime.parentFor(host.state.focusedSessionOwner.get(),host.state.focusedStoredSessionId.get())
      if(current && current.stored===back.stored && sameRoute(current,back))void openThread(current)
      else warn('The linked connection changed. Reconnect and try again.')
    },{title:'Open coordinating chat · '+back.route.targetProfile}))
  if(!runtime.settings.enabled())return null
  // Missing receivers are optional for text. Ask in the task card when files
  // need one; keep new connections discoverable in Manage linked devices.
  const origin=rows.find(r=>r.route && owns(r.route,owner))
  if(!expanded && readyRow(origin) && !rows.some(r=>r.selected && ['enable','update'].includes(r.state)))return null
  const count=setupCount(rows)
  const missing=rows.filter(r=>r.state==='source').length
  if(!expanded && (runtime.storage.get('dismissed',null)===signature || (!count && !missing)))return null
  return h('div',{style:{padding:'4px 8px',maxHeight:'min(440px, 60vh)',overflow:'auto'}},
    h('div',{style:{...flex,flexWrap:'wrap',fontSize:13}},icon('git-merge'),
      h('span',{style:grow},'Linked Work',count?' · '+plural(count,'profile')+' to set up':''),
      ghost(expanded?'Hide':'Review profiles',()=>setExpanded(!expanded)),
      ghost('Dismiss',()=>{runtime.storage.set('dismissed',signature);setExpanded(false);refresh()})),
    expanded && h(SetupList,{runtime,compact:true}))
}

function LinkedSettings({runtime,legacy}) {
  useValue(signal)
  const {settings}=runtime
  const enabled=settings.enabled(),sources=runtime.fleet().sources
  const [value,setValue]=useState(settings.read().repository || '')
  const [problem,setProblem]=useState(''),[busy,setBusy]=useState(false)
  const change=async op=>{
    if(busy)return
    setBusy(true);setProblem('')
    try {
      const partial=await op()
      // Another profile awaiting a read must not hide a missed change.
      if(partial?.length)setProblem('Last change saved here. Could not confirm on '+partial.join(', ')+'. Reconnect and check before switching devices.')
    } catch {setProblem('Could not confirm the change. Check your connections.')}
    finally {setBusy(false)}
  }
  return h('section',{style:{maxWidth:680,margin:'12px 0',paddingBottom:30,fontSize:14}},
    h('div',{style:{...flatRow,borderTop:'none'}},title('Linked Work','Start and follow tasks from an ordinary chat. Each profile keeps its permissions.'),
      h(Switch,{checked:enabled,disabled:busy,'aria-label':'Enable Linked Work',onCheckedChange:v=>void change(()=>runtime.setEnabled(v))})),
    problem && h('p',{role:'alert',style:note},problem),
    runtime.pendingPolicies()>0 && h('div',{role:'status',style:line},
      title('Permissions unconfirmed',`Waiting for ${plural(runtime.pendingPolicies(),'profile')}. Desktop will check again without granting access.`),
      ghost('Check now',()=>void runtime.scan(),{disabled:runtime.busy()})),
    sources.some(s=>!s.reachable) && h('p',{style:note},'Offline devices may still be working. Reconnect to confirm settings.'),
    enabled && h('div',null,
      ...sources.filter(s=>s.installId).map(s=>h('div',{key:s.connectionId,style:flatRow},icon('device-desktop'),
        title(s.label,s.reachable?plural(runtime.fleet().agents.filter(a=>a.connectionId===s.connectionId).length,'profile'):'Offline'),
        h(Switch,{checked:settings.allows(s.installId),disabled:busy,'aria-label':'Use '+s.label,
          onCheckedChange:v=>void change(()=>runtime.exclude(s.installId,!v))}))),
      h(SetupList,{runtime}),
      h('details',{style:{paddingBlock:12}},h('summary',{style:{cursor:'pointer'}},'Advanced'),
        h('div',{style:flatRow},title('Device names','Let agents in focused chats discover the enabled names shown here. Turn off and on to approve renamed devices.'),
          h(Switch,{'aria-label':'Share device names',checked:settings.read().deviceNames===true,
            onCheckedChange:v=>void change(()=>runtime.shareLabels(v))})),
        h('div',{style:flatRow},title('Chat hints','Explain the review card to the model on new cross-device requests, including in existing chats.'),
          h(Switch,{'aria-label':'Chat hints',checked:settings.read().hints!==false,onCheckedChange:v=>void change(()=>settings.hints(v))})),
        h('div',{style:{...flatRow,borderTop:'none'}},title('Plugin source','Leave blank to use the installed Git or catalog release. Never paste credentials.')),
        h('div',{style:flex},h(Input,{placeholder:'HTTPS Git URL','aria-label':'Package repository',type:'url',value,onChange:e=>setValue(e.target.value)}),
          h(Button,{size:'sm',variant:'outline',disabled:runtime.applying(),onClick:()=>{
            try{settings.setSource(value.trim());setProblem('');void runtime.scan()}
            catch{setProblem('Use a clean HTTPS Git URL without a token, username or password.')}
          }},'Check source')),
        runtime.files?.settings?.(runtime),
        legacy.list().length>0 && h('div',null,h('p',{style:note},'Existing v0.3 links · removing a link suspends its legacy relays.'),
          ...legacy.list().map(l=>h('div',{key:l.id,style:flatRow},title(l.fromLabel,l.toLabel),ghost('Remove',()=>{legacy.remove(l.id);refresh()})))))))
}
