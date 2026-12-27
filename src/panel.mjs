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

function setupLabel(sources,device) {
  const same=sources.filter(s=>s.label===device.label)
  const index=same.findIndex(s=>s.connectionId===(device.route?.connectionId || device.connectionId))
  return same.length>1 && index>=0?`${device.label} · device ${index+1}`:device.label
}

function SetupList({runtime,compact=false,scope}) {
  useValue(signal)
  const all=runtime.rows(),revision=runtime.revision(),busy=runtime.busy()
  const rows=scope?all.filter(row=>scope.includes(row)):all
  const selected=rows.filter(r=>r.selected && setupActionable(r))
  const reviews=[...new Map(selected.filter(r=>r.review).map(r=>[JSON.stringify(r.review),r.review])).values()]
  const label=selected.every(r=>r.state==='update')?'Update':'Enable'
  const issue=runtime.failed()?'Could not refresh the connected profiles. Check your connection.':null
  const caption=row=>setupLabel(runtime.fleet().sources,row)
  const apply=()=>void runtime.apply(revision,scope).catch(()=>warn('Review the setup results and check again.'))
  const count=selected.length
  const containsActions=rows.some(setupActionable)
  const visible=setupRows(rows,compact)
  const summary=visible.length===rows.length?plural(rows.length,'profile'):`${rows.length-visible.length} ready · ${visible.length} to review`
  const rowsUI=h('div',{style:{maxHeight:compact?128:385,overflow:'auto'}},...visible.map(i=>{
    const r=rows[i]
    const name=r.route?`${caption(r)} · ${r.route.targetProfile}`:r.label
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
    ...reviews.map(r=>h('div',{key:JSON.stringify(r),style:{...line,...note,margin:0,paddingBlock:10}},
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

function LinkedFooter({runtime,registry}) {
  useValue(signal)
  const [open,setOpen]=useState(false),[listed,setListed]=useState(false)
  const pinned=useRef(false),timer=useRef(),trigger=useRef(null)
  useEffect(()=>{
    setListed(!!trigger.current?.closest('[data-slot="sidebar-status"]'))
    return ()=>clearTimeout(timer.current)
  },[])
  const cancel=()=>clearTimeout(timer.current)
  const close=()=>{cancel();pinned.current=false;setOpen(false)}
  const leave=e=>{
    cancel()
    if(!pinned.current && e.pointerType!=='touch')timer.current=setTimeout(close,250)
  }
  const toggle=e=>{
    e.preventDefault()
    cancel()
    if(pinned.current)return close()
    pinned.current=true;setOpen(true)
  }
  const enabled=runtime.settings.enabled(),rows=runtime.rows(),sources=runtime.fleet().sources
  const online=sources.filter(s=>s.reachable).length
  const review=rows.filter(r=>setupActionable(r)?r.selected:!['ready','next-chat','excluded','offline','working'].includes(r.state))
  const issue=runtime.failed() || !!runtime.pendingPolicies()
  const attention=enabled && (issue || review.length>0)
  const state=!enabled?'Paused':issue?'Check settings':runtime.applying()?'Setting up…':
    review.length?plural(review.length,'profile')+' to review':runtime.busy()?'Checking…':online?'Ready':'Offline'
  const color=attention?'var(--portal-status-pending, var(--ui-orange))':muted
  const detail=issue?'Some profile checks did not finish.':review.length && review.every(r=>['install','source','inspect'].includes(r.state))?
    'Setup is optional for text tasks.':null
  const trusted=sources.filter(s=>s.installId && runtime.autoProfiles(s.installId)).length
  return h(SDK.Popover,{open,onOpenChange:next=>{if(!next)close()}},
    h(SDK.PopoverTrigger,{asChild:true},h('button',{
      ref:trigger,type:'button','aria-label':'Linked Work: '+state,'data-tone':attention?'review':'normal',
      style:{display:'inline-flex',alignItems:'center',gap:6,paddingInline:5,cursor:'pointer'},
      onPointerEnter:e=>{cancel();if(!e.buttons && e.pointerType!=='touch' && !pinned.current)timer.current=setTimeout(()=>setOpen(true),200)},
      onPointerDown:cancel,onPointerLeave:leave,onClick:toggle,
    },h(Codicon,{name:'git-merge',size:14,style:{color}}),listed && 'Linked Work · '+state)),
    h(SDK.PopoverContent,{side:'top',align:'start',sideOffset:6,'aria-label':'Linked Work status',
      style:{width:284,maxWidth:'calc(100vw - 24px)',padding:12,fontSize:12},
      onPointerEnter:cancel,onPointerLeave:leave,onOpenAutoFocus:e=>{if(!pinned.current)e.preventDefault()},
      onCloseAutoFocus:e=>{if(!pinned.current)e.preventDefault()},onFocusCapture:()=>{cancel();pinned.current=true}},
      h('div',{style:{...flex,gap:8}},h(Codicon,{name:'git-merge',size:16,style:{color}}),
        h('strong',{style:{fontSize:13,fontWeight:600}},'Linked Work')),
      h('div',{style:{marginBlock:10,lineHeight:1.55}},
        h('div',{role:'status',style:{color:attention?color:'inherit',fontWeight:500}},state),
        enabled && h('div',{style:{color:muted}},plural(online,'device')+' online · '+plural(rows.filter(r=>r.route && r.state!=='excluded').length,'profile')),
        enabled && detail && h('div',{style:{color:muted}},detail),
        enabled && (runtime.everywhere()?h('div',{style:{color:muted}},'Automatic setup everywhere'):
          trusted>0 && h('div',{style:{color:muted}},'Auto-setup on '+plural(trusted,'device')))),
      h(ThreadBack,{runtime,registry,close}),
      h(Button,{variant:'secondary',size:'sm',style:{width:'100%'},onClick:()=>{close();openSettings()}},icon('settings-gear'),'Open settings')))
}

function ThreadBack({runtime,registry,close}) {
  useValue(signal)
  const owner=useValue(host.state.focusedSessionOwner)
  const sid=useValue(host.state.focusedStoredSessionId)
  const back=coordinatingChat(runtime,registry,owner,sid)
  if(back)return h('div',{style:{...flex,padding:'3px 8px',gap:6,fontSize:13,flexWrap:'wrap'}},
    icon('git-merge'),h('span',{style:{...grow,color:muted,overflowWrap:'anywhere'}},back.title?back.title+' · Linked thread':'Linked thread'),
    ghost('Back to '+(back.label || back.route.targetProfile),()=>{
      const current=focused(sid,owner) && coordinatingChat(runtime,registry,owner,sid)
      close()
      if(current && current.stored===back.stored && sameRoute(current,back))void openThread(current)
      else warn('The linked connection changed. Reconnect and try again.')
    },{title:'Open coordinating chat · '+back.route.targetProfile}))
  return null
}

function EverywhereSwitch({runtime}) {
  const [preview,setPreview]=useState(null),[checking,setChecking]=useState(false)
  const [problem,setProblem]=useState('')
  const grant=runtime.everywhere(),review=preview?.review
  const toggle=async on=>{
    setProblem('');setPreview(null)
    try {
      if(!on){runtime.disableEverywhere();return}
      setChecking(true);setPreview(await runtime.reviewEverywhere())
    } catch {setProblem('Could not verify the package. Check your local connection and the plugin source in Advanced.')}
    finally {setChecking(false)}
  }
  const confirm=async()=>{
    setPreview(null)
    try {await runtime.enableEverywhere(preview)}
    catch {setProblem('Could not save this decision. Check settings and review again.')}
  }
  const label='Automatically enable everywhere'
  return h('div',null,
    h('div',{style:flatRow},title(label,checking?'Verifying the release…':grant?
      `On for current and future profiles · ${grant.sha.slice(0,10)}. Turn off to stop future setup.`:
      'Set up Linked Work on existing and new profiles, including devices you connect later.'),
      h(Switch,{'aria-label':label,checked:!!grant,disabled:!grant && (checking || runtime.busy() || !!preview),
        onCheckedChange:v=>void toggle(v)})),
    problem && h('p',{role:'alert',style:note},problem),
    review && !grant && h('section',{'aria-label':'Confirm automatic setup',style:{...panelBox,padding:16,marginTop:0}},
      h('strong',null,'Enable on current and future devices?'),
      h('p',{style:{marginBlock:8}},'This Desktop will install and enable the release below without asking again, including on new gateways and when devices reconnect. Only continue if you manage these devices.'),
      h('div',{style:{...note,marginBlock:10}},
        h('div',null,review.fields.identifier || 'Hermes catalog · '+review.fields.catalog_name),
        h('code',null,review.sha),
        review.capabilities.length>0 && h('div',null,'Capabilities: ',review.capabilities.join(', '))),
      h('p',{style:note},'Skipped, excluded and inactive profiles stay off. This replaces per-device setup rules. No automatic updates, file sharing or permission changes.'),
      h('div',{style:{...flex,marginTop:14,justifyContent:'flex-end'}},ghost('Cancel',()=>setPreview(null)),
        h(Button,{size:'sm',disabled:runtime.busy(),onClick:()=>void confirm()},'Enable everywhere'))))
}

function ProfileSummary({runtime}) {
  const profiles=runtime.rows().filter(r=>r.route),sources=runtime.fleet().sources
  const ready=profiles.filter(r=>readyRow(r) && r.state!=='update').length
  const offline=sources.filter(s=>!s.reachable).length
  const status=runtime.failed() || runtime.pendingPolicies()?'Check settings':runtime.applying()?'Setting up…':
    runtime.busy()?'Checking…':offline?plural(offline,'device')+' offline':
    !profiles.length?'No connected profiles':ready===profiles.length?'All ready':ready+' ready'
  return h('details',{style:{borderTop:border}},
    h('summary',{style:{cursor:'pointer',paddingBlock:14}},
      h('span',{style:{fontWeight:550}},'Profiles and devices'),
      h('span',{style:{...note,marginInlineStart:16}},
        [plural(sources.length,'device'),plural(profiles.length,'profile'),status].join(' · '))),
    h(SetupList,{runtime}))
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
    enabled && h(EverywhereSwitch,{runtime}),
    problem && h('p',{role:'alert',style:note},problem),
    runtime.pendingPolicies()>0 && h('div',{role:'status',style:line},
      title('Permissions unconfirmed',`Waiting for ${plural(runtime.pendingPolicies(),'profile')}. Desktop will check again without granting access.`),
      ghost('Check now',()=>void runtime.scan(),{disabled:runtime.busy()})),
    sources.some(s=>!s.reachable) && h('p',{style:note},'Offline devices may still be working. Reconnect to confirm settings.'),
    enabled && h('div',null,
      h(ProfileSummary,{runtime}),
      h('details',{style:{borderTop:border,paddingBlock:14}},h('summary',{style:{cursor:'pointer',fontWeight:550}},'Advanced'),
        h('p',{style:note},'Turn off a device to exclude it from automatic setup and linked tasks.'),
        ...sources.filter(s=>s.installId).map(s=>h('div',{key:s.connectionId,style:flatRow},icon('device-desktop'),
          title(setupLabel(sources,s),s.reachable?plural(runtime.fleet().agents.filter(a=>a.connectionId===s.connectionId).length,'profile'):'Offline'),
          h(Switch,{checked:settings.allows(s.installId),disabled:busy,'aria-label':'Use '+setupLabel(sources,s),
            onCheckedChange:v=>void change(()=>runtime.exclude(s.installId,!v))}))),
        ...sources.filter(s=>s.installId && runtime.autoProfiles(s.installId)).map(s=>
          h('div',{key:'future-'+s.connectionId,style:flatRow},icon('git-merge'),
            title('Auto-setup on '+setupLabel(sources,s),'Enabled for new profiles · release '+runtime.autoProfiles(s.installId).sha.slice(0,10)),
            ghost('Turn off',()=>void change(()=>runtime.revokeAutoProfiles(s.installId)),{'aria-label':'Turn off auto-setup on '+setupLabel(sources,s)}))),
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
