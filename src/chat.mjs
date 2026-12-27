import { rowPresentation, reviewMode } from './auto.mjs'
import { startReviewed, resumeReviewed, attachJobs } from './handoff.mjs'
import { pluginRequest, boundedMap, targetsOf, address, locate, reviewTarget, workerReadiness } from './setup.mjs'
import { routeLabel, chosenRoute, pickKey, fetchModels } from './models.mjs'
import { normalizeItems } from './core.mjs'

function RouteChoice({target,item,choice,change,revision,suspended}) {
  const [detail,setDetail]=useState(false)
  const query=useQuery({queryKey:[id,'models',target.install,target.route,revision],
    queryFn:()=>fetchModels(host,target),enabled:!suspended,staleTime:60000,retry:false})
  const data=query.isError?undefined:query.data
  const catalog=data || []
  const {auto:automatic,row,pick,unmet}=chosenRoute(catalog,choice,item)
  const requested=[item.provider,item.upstream,item.model,item.reasoning,item.context].filter(Boolean).join(' · ')
  const unresolved=!row && !!requested && !choice?.defaulted
  const show=detail || unresolved || !!choice?.manual
  const current=catalog.find(c=>c.current)
  const effort=pick?.reasoning || ''
  const value=row?pickKey(row):unresolved?'':'default'
  const list=automatic.state==='choose' && !detail && !choice?.manual?automatic.matches:catalog
  const label=row?routeLabel({...row,reasoning:effort}):current?'Model · '+current.model+' (default)':'Model · profile default'
  return h('div',{style:{display:'flex',flexWrap:'wrap',alignItems:'center',gap:6,paddingTop:6}},
    !show && h('button',{type:'button',style:{...flex,color:muted,gap:6,fontSize:12,cursor:'pointer',textAlign:'left'},
      onClick:()=>setDetail(true),'aria-label':'Change model · '+item.title},icon('symbol-misc'),label,icon('chevron-down')),
    show && requested && h('span',{style:{...note,width:'100%'}},'Requested: ',requested),
    show && (query.isPending?h('span',{style:note},'Checking the destination catalog…'):query.isError?
      ghost('Retry model lookup',()=>void query.refetch()):h('div',{style:{...flex,flexWrap:'wrap',gap:6,maxWidth:'100%'}},
        h('select',{style:textSelect,'aria-label':'Model · '+item.title,value,
          onChange:e=>{const key=e.target.value;change({catalog,manual:key!=='default'?key:null,defaulted:key==='default'});setDetail(true)}},
          unresolved && h('option',{value:'',disabled:true},automatic.state==='choose'?'Choose a matching model':'No exact match · choose a model'),
          h('option',{value:'default'},'Profile default'),
          ...list.map(m=>h('option',{key:pickKey(m),value:pickKey(m)},`${m.name} · ${m.model}`))),
        unmet && h('div',{style:note,role:'alert'},'This route does not offer the requested reasoning. ',
          ghost('Use model default',()=>change({catalog,manual:pickKey(row),effort:''}))),
        row?.efforts.length>0 && !unmet && h('select',{style:textSelect,'aria-label':'Reasoning · '+item.title,value:effort,
          onChange:e=>change({catalog,manual:pickKey(row),effort:e.target.value})},
          h('option',{value:''},'Default reasoning'),...row.efforts.map(t=>h('option',{key:t,value:t},t))),
        !detail && list!==catalog && ghost('Show all',()=>setDetail(true)),
        detail && !choice?.manual && !unresolved && ghost('Done',()=>setDetail(false)))),
    h(CatalogSync,{data,change,choice,revision}))
}

// Keep a parent-held selection tied to this exact inventory. Do not mount per-row listeners globally.
function CatalogSync({data,change,choice,revision}) {
  useEffect(()=>{
    if(data!==choice?.catalog || (data && choice?.revision!==revision))change({...choice,catalog:data})
  },[data,revision])
  return null
}

