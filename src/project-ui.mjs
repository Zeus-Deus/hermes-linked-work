import { transfers, bytesLabel, runFileRPC, diffLines, reviewState, freezeRequest, missingAssets } from './transfer.mjs'
import { returnView, reviewMode } from './auto.mjs'

const fileRow={...flex,paddingBlock:5,fontSize:13,overflowWrap:'anywhere'}
const fileList={maxHeight:185,overflowY:'auto',marginBlock:8,borderTop:border,borderBottom:border,paddingBlock:5}
const textButton={textAlign:'left',cursor:'pointer',color:'inherit',font:'inherit'}
const fileFail=e=>e?.linkedReason || 'Could not verify files here. Check the original profile and try again.'

async function fileAction(runtime,parent,params) {
  const validate=()=>{
    insist(focused(parent.stored,parent.route) && runtime.active() && runtime.settings.allows(parent.install,parent.route.targetProfile))
  }
  validate()
  await verify(host,parent)
  return runFileRPC(host,parent,params,validate)
}

async function allFiles(runtime,parent,params) {
  const first=await fileAction(runtime,parent,params)
  const files=[...first.files]
  let page=first
  while(page.more) {
    insist(page.files.length>0)
    page=await fileAction(runtime,parent,params.action==='scan'?
      {action:'inventory',review:first.review,offset:files.length}:{...params,offset:files.length})
    insist(page.count===first.count && page.approval===first.approval)
    files.push(...page.files)
  }
  insist(files.length===first.count)
  return {...first,files}
}

function PagedList({files,render}) {
  const [filter,setFilter]=useState(''),[page,setPage]=useState(0)
  const matches=filter?files.filter(r=>r.path.toLowerCase().includes(filter.toLowerCase())):files
  const n=100
  return h('div',null,files.length>16 && h('div',{style:fileRow},
    h(Input,{placeholder:'Filter files',value:filter,onChange:e=>{setFilter(e.target.value);setPage(0)}}),
    ghost('Previous',()=>setPage(page-1),{disabled:page===0}),
    ghost('Next',()=>setPage(page+1),{disabled:matches.length<=(page+1)*n})),
    h('div',{style:fileList},...matches.slice(page*n,page*n+n).map(render),!matches.length && h('span',{style:note},'No matching files.')))
}

