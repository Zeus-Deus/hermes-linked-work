import { createElement as h, useRef, useState, useEffect } from 'react'
import * as SDK from '@hermes/plugin-sdk'
import { host, TRANSCRIPT_DIRECTIVE_AREA, SESSION_ROW_AREAS, PALETTE_AREA, APPROVAL_RESPOND_TIMEOUT_MS, useQuery, Codicon, Button, AgentOrb, atom, useValue } from '@hermes/plugin-sdk'
import { clean, plan, options, routeOf } from './core.mjs'
import { verify, start, respond, status, draft, preview } from './dispatch.mjs'
import { batchKey, localSession, owns, book, fingerprint, sidebarLinks } from './links.mjs'
import { control, handoff, inspectBatch, managedStatus } from './auto.mjs'
import { membership, connected, modeFor, prepareRelay } from './relay.mjs'
import { runRelay } from './settings.mjs'
import { locate, sameRoute, targetsOf } from './setup.mjs'

const border = '1px solid var(--ui-stroke-secondary)'
const muted = 'var(--ui-text-secondary)'
const accent = 'var(--ui-accent)'
const flex = { display: 'flex', alignItems: 'center', gap: 10 }
const line = { ...flex, padding: '13px 16px', borderTop: border, flexWrap: 'wrap' }
const grow = { flex: 1, minWidth: 140 }
const note = { fontSize: 12, color: muted, display: 'block', marginTop: 3 }
const icon = (name) => h(Codicon, { name, size: 16 })
const title = (name, detail) =>
  h(
    'span',
    { style: grow },
    h('strong', { style: { fontWeight: 550 } }, name),
    h('span', { style: note }, detail)
  )
const header = (name, detail) =>
  h(
    'div',
    { style: { ...flex, padding: '14px 16px' } },
    icon('git-merge'),
    h('strong', { style: grow }, name),
    h('span', { style: note }, detail)
  )

const id = 'hermes-linked-work'
const signal = atom(0)

const warn = (message) => host.notify({ kind: 'error', message })
const refresh = () => signal.set(signal.get() + 1)
const focused = (sid, owner) =>
  host.state.focusedStoredSessionId.get() === sid && owns(owner, host.state.focusedSessionOwner.get())

function destination(fleet, route) {
  const source = fleet.sources.find((s) => s.connectionId === route.connectionId)
  if (!source?.reachable || !clean(source.installId)) throw Error('Machine identity unavailable.')
  return { route, install: source.installId }
}

function coordinatingChat(runtime, registry, owner, sid) {
  const linked = runtime.parentFor(owner, sid)
  if (linked) return linked
  if (!owner || !localSession(sid) || !runtime.active() || runtime.failed() || !runtime.settings.enabled()) return

  // Client receipts cannot follow a profile onto a different connection.
  const targets = targetsOf(runtime.fleet())
  function pinned(receipt) {
    if (!receipt?.route || !localSession(receipt.stored)) return
    const { install, route } = receipt
    const target = locate(targets, install, route.targetProfile)
    if (sameRoute(target, receipt) && runtime.settings.allows(install, route.targetProfile) &&
        targets.filter(t => owns(t.route, route)).length === 1) return target
  }
  let match
  for (const record of Object.values(registry.all())) {
    if (!Array.isArray(record?.jobs)) continue
    for (const job of record.jobs) {
      if (job?.stored !== sid || !job.route || !owns(job.route, owner)) continue
      if (match || !pinned(job) || job.state === 'blocked' || (!job.batch && job.state !== 'accepted')) return
      const parent = pinned(record.parent)
      if (!parent || (record.parent.stored === sid && sameRoute(parent, job))) return
      if (job.relay && !connected(registry.links, record.parent, job)) return
      match = { ...parent, stored: record.parent.stored }
    }
  }
  return match
}

async function openThread(job) {
  try {
    await verify(host, job)
    await host.openSession(job.stored, {
      profile: job.route.profile,
      route: job.route,
      keepAllProfilesScope: true,
      awaitHydration: true,
      expectHistory: true,
    })
  } catch {
    warn('Cannot open this thread on its original machine.')
  }
}

