import { connected, relayStep } from './relay.mjs'

// The plugin lifetime, not a mounted transcript, owns the relay. Keep one operation in flight per job.
export function runRelay(ctx, registry, links, changed, runtime) {
  let active = true
  const delays = new Map()
  const inFlight = new Set()
  const errors = new Set()
  ctx.onDispose(()=>{active=false})
  const pump = () => {
    if (!active || !runtime.settings.enabled()) return
    for (const [group, record] of Object.entries(registry.all())) {
      record.jobs?.forEach((job,i)=>{
        const allowed = () => active && runtime.settings.enabled() && [record.parent,job].every(t =>
          t?.route && runtime.settings.allows(t.install,t.route.targetProfile))
        if (!job.relay || job.relay.done || !allowed() || !connected(links,record.parent,job)) return
        const key = job.relay.nonce
        if (inFlight.size >= 8 || inFlight.has(key) || delays.get(key)>Date.now()) return
        inFlight.add(key)
        void relayStep(runtime.host,registry,links,group,i,allowed).then(result=>{
          delays.set(key,Date.now()+(result==='settled'?12000:2500))
          const recovered = errors.delete(key)
          if (active && (recovered || job.stored !== registry.all()[group]?.jobs?.[i]?.stored)) changed()
        }).catch(()=>{
          delays.set(key,Date.now()+15000)
          errors.add(key)
          if (active) changed()
        }).finally(()=>inFlight.delete(key))
      })
    }
  }
  ctx.setInterval(pump,3000)
  pump()
  return {pump,errors}
}