function ProjectChooser({parent,items,choices,value,change,busy,runtime}) {
  const [selected,select]=useState(()=>items.map(i=>i.project==='current'))
  const [review,inventory]=useState(null),[omit,exclude]=useState(new Set())
  const [error,setError]=useState(''),[scanning,setScanning]=useState(false),[strategy,setStrategy]=useState('snapshot')
  const [withoutModules,confirmModules]=useState(null),[missing,setMissing]=useState([])
  const captured=value?.spec
  const request=freezeRequest(review,omit,withoutModules)
  const enabled=selected.some(Boolean)
  const n=review?review.files.length-omit.size:0
  const bytes=review?.files.reduce((sum,f)=>omit.has(f.path)?sum:sum+f.size,0)
  const availableHere=runtime.rows().find(r=>r.route && address(r)===address(parent))?.workspace
  const unavailable=!availableHere || choices.some((c,i)=>selected[i] && (!c.target || c.readiness!=='ready'))
  const scan=async()=>{
    setScanning(true);setError('');setMissing([]);confirmModules(null);change({selected});inventory(null);exclude(new Set());setStrategy('snapshot')
    try {inventory(await allFiles(runtime,parent,{action:'scan'}))}
    catch(e){setError(fileFail(e))}
    finally {setScanning(false)}
  }
  const freeze=async()=>{
    if(!request || !n || busy || scanning)return
    setScanning(true);setError('');setMissing([])
    try {
      const record=await fileAction(runtime,parent,request)
      insist(record.count===n && record.bytes===bytes)
      change({selected,spec:{snapshot:record.ref,strategy,...(strategy!=='snapshot'?{repository:review.repository}:{})}})
    } catch (e){
      setError(fileFail(e));setMissing(missingAssets(review.files,e))
    } finally {setScanning(false)}
  }
  if(!enabled)return h('div',{style:{...line,paddingBlock:8}},icon('folder'),title('No project files','Only the task brief will be sent.'),
    ghost('Attach project',()=>{const sel=items.map(()=>true);select(sel);change({selected:sel})},{disabled:busy}))
  return h('div',{style:{borderTop:border,padding:'12px 16px'}},
    h('div',{style:{...flex,flexWrap:'wrap'}},icon('folder'),
      title(review?.name || 'Current project',captured?`${plural(n,'file')} ready · ${bytesLabel(bytes)}`:
        review?`${n} of ${plural(review.count,'file')} selected · ${bytesLabel(bytes)}`:'Review files before starting a separate worktree.'),
      scanning?h('span',{style:note,role:'status'},'Preparing files…'):
        captured?ghost('Edit files',()=>change({selected}),{disabled:busy}):
          h(Button,{size:'sm',variant:'outline',onClick:()=>void scan(),disabled:busy || unavailable},review?'Rescan':'Review files'),
      ghost('Remove',()=>{const sel=items.map(()=>false);select(sel);change({selected:sel});inventory(null);setError('')},{disabled:busy || scanning})),
    items.length>1 && h('div',{style:{...flex,flexWrap:'wrap',marginTop:8}},...items.map((item,i)=>
      h('label',{key:i,style:fileRow},h(Checkbox,{checked:selected[i],disabled:busy || scanning,onCheckedChange:v=>{
        const next=selected.map((x,j)=>j===i?v===true:x);select(next);change({selected:next,spec:next.some(Boolean)?value?.spec:null})
      }}),item.title))),
    !availableHere && h('div',{style:note},'This chat needs a supported local project and a compatible file receiver.'),
    error && h('div',{role:'alert',style:note},error),
    !!missing.length && !captured && h('div',{style:{...fileRow,flexWrap:'wrap'}},
      h('span',{style:{...note,...grow}},missing.join(', ')),
      ghost('Leave out '+plural(missing.length,'missing file'),()=>{
        exclude(new Set([...omit,...missing]));setMissing([]);setError('')
      },{disabled:busy || scanning})),
    review && !captured && h('div',null,
      h('div',{style:{...note,lineHeight:1.55,marginBlock:7}},'No history or Git logins. Common credential files and ignored untracked files stay here. Check for other private data. New files and artifacts/ can come back.',
        review.skipped?` Skipped: ${review.skipped}.`:''),
      !!review.submodule_count && h('div',{style:{marginBlock:8}},
        title('Submodules are separate projects',review.submodules.join(', ')+
          (review.submodule_count>review.submodules.length?' and more.':'')),
        h('label',{style:fileRow},h(Checkbox,{checked:withoutModules===review.review,disabled:busy || scanning,
          'aria-label':'Continue without submodules',onCheckedChange:v=>confirmModules(v?review.review:null)}),
          'Continue without submodules')),
      h('div',{style:fileRow},h('span',{style:grow},'Files to send'),
        ghost(omit.size?'Select all':'Clear all',()=>exclude(new Set(omit.size?[]:review.files.map(f=>f.path))),{disabled:busy || scanning})),
      h(PagedList,{files:review.files,render:f=>h('label',{key:f.path,style:fileRow},
        h(Checkbox,{checked:!omit.has(f.path),disabled:busy || scanning,'aria-label':'Include '+f.path,onCheckedChange:v=>{
          const next=new Set(omit);if(v)next.delete(f.path);else next.add(f.path);exclude(next)
        }}),h('span',{style:grow},f.path),h('span',{style:note},bytesLabel(f.size)))}),
      review.repository && h('div',{style:{...fileRow,flexWrap:'wrap'}},
        h('select',{value:strategy,disabled:busy || scanning,style:textSelect,'aria-label':'Workspace source',onChange:e=>setStrategy(e.target.value)},
          h('option',{value:'snapshot'},'Private snapshot · no GitHub'),h('option',{value:'reuse'},'Reuse matching local project'),
          h('option',{value:'clone'},'Clone public GitHub repository')),
        strategy!=='snapshot' && h('span',{style:note},'Shares '+review.repository+' with the worker. '+(strategy==='clone'?'Contacts GitHub without credentials. ':'')+'Missing bytes come from the snapshot.')),
      h('div',{style:fileRow},h('span',{style:{...note,...grow}},'Nothing leaves this profile until you start.'),
        h(Button,{size:'sm',disabled:!request || !n || busy || scanning,onClick:()=>void freeze()},'Use '+plural(n,'file')))))
}