function ReviewBatch({runtime,parent,batch,items,after,owner,manual,recordKey,registry,suspended}) {
  const [picks,pickModel]=useState({}),[busy,setBusy]=useState(false)
  const [project,setProject]=useState(null),[error,setError]=useState(''),lock=useRef(false)
  const fleet=runtime.fleet(),targets=targetsOf(fleet),revision=runtime.revision()
  const eligible=targets.filter(t=>runtime.settings.allows(t.install,t.route.targetProfile) &&
    locate(targets,t.install,t.route.targetProfile) && targets.filter(other=>owns(other.route,t.route)).length===1)
  const routes=items.map(item=>options(fleet,item).map(r=>eligible.find(t=>owns(t.route,r))).filter(Boolean))
  // The full roster stays in Desktop. Never infer a choice from a lone fallback
  // or silently substitute another installation when the fleet changes.
  const caption=t=>`${t.label} · ${t.route.targetProfile}`
  const picker=eligible.filter(t=>eligible.filter(other=>caption(t)===caption(other)).length===1)
  const [profiles,pickProfile]=useState(()=>routes.map(list=>reviewTarget(list)))
  const [pickedHere,setPickedHere]=useState({})
  const fallback=routes.map((list,i)=>!list.length || pickedHere[i])
  const chosen=routes.map((list,i)=>profiles[i] && reviewTarget(pickedHere[i]?picker:list,profiles[i]))
  const keys=chosen.map((t,i)=>t?JSON.stringify([i,t.install,t.route,t.label]):'')
  const models=keys.map(k=>picks[k])
  const choices=chosen.map((target,i)=>{
    // Keep an explicit override through a refresh, never its expired catalog.
    const catalog=models[i]?.revision===revision?models[i].catalog:undefined
    const pick=chosenRoute(catalog||[],models[i],items[i]).pick
    const needsFiles=project?project.selected[i]:items[i].project==='current'
    const workspace=needsFiles?project?.spec:undefined
    const receiver=target && runtime.rows().find(r=>r.route && address(r)===address(target))
    return {target,pick,workspace,receiver,readiness:manual?'ready':workerReadiness(receiver,needsFiles)}
  })
  const wantsProject=items.some(i=>i.project==='current')
  const hasProject=!!project?.selected?.some(Boolean)
  const setupScope=choices.filter(c=>c.target && c.readiness==='setup').map(c=>c.receiver)
  const possible=!suspended && choices.every(({target,pick,readiness})=>target && pick && ['ready','worker'].includes(readiness)) && (!hasProject || !!project?.spec) &&
    (!wantsProject || !!project) && !runtime.failed() && !runtime.applying()
  const confirm=async()=>{
    if(lock.current || !possible)return
    lock.current=true;setBusy(true);setError('')
    try {
      const current=()=>focused(parent.stored,owner)
      insist(current())
      if (manual) {
        insist(!hasProject && choices.every(c=>!c.pick.model))
        await verify(host,parent)
        for (const {target} of choices)await verify(host,target)
        const digest=await fingerprint(items)
        insist(current() && registry.reserve(recordKey,parent,digest))
        const receipts=await boundedMap(choices,4,({target},i)=>start(host,target,items[i],()=>
          runtime.active() && [parent,target].every(t=>runtime.settings.allows(t.install,t.route.targetProfile))))
        insist(registry.finish(recordKey,receipts));refresh()
      } else {
        await startReviewed(runtime,{parent,batch,items,choices,focused:current})
        void runtime.pump()
      }
      await after()
    } catch (e) {
      setError(e?.linkedReason || 'Could not verify every profile and model. Check the original batch before retrying.')
      await after()
    } finally {lock.current=false;setBusy(false)}
  }
  const count=items.length
  return h('div',null,
    header(manual?'Manual forwarding':'Review linked work',plural(count,'thread')),
    ...items.map((item,i)=>{
      const target=chosen[i],k=keys[i]
      return h('div',{key:i,style:{...line,alignItems:'flex-start'}},
        target?h(AgentOrb,{size:28,profile:target.route.profile,connectionId:target.route.connectionId}):icon('device-desktop'),
        h('div',{style:grow},
          h('div',{style:{...flex,flexWrap:'wrap'}},title(item.title,target?'Runs on '+target.label:
            fallback[i]?[item.machine,item.profile].filter(Boolean).join(' · ') || 'Choose a destination':'Runs on '+routes[i][0].label),
            fallback[i] ? (picker.length?h('select',{style:{...textSelect,width:'100%'},
              'aria-label':'Device and profile · '+item.title,disabled:busy,size:Math.min(picker.length+1,6),
              value:target?String(picker.indexOf(target)):'',onChange:e=>{
                const next=picker[e.target.value]
                if(!next)return
                setPickedHere(old=>({...old,[i]:true}))
                pickProfile(old=>({...old,[i]:next}))
              }},h('option',{value:'',disabled:true},'Choose device and profile'),
              ...picker.map((t,j)=>h('option',{key:address(t),value:String(j)},caption(t)))):
              h('span',{style:note},'No unique connected profiles available. Check the connection.')):
            h('select',{style:textSelect,'aria-label':'Profile · '+item.machine,disabled:busy,value:target?.route.targetProfile||'',
              onChange:e=>{
                const next=routes[i].find(t=>t.route.targetProfile===e.target.value)
                pickProfile(old=>({...old,[i]:next}))
              }},
              !target && h('option',{value:'',disabled:true},'Choose profile'),
              ...routes[i].map(({route:r})=>h('option',{key:r.targetProfile,value:r.targetProfile},r.targetProfile)))),
          h('div',{style:{fontSize:13,whiteSpace:'pre-wrap',marginTop:8,overflowWrap:'anywhere',maxHeight:160,overflowY:'auto'}},item.task),
          target && !manual && h(RouteChoice,{key:k,revision,suspended,target,item,choice:models[i],
            change:value=>pickModel(old=>({...old,[k]:{...value,revision}}))}),
          target && choices[i].readiness==='worker' && h('div',{style:note},'Worker only · return to this Desktop for replies. No project transfer.'),
          target && choices[i].readiness==='unsupported' && h('div',{style:note},'This profile cannot receive project files. Remove the project or choose another profile.'),
          target && choices[i].readiness==='blocked' && h('div',{style:fileRow},
            h('span',{style:note},setupMessages[choices[i].receiver?.state] || 'Check this profile.'),ghost('Settings',openSettings))))
    }),
    setupScope.length>0 && h(SetupList,{runtime,compact:true,scope:setupScope}),
    !manual && runtime.files?.chooser?.({parent,runtime,items,choices,value:project,change:setProject,busy}),
    h('div',{style:line},
      h('span',{style:{...note,...grow,margin:0},role:error?'alert':undefined},error || (manual?'You forward the replies. No project or model overrides.':
        'Replies return here. This agent can follow up or stop work. Each profile keeps its permissions and uses its own credits.')),
      h(Button,{size:'sm',disabled:busy || !possible || (manual && (hasProject || choices.some(c=>c.pick?.model))),onClick:()=>void confirm()},
        busy?'Starting…':count===1?'Start thread':count===2?'Start both threads':`Start ${count} threads`)))
}