function Approval({ job, parent, request, update }) {
  const [locked, setLocked] = useState(false)
  const guard = useRef(false)
  const decide = async (choice) => {
    if (guard.current) return
    guard.current = true
    setLocked(true)
    try {
      await verify(host, parent)
      if (!focused(parent.stored, parent.route)) throw Error('Coordinator changed.')
      await respond(host, job, request, choice, APPROVAL_RESPOND_TIMEOUT_MS, parent)
    } catch {
      warn('Approval changed or could not be confirmed. Check the original thread.')
    } finally {
      await update();guard.current=false;setLocked(false)
    }
  }
  return h(
    'div',
    { style: { padding: '0 16px 14px' } },
    h('strong', null, 'Command approval'),
    h('div',{style:note},'Runs on ',job.display || job.route.targetProfile,' · ',job.route.targetProfile,
      job.protocol===2?' · local terminal':'',request.description?' · '+request.description:''),
    h('pre', { style: { whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:13,padding:10,border,borderRadius:8,
      color:'var(--ui-text-primary, var(--foreground))',background:'var(--ui-bg-primary, var(--background))' } }, request.command),
    h(
      'div',
      { style: flex },
      ...['deny', 'once'].map((choice) =>
        h(
          Button,
          {
            key: choice,
            size: 'sm',
            disabled: locked,
            variant: choice === 'deny' ? 'outline' : 'default',
            onClick: () => void decide(choice),
          },
          choice === 'deny' ? 'Deny' : 'Allow once'
        )
      )
    )
  )
}

function Worker({ job, item, parent, managed }) {
  const [expanded, setExpanded] = useState(false)
  const query = useQuery({
    queryKey: [
      id,
      'job',
      parent.install,
      parent.stored,
      job.install,
      job.route.connectionId,
      job.route.profile,
      job.id || null,
      job.state, managed?.turn, managed?.state,
    ],
    enabled: !managed || managed.state === 'running',
    queryFn: async () => {
      await verify(host, parent)
      return status(host, job, parent)
    },
    retry: false,
    refetchInterval: 5000,
    gcTime: 0,
  })
  const live = query.isError ? { label: 'Unavailable' } : query.data || { label: 'Checking…' }
  const result = managed ? managedStatus(managed.state, live, managed.outcome, managed.progress) : live
  const excerpt = result.reply && preview(result.reply)
  const shortened = excerpt !== result.reply
  return h(
    'div',
    null,
    h(
      'button',
      {
        type: 'button',
        disabled: !job.stored,
        onClick: () => void openThread(job),
        style: {
          ...line,
          textAlign: 'left',
          width: '100%',
          font: 'inherit',
          cursor: job.stored ? 'pointer' : 'default',
        },
      },
      h(AgentOrb, { size: 27, profile: job.route.profile, connectionId: job.route.connectionId }),
      h(
        'span',
        { style: grow },
        title(item.title, `${job.route.targetProfile} · ${item.machine}${managed?.turn ? ' · Turn ' + managed.turn : ''}`),
        result.reply &&
          h(
            'span',
            { style: { display: 'block', marginTop: 6, fontSize: 13, overflowWrap: 'anywhere' } },
            expanded ? result.reply : excerpt
          )
      ),
      h(
        'span',
        { style: { ...flex, color: result.label === 'Working' ? accent : muted, fontSize: 13, gap: 6 } },
        icon(result.sent || result.reply ? 'check' : result.label === 'Needs you' ? 'bell' : 'clock'),
        result.label
      ),
      icon('chevron-right')
    ),
    result.reply &&
      h(
        'div',
        { style: { ...flex, flexWrap: 'wrap', padding: '0 16px 10px' } },
        shortened && h(Button, {
          size: 'sm',
          variant: 'ghost',
          'aria-expanded': expanded,
          onClick: () => setExpanded(open => !open),
        }, expanded ? 'Show less' : 'Show full reply'),
        h(
          Button,
          {
            size: 'sm',
            variant: 'outline',
            onClick: () =>
              void draft(host, parent, job, result.reply, focused).catch(() =>
                warn('Cannot append to the coordinating chat.')
              ),
          },
          shortened ? 'Add reply to draft (full text)' : 'Add reply to draft'
        )
      ),
    result.approval &&
      h(Approval, {
        key: result.approval.request_id,
        request: result.approval,
        job,
        parent,
        update: query.refetch,
      })
  )
}