function NextReview({row,parent,runtime}) {
  const batch='sync-'+row.key+'-'+row.turn
  const [selection,setSelection]=useState(''),[task,setTask]=useState(''),[plan,setPlan]=useState(null)
  const [open,setOpen]=useState(false)
  useValue(signal)
  const links=runtime.links().filter(r=>r.batch===batch && r.parent===parent.stored && address(r.origin)===address(parent))
  if(reviewMode(links))return h(InterruptedReview,{
    runtime,parent,batch,rows:links,items:plan,after:async()=>{setPlan(null);setOpen(false);await runtime.pump(true,true)}})
  if(links.length)return h('div',null,header('Updated project',plural(links.length,'thread')),
    ...attachJobs(links,targetsOf(runtime.fleet())).map(job=>h(LinkedRow,{key:job.key,runtime,parent,row:job,item:{title:job.title}})))
  if(!open)return ghost('Send updated project',()=>setOpen(true))
  if(plan)return h(ReviewBatch,{runtime,batch,parent,items:plan,owner:parent.route,after:()=>runtime.pump(true,true)})
  const destinations=targetsOf(runtime.fleet()).filter(t=>runtime.settings.allows(t.install,t.route.targetProfile))
  const chosen=destinations.find(t=>address(t)===selection)
  return h('div',{style:{display:'grid',gap:8,marginTop:10}},
    h('select',{style:textSelect,value:selection,onChange:e=>setSelection(e.target.value),'aria-label':'Next worker'},
      h('option',{value:''},'Choose a worker'),...destinations.map(t=>h('option',{key:address(t),value:address(t)},`${t.label} · ${t.route.targetProfile}`))),
    h(Input,{value:task,'aria-label':'Next task',placeholder:'What should they verify?',onChange:e=>setTask(e.target.value)}),
    h('div',{style:flex},ghost('Cancel',()=>setOpen(false)),h(Button,{size:'sm',disabled:!chosen || !clean(task,32000),onClick:()=>
      setPlan(normalizeItems([{machine:chosen.label,profile:chosen.route.targetProfile,title:'Check updated project',task,project:'current'}]))},'Continue to review')))
}

function ReviewDiff({diff}) {
  const ink='var(--ui-text-primary, var(--foreground))'
  return h('div',{style:{border,borderRadius:8,overflow:'hidden',color:ink,fontSize:13}},
    h('div',{style:{padding:'6px 10px',borderBottom:border,fontWeight:550}},diff.path),
    h('div',{role:'region','aria-label':'Change preview · '+diff.path,tabIndex:0,
      style:{overflow:'auto',maxHeight:225,whiteSpace:'pre',userSelect:'text',fontFamily:'var(--font-mono, monospace)',
        color:ink,background:'var(--ui-bg-primary, var(--background))',fontSize:13,lineHeight:1.55,paddingBlock:5}},
      ...diffLines(diff.text).map(({kind,text},i)=>{
        const changed=kind==='add' || kind==='remove'
        return h('div',{key:i,style:{paddingInline:10,minWidth:'100%',width:'max-content',minHeight:'1.55em',
          color:changed?`var(--ui-diff-${kind}-foreground, ${ink})`:kind==='header' || kind==='hunk'?muted:ink,
          background:changed?`var(--ui-diff-${kind}-background)`:'transparent'}},text)
      })))
}