function LinkedRow({runtime,parent,row,item}) {
  const [busy,setBusy]=useState(false)
  const issue=runtime.issue(parent,row)
  const stop=async()=>{
    if(busy || !focused(parent.stored,parent.route))return
    setBusy(true)
    try {
      await verify(host,parent)
      await pluginRequest(host,parent,'stop',{slot:row.slot,batch:row.batch})
      void runtime.pump()
    } catch {warn('Could not confirm cancellation. Check the worker thread.')}
    finally {setBusy(false)}
  }
  const {open,canStop,stopping,showFiles,detail}=rowPresentation(row)
  const model=routeLabel(row.actual || row.pick)
  return h('div',null,
    open?h(Worker,{job:{...row,state:'accepted'},item:{...item,machine:row.display},parent,managed:row}):
      h('div',{style:line},icon('remote'),title(item.title,row.display+' · '+row.profile),
        h('span',{style:note},row.state==='blocked'?'Paused in settings':'Offline · reconnect to open')),
    h('div',{style:{...flex,flexWrap:'wrap',padding:'0 16px 12px 53px',gap:6}},
      h('span',{style:{...note,...grow,margin:0}},model,
        row.route_changed && h('span',{style:note,role:'alert'},'The destination used a different route. Review it before continuing.'),
        issue || row.issue?h('span',{style:note,role:'status'},issue || row.issue):
          detail?h('span',{style:note},detail):null),
      canStop && ghost(stopping?'Stopping…':'Stop',()=>void stop(),{disabled:busy || stopping || row.stop,'aria-label':'Stop '+item.title})),
    showFiles && runtime.files?.result?.({row,parent,runtime,item}))
}