function Managed({ registry, record, items, keyId }) {
  const { parent, jobs } = record
  const relay = !!jobs[0].relay
  const query = useQuery({
    queryKey: [id, 'managed', keyId, parent.install],
    queryFn: async () => {
      await verify(host, parent)
      const rows = await inspectBatch(host, parent, jobs[0].batch, jobs)
      if (!relay && rows.some((row, i) => row.stored && !jobs[i].stored)) {
        if (registry.attach(keyId, rows)) refresh()
      }
      return rows
    },
    retry: false,
    refetchInterval: 5000,
    gcTime: 0,
  })
  const rows = (query.data || jobs).map((row, i) => {
    const local = jobs[i]
    if (!local.relay) return row
    const pinned = { ...row, stored:local.stored, id:local.id }
    if (!connected(registry.links,parent,local)) return {...pinned,state:'unlinked'}
    if (local.relay.expired) return {...pinned,state:'expired'}
    if (registry.relay.errors.has(local.relay.nonce)) return {...pinned,state:'offline'}
    return pinned
  })
  return h('div', null, header('Linked work', relay ? 'Desktop relay' : 'Gateway coordination'),
    query.isError && h('div', { style: line }, 'Coordinator unavailable. No new work was sent.'),
    ...rows.map((row, i) => h(Worker, { key: row.key, job: { ...row, state: 'accepted' },
      item: items[i], parent, managed: query.isError ? { state: 'unavailable' } : row })))
}

function Card({ registry, items, sid, name, runtime }) {
  const digest = useQuery({
    queryKey: [id, 'digest', sid, name, items],
    queryFn: () => fingerprint(items),
    staleTime: Infinity,
    gcTime: 0,
  })
  const owner = useValue(host.state.focusedSessionOwner)
  const current = useValue(host.state.focusedStoredSessionId)
  useValue(signal)
  if (!owner || !sid || current !== sid)
    return h('span', { style: note }, 'Focus the original chat to view linked work.')
  const keyId = batchKey(owner, sid, name)
  const record = registry.all()[keyId]
  const count = items.length
  const body = digest.isPending
    ? header('Checking proposal…', '')
    : digest.isError || (record && digest.data !== record.digest)
      ? header('Cannot verify this proposal', 'Use a fresh request ID')
      : !record?.jobs
          ? header('Check destination before starting again','')
          : record.jobs.length !== count
            ? header('Conflicting request ID', '')
            : record.jobs[0]?.batch ? h(Managed, { registry, record, items, keyId }) : h(
                'div',
                null,
                header('Linked work', `${count} thread${count === 1 ? '' : 's'}`),
                ...record.jobs.map((job, i) => {
                  const target=locate(targetsOf(runtime.fleet()),job.install,job.route.targetProfile)
                  return h(Worker, { key: i, job, item:{...items[i],machine:target?.label || 'Offline'}, parent: record.parent })
                })
              )
  return h(
    'section',
    {
      'aria-label': 'Linked work',
      style: {
        border,
        borderRadius: 12,
        maxWidth: 650,
        marginBlock: 12,
        fontSize: 14,
        lineHeight: 1.35,
        overflow: 'hidden',
      },
    },
    body
  )
}

function Mark({ registry, runtime, sessionId }) {
  useValue(signal)
  const jobs = Object.values(registry.all()).flatMap((record) => record.jobs || [])
  const linked=runtime.links().filter(j=>j.stored===sessionId || j.parent===sessionId)
  if (!sessionId || (!linked.length && jobs.filter(j=>j.stored===sessionId).length!==1)) return null
  if (linked.some(j=>j.parent===sessionId))return h('span',{title:plural(linked.length,'linked thread'),style:{color:accent,...flex,gap:3}},icon('git-merge'),linked.length)
  return h('span', { title: 'Linked thread', style: { color: accent, display: 'inline-flex' } }, icon('link'))
}

