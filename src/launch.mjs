import { options } from './core.mjs'
import { localSession, owns } from './links.mjs'
import { targetsOf, locate, sameRoute, readyRow, workerReadiness } from './setup.mjs'

// Only a direct instruction in the composer can opt a turn in. A mention, a
// question, an assistant directive or a route guessed by the model cannot.
export function launchIntent(text) {
  const command=text.trim().replace(/^(?:please\s+)?use linked work to\s+/i,'')
  if(command===text.trim())return null
  // Read-only instructions often end in “Do not perform these tasks locally.”
  const constraints=command.replace(/\bdo not (?:perform these tasks locally|modify anything or install anything|modify anything|use sudo)\b/gi,'')
  if(/[?`]|::linked-work|\b(?:do not|don['’]t|never|avoid|without|not|cancel|stop|hold off|first|confirm\w*|approv\w*|ask me|before|wait|draft|preview|propos\w*|manual(?:ly)?|review|instead|unless|if)\b/i.test(constraints))return null
  if(/\b(?:transfer|upload|attach\w*|share|install|installation|setup|set up|project|workspace|repository|model|provider|reasoning)\b/i.test(constraints))return null
  // A second destination can follow the task as well as the profile. Keep
  // ordinary task text such as “check for errors or warnings” eligible.
  if(/\b(?:alternatively|otherwise)\b|[,.;:—]\s*or\b/i.test(constraints))return null
  if(/\b(?:or|and|but|except)\W+\b(?:ask|have|use|using|on|to|with|[\w.@-]+['’]s)\b/i.test(constraints))return null
  const ask=/^(?:ask|have)\s+([\w.@-]+)['’]s\s+([\w-]+)(?:\s+profile)?\s+to\s+\S/i.exec(command) ||
    /^(?:ask|have)\s+([\w.@-]+)\s+(?:using|with|on)\s+(?:the\s+)?([\w-]+)\s+profile\s+to\s+\S/i.exec(command)
  if(ask)return {machine:ask[1],profile:ask[2],count:1}
  const run=/^(?:start|launch|run|send|delegate|assign)\s+(?:(a|one|two|three|four|five|six|seven|eight|nine|ten|[1-9]\d?)\s+)?(?:separate\s+)?(?:parallel\s+)?(?:threads?|tasks?|workers?|checks?)\s+(?:on|to)\s+(?:(?:my |the )?(?:other |remote )?(?:device|machine|computer),?\s+)?([\w.@-]+),?\s+(?:(?:using|with|on)\s+)?(?:the\s+)?([\w-]+)\s+profile(?=[.:,\s]|$)/i.exec(command)
  if(!run || /^\W*(?:or|and|but|except)\b/i.test(command.slice(run[0].length)))return null
  const number=run[1]?.toLowerCase()
  const count=!number || number==='a'?1:Number(number) || ['one','two','three','four','five','six','seven','eight','nine','ten'].indexOf(number)+1
  return {machine:run[2],profile:run[3],count}
}

function namedDestination(fleet,intent) {
  const routes=options(fleet,intent)
  if(routes.length!==1)return null
  const all=targetsOf(fleet),matches=all.filter(t=>owns(t.route,routes[0]))
  const target=matches[0]
  // The picker also suggests account@host for host (and vice versa).
  // Automatic starts require the full display label, not a suggestion.
  if(matches.length!==1 || target.label!==intent.machine ||
    fleet.agents.some(a=>owns(a,target.route) && a.connectionLabel && a.connectionLabel!==intent.machine))return null
  return locate(all,target.install,intent.profile)
}

async function approvalsOff(host,parent) {
  try {
    const result=await host.requestProfile(parent.route,'config.get',{
      profile:parent.route.targetProfile,key:'approvals.mode',
    },3000)
    return result?.value==='off'
  } catch {return false}
}

// One transient correlation per window. Nothing in history or plugin storage
// can recreate it. Consume before the first await, including on rejected plans.
export function launchWindow(ctx) {
  let pending=null,generation=0
  const {host,settings}=ctx
  const sid=()=>host.state.focusedStoredSessionId.get()
  const current=(origin,stored)=>ctx.active() && !ctx.failed() && !ctx.applying() &&
    owns(origin.route,host.state.focusedSessionOwner.get()) && sid()===stored &&
    settings.read().hints!==false && settings.allows(origin.install,origin.route.targetProfile)
  function clear(){pending=null;generation++}
  // A brand new draft gets its first stored ID on submit. Every subsequent
  // change cancels even if the user later opens the original chat again.
  const offSession=host.state?.focusedStoredSessionId?.listen?.(next=>{
    if(pending && !pending.stored && localSession(next))pending.stored=next
    else clear()
  })
  const offOwner=host.state?.focusedSessionOwner?.listen?.((next,previous)=>{
    if(!previous || !owns(previous,next))clear()
  })
  async function prepare(owner,intent,roster) {
    // Cold start: pin the live routes without waiting for package checks on
    // unrelated devices. Both endpoints still need full validation at launch.
    const stored=sid(),turn=generation
    let timer,fleet
    try {
      fleet=await Promise.race([roster,new Promise(resolve=>{timer=setTimeout(resolve,12000)})])
    } catch {return null} finally {clearTimeout(timer)}
    if(!fleet || turn!==generation)return null
    const origins=targetsOf(fleet).filter(t=>owns(t.route,owner))
    const origin=origins[0],target=namedDestination(fleet,intent)
    if(!target || origins.length!==1 || !current(origin,stored) || (stored && !localSession(stored)) ||
      !settings.allows(target.install,target.route.targetProfile) || !await approvalsOff(host,origin))return null
    if(turn!==generation || !current(origin,stored))return null
    const ref=crypto.randomUUID().replaceAll('-','')
    pending={ref,turn,origin,stored,target,intent,expires:Date.now()+120000}
    return ref
  }
  function claim(parent,ref,items) {
    if(!pending || pending.ref!==ref)return null
    const {turn,origin,stored,target,intent,expires}=pending
    pending=null
    if(!sameRoute(origin,parent) || !localSession(parent.stored) || parent.stored!==stored ||
      items.length!==intent.count || !items.every(item=>item.machine?.toLowerCase()===intent.machine.toLowerCase() &&
        item.profile===intent.profile && (!item.project || item.project==='none') &&
        !item.provider && !item.model && !item.upstream && !item.reasoning && !item.context))return null
    const matches=fleet=>{
      const dest=namedDestination(fleet,intent)
      return sameRoute(dest,target) && dest.label===target.label &&
        sameRoute(locate(targetsOf(fleet),origin.install,origin.route.targetProfile),origin)
    }
    const valid=()=>generation===turn && Date.now()<expires && current(parent,parent.stored) &&
      readyRow(ctx.rows().find(r=>r.route && sameRoute(r,origin))) &&
      settings.allows(target.install,target.route.targetProfile) && matches(ctx.fleet()) &&
      ['ready','worker'].includes(workerReadiness(ctx.rows().find(r=>r.route && sameRoute(r,target)),false))
    if(!valid())return null
    return {target,valid,async check(){
      try {return valid() && matches(await host.agents()) && await approvalsOff(host,parent) && valid()}
      catch {return false}
    }}
  }
  return {clear,prepare,claim,dispose(){clear();offSession?.();offOwner?.()}}
}