function InterruptedReview({runtime,parent,batch,items,rows,after}) {
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),lock=useRef(false)
  const targets=targetsOf(runtime.fleet())
  const destinations=rows.map(r=>locate(targets,r.install,r.profile))
  const resetOnly=reviewMode(rows)==='reset'
  const ready=!resetOnly && !!items && destinations.every(t=>t && runtime.settings.allows(t.install,t.route.targetProfile))
  const act=async reset=>{
    const current=()=>focused(parent.stored,parent.route) && runtime.active() && runtime.settings.allows(parent.install,parent.route.targetProfile)
    if(lock.current || !current())return
    lock.current=true;setBusy(true);setError('')
    try {
      if(reset){
        await verify(host,parent);insist(current())
        const answer=await pluginRequest(host,parent,'reset_review',{batch,keys:rows.map(j=>j.key)})
        insist(answer?.ok)
      } else {
        await resumeReviewed(runtime,{parent,batch,items,rows,focused:current})
      }
    } catch {setError('Could not confirm the original approvals. Reconnect or review again.')}
    finally {await after();void runtime.pump();lock.current=false;setBusy(false)}
  }
  return h('div',null,header('Setup was interrupted','Not started'),
    ...rows.map((r,i)=>h('div',{key:r.key,style:line},icon('history'),
      title(r.title,`${destinations[i]?.label || r.label} · ${r.profile} · ${routeLabel(r.pick)}${r.workspace?' · reviewed files':''}`),
      items && h('div',{style:{fontSize:13,width:'100%',maxHeight:150,overflowY:'auto'}},items[i].task))),
    h('div',{style:line},h('span',{style:{...note,...grow},role:error?'alert':undefined},error ||
      (resetOnly?'An assignment was stopped before launch. Review this batch again to start any work.':
        ready?'Continue only with the original profiles and approvals.':'Reconnect both devices or review the assignments again.')),
      ghost('Review again',()=>void act(true),{disabled:busy}),
      items && !resetOnly && h(Button,{size:'sm',disabled:busy || !ready,onClick:()=>void act(false)},'Resume launch')))
}

// Only a stored proposal can match a fresh composer request. Never promote
// an open review (including edited choices) on a later profile refresh.
function PendingBatch({requestRef,...props}) {
  const {runtime,parent,batch,items,after,suspended}=props
  const [checking,setChecking]=useState(!!requestRef && !suspended)
  const tried=useRef(false)
  useEffect(()=>{
    if(!checking || tried.current)return
    tried.current=true
    const permit=runtime.claimLaunch(parent,requestRef,items)
    if(!permit || suspended){setChecking(false);return}
    const choices=items.map(()=>({target:permit.target,pick:{}}))
    async function launch(){
      try {
        await startReviewed(runtime,{parent,batch,items,choices,focused:permit.valid,authorize:permit.check})
        void runtime.pump()
      } catch {
        // Reservation or activation may have succeeded. Reread this exact
        // batch; never retry automatically or create a replacement batch.
      } finally {
        await after()
        setChecking(false)
      }
    }
    void launch()
  },[checking])
  return checking?header('Checking linked work…',plural(items.length,'thread')):h(ReviewBatch,props)
}