// Both sidebars consume the same window-local projection. Neither needs to
// poll a gateway, see a task, or write to a user's folders to group chats.
function registerSidebar(ctx, runtime, registry) {
  const links = atom([])
  const key = [id,'session-links','v1']
  const cache = SDK.queryClient
  if (SDK.SESSION_LINKS_AREA) {
    ctx.register({id:'session-links',area:SDK.SESSION_LINKS_AREA,data:{links}})
  } else {
    ctx.register({id:'mark',area:SESSION_ROW_AREAS.trailing,
      data:{render:props=>h(Mark,{...props,registry,runtime})}})
  }
  // Activity may mount long after the last result and cache eviction.
  const off = cache?.getQueryCache().subscribe(({type,query})=>{
    if (type==='observerAdded' && query.state.data===undefined &&
        query.queryKey.length===key.length && key.every((part,i)=>part===query.queryKey[i])) {
      cache.setQueryData(key,links.get())
    }
  })
  function publish() {
    const next = runtime.active() && runtime.settings.enabled() && !runtime.failed()
      ? sidebarLinks(runtime.links(), Object.values(registry.all()), targetsOf(runtime.fleet()), runtime.settings.allows)
      : []
    if (JSON.stringify(links.get()) === JSON.stringify(next)) return
    links.set(next)
    cache?.setQueryData(key,next)
  }
  const unsubscribe = signal.subscribe(publish)
  ctx.onDispose(()=>{
    unsubscribe(); off?.()
    links.set([])
    cache?.setQueryData(key,[])
  })
}

const openSettings = () => host.navigate('/settings?tab=plugins&plugin=hermes-linked-work%3Adevices')

export default {
  id,
  name: 'Linked Work',
  version: '0.10.0',
  description: 'Review and start linked threads on connected Hermes profiles.',
  register(ctx) {
    const runtime=createRuntime(host,ctx,refresh,workspaceUI)
    runtime.start()
    const registry = book(ctx.storage)
    registry.links = membership(ctx.storage)
    registerSidebar(ctx,runtime,registry)
    registry.relay = runRelay(ctx, registry, registry.links, refresh, runtime)
    ctx.register({id:'footer',area:SDK.STATUSBAR_AREAS.right,
      data:{id:id+':footer',toggleLabel:'Linked Work',render:()=>h(LinkedFooter,{runtime,registry})}})
    ctx.register({id:'guide',area:COMPOSER_AREAS.middleware,
      data:{handler:draft=>runtime.note(draft,host.state.focusedSessionOwner.get())}})
    ctx.registerSettingsPage?.({id:'devices', title:'Linked Work', icon:'git-merge',
      render:()=>h(LinkedSettings,{runtime,legacy:registry.links})})
    ctx.register({id:'devices-command',area:PALETTE_AREA,data:{id:id+'.devices',label:'Manage linked devices',
      keywords:['linked','work','profiles'],run:openSettings}})
    ctx.register({
      id: 'back',
      area: PALETTE_AREA,
      data: {
        id: id + '.back',
        label: 'Open coordinating chat',
        keywords: ['linked', 'work', 'parent'],
        run: () => {
          const parent = coordinatingChat(
            runtime, registry,
            host.state.focusedSessionOwner.get(),
            host.state.focusedStoredSessionId.get()
          )
          if (parent) void openThread(parent)
          else warn('No unique coordinating chat for this thread.')
        },
      },
    })
    ctx.register({
      id: 'plan',
      area: TRANSCRIPT_DIRECTIVE_AREA,
      data: {
        name: 'linked-work',
        render: ({ attrs, source, sessionId, streaming }) => {
          const items = plan(attrs)
          const reference=Object.keys(attrs||{}).length===1 && /^request-[a-f0-9]{32}$/.test(attrs?.id)
          return (items || reference) && !streaming ? h(IntegratedCard,{runtime,registry,items,sid:sessionId,name:attrs.id}) : source
        },
      },
    })
  },
}