function ProjectResult({parent,runtime,row}) {
  const [review,setReview]=useState(null),[busy,setBusy]=useState(false),[error,setError]=useState('')
  const [visible,show]=useState(false),[diff,setDiff]=useState(null)
  const files=returnView(row)
  const payload={key:row.key,result:files?.ref}
  const linked=files && runtime.links().some(r=>r.batch==='sync-'+row.key+'-'+files.turn && r.parent===parent.stored && address(r.origin)===address(parent))
  const update=async fn=>{
    if(busy)return
    setBusy(true);setError('')
    try {await fn()}catch(e){setError(fileFail(e))}finally{setBusy(false)}
  }
  let notice
  if(row.file_issue && row.state==='delivered'){
    const reason={unsafe:'Check for links, duplicate paths or a changed workspace.',space:'Free up space and try again.',
      assets:'Resolve missing Git LFS assets on the worker, then retry.',unsupported:'Check Git and local workspace support.',stopped:'File collection stopped.',failed:'Check the worker project.'}
    notice=h('div',{style:line},icon('warning'),title(`Turn ${row.turn} · files stayed on the worker`,error || reason[row.file_issue]),
      ghost('Retry files',()=>void update(async()=>{
        insist(focused(parent.stored,parent.route));await verify(host,parent)
        await pluginRequest(host,parent,'retry_files',{key:row.key,turn:row.turn});void runtime.pump()
      }),{disabled:busy}))
  }
  if(!files)return notice || null
  const load=async()=>{setReview(await allFiles(runtime,parent,{action:'changes',...payload}));show(true)}
  const {pending,accepted:applied,confirm,title:stateTitle}=reviewState(review)
  const view=path=>update(async()=>{
    const result=await fileAction(runtime,parent,{action:'preview',path,...payload})
    setDiff({path,text:result.text})
  })
  const copy=()=>update(async()=>{
    const result=await fileAction(runtime,parent,{action:'review_copy',...payload})
    insist(result.commit===review.commit && result.cwd && result.patch)
    setReview({...review,cwd:result.cwd,patch:result.patch})
  })
  const apply=()=>update(async()=>{
    await fileAction(runtime,parent,{action:'apply',...payload,approval:review.approval})
    setDiff(null);await load()
  })
  const skipped=review?.skipped || files.skipped
  const fileTurn=files.previous?`Turn ${files.turn} · ${stateTitle}`:stateTitle
  return h('div',{style:{padding:'0 16px 14px'}},notice,
    files.previous && h('div',{style:{...note,marginBlock:8}},`These files are from turn ${files.turn}, not the latest turn.`),
    skipped>0 && h('div',{style:{...note,marginBlock:8},role:'status'},`Skipped ${skipped} ${skipped===1?'entry':'entries'} on the worker. Check excluded files and folders before applying.`),
    h('div',{style:{...flex,flexWrap:'wrap'}},icon('git-commit'),title(fileTurn,review?`Commit ${review.commit.slice(0,10)} · ${review.integrated?'saved':plural(review.count,'file')}`:
      'Compare the returned commit with your project.'),
      h(Button,{size:'sm',variant:'outline',disabled:busy,onClick:()=>visible?show(false):void update(load)},visible?'Hide changes':'Review changes')),
    busy && h('div',{style:note,role:'status'},'Verifying files…'),error && h('div',{style:note,role:'alert'},error),
    visible && review && h('div',null,
      review.count>0 && h(PagedList,{files:review.files,render:f=>h('div',{key:f.path,style:fileRow},
        icon(f.status==='conflict'?'warning':f.status==='applied'?'check':f.change==='delete'?'remove':f.change==='add'?'add':'diff'),
        h('button',{type:'button',style:{...textButton,...grow},'aria-label':'View '+f.path,disabled:busy,onClick:()=>void view(f.path)},f.path),
        h('span',{style:note},f.status==='clean'?f.change:f.status,' · ',bytesLabel(f.size),f.executable?' · executable':''))}),
      diff && h(ReviewDiff,{diff}),
      h('details',{style:{...note,marginBlock:10}},h('summary',{style:{cursor:'pointer'}},'Review copy & patch on '+parent.label),
        review.cwd && review.patch?h('div',{style:{userSelect:'text',overflowWrap:'anywhere',marginTop:6}},
          h('code',null,review.cwd),h('br'),h('code',null,review.patch)):
          h('div',{style:{...fileRow,flexWrap:'wrap'}},h('span',{style:grow},
            'Optional full checkout and Git patch against the initial snapshot. Inline review and Apply need neither.'),
            ghost('Prepare review copy',()=>void copy(),{disabled:busy}))),
      review.conflicts>0?h('div',{style:fileRow},title('Conflicting files','Nothing applied. Compare with the review copy or resolve manually.'),ghost('Check again',()=>void update(load))):
        pending>0?h('div',{style:{...flex,flexWrap:'wrap'}},h('span',{style:{...note,...grow}},'Apply to the current folder. Staged changes and HEAD stay untouched.'),
          h(Button,{size:'sm',disabled:busy,onClick:()=>void apply()},'Apply '+plural(pending,'change'))):
          confirm && h('div',{style:fileRow},h('span',{style:{...note,...grow}},'Use these matching files as the baseline for follow-ups. No files will be written.'),
            h(Button,{size:'sm',disabled:busy,onClick:()=>void apply()},'Accept current files'))),
    (linked || (visible && applied)) && h(NextReview,{row:{...row,turn:files.turn},parent,runtime}))
}

function StorageSettings({runtime}) {
  const [key,select]=useState(''),[path,input]=useState(''),[message,set]=useState('')
  const targets=runtime.rows().filter(readyRow)
  const dest=targets.find(t=>address(t)===key)
  const save=async directory=>{
    try {
      await verify(host,dest)
      await runFileRPC(host,dest,{action:'set_location',directory})
      set('New workspaces will use '+(directory?'this folder.':'profile storage.'))
    }catch(e){set(fileFail(e))}
  }
  return h('div',null,h('div',{style:flatRow},title('Workspace storage','New worktrees only. Choose a private folder already on the destination.')),
    h('div',{style:{...flex,flexWrap:'wrap'}},h('select',{style:textSelect,value:key,onChange:e=>{select(e.target.value);set('');input('')},'aria-label':'Storage profile'},
      h('option',{value:''},'Choose profile'),...targets.map(t=>h('option',{key:address(t),value:address(t)},t.label+' · '+t.route.targetProfile))),
      h(Input,{'aria-label':'Directory on destination',value:path,onChange:e=>input(e.target.value),placeholder:'Absolute folder on this device',style:grow}),
      ghost('Use default',()=>void save(null),{disabled:!dest}),h(Button,{size:'sm',disabled:!dest || !path,onClick:()=>void save(path)},'Save')),
    message && h('span',{style:note,role:'status'},message))
}

const workspaceUI={...transfers,
  chooser:props=>h(ProjectChooser,props),result:props=>h(ProjectResult,{...props,key:[props.row.turn,returnView(props.row)?.ref].join(':')}),
  settings:runtime=>h(StorageSettings,{runtime}),
}