function LiveBatch({runtime,parent,batch,items,owner,registry,recordKey}) {
  const revision=runtime.revision()
  const checked=useRef(revision)
  const origin=runtime.rows().find(r=>r.route && address(parent)===address(r))
  const [manual,setManual]=useState(false)
  const ready=!!origin && readyRow(origin)
  const query=useQuery({
    queryKey:[id,'batch',parent.install,parent.route,parent.stored,batch,items],
    enabled:ready,
    queryFn:async()=>{
      await verify(host,parent)
      const proposal=items?null:await pluginRequest(host,parent,'proposal',{batch})
      const source=items || normalizeItems(proposal.items)
      insist(source)
      const result=await pluginRequest(host,parent,'batch',{batch})
      const digest=await fingerprint(source)
      const jobs=result.jobs
      insist(Array.isArray(jobs) && (!jobs.length || (jobs.length===source.length && jobs.every((j,i)=>
        ownerOf(parent,j) && j.batch===batch && j.slot===i+1 && j.proposal===digest))))
      return {jobs,source,digest,revision,requestRef:proposal?.request_ref}
    },retry:false,refetchInterval:query=>query.state.data?.jobs?.length?5000:15000,gcTime:0,
  })
  // Inventory changes invalidate the read, not the user's draft. A brand new
  // query on every scan used to unmount the entire review between RPCs.
  useEffect(()=>{
    if(ready && checked.current!==revision){checked.current=revision;void query.refetch()}
  },[ready,revision,query.refetch])
  // The same owner can be temporarily unavailable during a probe or update.
  // Keep only a previously verified, unsubmitted draft. A disabled, excluded
  // or replaced owner must never get the previous owner's review state.
  const transient=['working','unavailable','restart','unconfirmed'].includes(origin?.state)
  const draft=(ready || transient) && query.data?.jobs.length===0
  const setup=(!ready || runtime.applying()) && !manual
  if(setup && !draft)return h('div',null,h(SetupList,{runtime,compact:true}),
    items && items.every(i=>!i.model && !i.provider && !i.upstream && !i.reasoning && !i.context && i.project!=='current') &&
      origin?.state==='source' && h('div',{style:line},ghost('Continue with manual forwarding',()=>setManual(true))))
  const warning=ready && query.isError && h('div',{style:line},title('Cannot verify this request','Reconnect to the originating profile or ask for a new proposal.'),
    ghost('Try again',()=>void query.refetch()))
  if(warning && !draft)return warning
  if(ready && !query.data)return header('Checking linked work…','')
  const jobs=query.data?.jobs || []
  const source=query.data?.source || items
  if(reviewMode(jobs))return h(InterruptedReview,{runtime,parent,batch,items:source,rows:jobs,after:()=>query.refetch()})
  if(!jobs.length){
    // Keep an unsubmitted review mounted but inaccessible during a failed
    // read or inline setup. Never offer an action from an unverified batch.
    const notice=warning || (setup && h(SetupList,{runtime,compact:true}))
    const suspended=!!notice || (ready && query.data.revision!==revision)
    return h('div',null,notice,h('div',{hidden:!!notice},h(PendingBatch,{
      requestRef:query.data?.requestRef,
      key:query.data?.digest || JSON.stringify(source),runtime,batch,parent,items:source,owner,
      registry,recordKey,manual:manual && !ready,suspended,after:()=>ready && query.refetch()})))
  }
  const rows=attachJobs(jobs,targetsOf(runtime.fleet()))
  const done=rows.filter(r=>r.state==='delivered' && r.outcome==='completed').length
  return h('div',null,header('Linked work',`${done} of ${plural(rows.length,'thread')} complete`),
    ...rows.map((row,i)=>h(LinkedRow,{key:row.key,runtime,parent,row,item:source[i]})))
}

function IntegratedCard({registry,runtime,items,sid,name}) {
  const owner=useValue(host.state.focusedSessionOwner),focusedId=useValue(host.state.focusedStoredSessionId)
  useValue(signal)
  if(!owner || !sid || sid!==focusedId)return h('span',{style:note},'Focus the original chat to view linked work.')
  if(!runtime.settings.enabled())return h('div',{style:line},title('Linked Work is paused','No new assignments.'),ghost('Settings',openSettings))
  const entry=targetsOf(runtime.fleet()).filter(t=>owns(t.route,owner))
  const recordKey=batchKey(owner,sid,name)
  if(items && registry.all()[recordKey])return h(Card,{registry,items,sid,name,runtime})
  return h('section',{'aria-label':'Linked work',style:panelBox},
    entry.length===1 && localSession(sid)?h(LiveBatch,{key:JSON.stringify([recordKey,entry[0].install,entry[0].route,items]),runtime,parent:{...entry[0],stored:sid},batch:name,
      items,owner,registry,recordKey}):h('div',{style:line},title(runtime.busy()?'Checking profiles…':'Local chat unavailable',
        'Open the original Desktop chat on its gateway.'),ghost('Refresh',()=>void runtime.scan())))
}
