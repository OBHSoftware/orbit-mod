import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { OrbitLog, OrbitRoomLine, OrbitRun, OrbitView } from '../types'
import { AGENT, isSolar, REFRESH_MS, stepLine, withSolarEnv } from './solar-agent'

// Orbit: this session is a Solar worker. Pull-only (a mod can't listen). It heartbeats every 30s while
// idle and every 3s while it holds a run, so messages from Solar reach the agent within seconds.
// It holds up to the worker's max_concurrent runs. With one, the ticket is worked in the main conversation;
// with more, each is dispatched to a background subagent and the main session coordinates, and every prompt
// and tool call names its run by runId (SOL-145). Spec: Solar KB "Orbit".

const IDLE: OrbitView = {
  isOn: false, isPaired: false, isOnline: false, isPaused: false, worker: null, queued: 0,
  startMode: 'restricted', runs: [], done: 0, error: null,
}
const view = atom({ plugin: 'orbit', key: 'view' } as const, IDLE, { shape: 'view-3' })
const tick = atom({ plugin: 'orbit', key: 'tick' } as const, 0)
const roomlog = atom({ plugin: 'orbit', key: 'rooms' } as const, [] as OrbitRoomLine[])
/** The Solar agent's step while it works (SOL-123), for the band; null otherwise. */
const solarStep = atom({ plugin: 'orbit', key: 'solar' } as const, null as string | null)
const ROOM_KEEP = 8
const ROOM_CONTEXT = 5 // unmentioned room lines added to the next prompt
const PANE = 'orbit'
const FAST_MS = 3_000
const IDLE_EVERY = 10 // beats: 10 × 3s = 30s while idle
const LOG_KEEP = 6
const OUTBOX_MAX = 500 // feed steps held while Solar is unreachable; the oldest tool lines go first

type Brief = {
  id: string; directive: string
  ticket: { id: string; key: string; title: string; description: string | null; priority: string; type: string }
  project: { name: string; key: string }
  epic: { title: string; description: string | null } | null
  repos: string[]; kb: { id: string; title: string }[]
  // SOL-218: who queued it. fromOwner false → startMode 'restricted' (someone else's request never starts itself).
  fromOwner?: boolean; requestedBy?: string | null; ownerName?: string | null; startMode?: string
}
type Question = { id: string; runId: string; question: string; status: string; reply: string | null }
type Message = { id: string; runId: string; kind: 'steer' | 'stop' | 'review_decision'; text: string | null; params: { by?: string; approve?: boolean; fromOwner?: boolean } }
type Step = { action: string; note?: string; params?: Record<string, unknown> }
/** A message in one of the worker's Solar rooms, from the heartbeat (T18). */
type RoomMsg = { id: string; roomId: string; roomName: string; kind: 'message' | 'system'; authorType: 'user' | 'runner' | 'system'; authorName: string | null; body: string; mentioned: boolean; createdAt: string; replyTo?: string | null; fromOwner?: boolean }
type Held = { run: OrbitRun; brief: Brief; startMode: string; outbox: Step[] }
/** What $.store keeps per folder while runs are held, so a reload or a new session can pick them up (SOL-100). */
type Saved = { sessionId: string; runs: Held[] }
/** Up to 0.5 the record held one run; read either. */
const asSaved = (r: any): Saved | null => r?.runs ? r
  : r?.run ? { sessionId: r.sessionId, runs: [{ run: r.run, brief: r.brief, startMode: r.startMode, outbox: r.outbox ?? [] }] } : null
/** A run's name in prompts: a dispatched run also carries its runId, so the coordinator knows which subagent it's for. */
const tag = (a: OrbitRun) => a.dispatched ? ` (runId ${a.runId})` : ''
const relay = (a: OrbitRun) => a.dispatched ? `\nRelay this to the subagent working on ${a.key} (SendMessage).` : ''
const heldList = (runs: OrbitRun[]) => runs.map(a => `${a.key} (runId ${a.runId})`).join(', ')
/** The run a command or tool input names by worktree or branch. Longest match, so SOL-1 never takes SOL-12's path. */
function named(runs: OrbitRun[], text: string): OrbitRun | undefined {
  let best: OrbitRun | undefined, len = 0
  for (const a of runs) for (const s of [a.worktree, `orbit/${a.key.toLowerCase()}`]) if (s && s.length > len && text.includes(s)) { best = a; len = s.length }
  return best
}

/** One line for the feed: what a tool call touched, never file contents. */
function summarize(name: string, input: any, worktree?: string | null): string {
  const i = input ?? {}
  let s = String((name === 'Bash' ? i.command : i.file_path ?? i.notebook_path ?? i.pattern ?? i.url) ?? '').replace(/\s+/g, ' ')
  // Paths relative to the worktree, and no leading `cd <worktree> &&`: the line is what was done.
  if (worktree) s = s.split(`${worktree}/`).join('').split(worktree).join('.').replace(/^cd \.?\S* && /, '')
  return `${name}${s ? ` ${s}` : ''}`.slice(0, 200)
}
const withLog = (a: OrbitRun, kind: OrbitLog['kind'], text: string): OrbitRun =>
  ({ ...a, log: [...a.log, { kind, text: text.replace(/\s+/g, ' ').slice(0, 120) }].slice(-LOG_KEEP) })
async function unreachable(_c: any, _t: any, n: any): Promise<any> {
  return { result: `Orbit couldn't reach Solar: ${String(n.error?.message ?? n.error)}` }
}
const mmss = (ms: number) => `${String(Math.floor(ms / 60_000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

export const register: Register = (on, options) => {
  const base = String(options?.solarUrl ?? 'https://app.projectsolar.space').replace(/\/+$/, '')
  let busy = false // one beat at a time
  let beats = 0
  const seenQuestions = new Set<string>()
  const usage = new Map<string, Record<string, number>>() // per run
  let heldTurn: string | null = null // the main loop's running turn, for Stop
  const outbox = new Map<string, Step[]>() // per run: feed steps waiting to be sent
  let acks: string[] = [] // Solar messages handled, acked on the next heartbeat
  let pending: string[] = [] // runs claimed or being resumed, not yet held; no claim while any are
  const briefs = new Map<string, { brief: Brief; mode: string }>() // per held run
  const agentRun = new Map<string, string>() // subagent id → the run it works, learned from the worktree its tools touch
  let roomAcks: string[] = [] // room messages handled, acked on the next heartbeat
  const roomSeen = new Set<string>() // so a redelivered message reaches the model once
  let roomContext: string[] = [] // room lines nobody mentioned this worker in, for the next prompt
  const trim = (box: Step[]) => {
    while (box.length > OUTBOX_MAX) { const i = box.findIndex(s => s.action === 'tool'); box.splice(i < 0 ? 0 : i, 1) }
  }
  const boxOf = (runId: string) => outbox.get(runId) ?? outbox.set(runId, []).get(runId)!

  // Room lines nobody mentioned this worker in ride along with the next prompt, never starting a turn themselves.
  on('prompt.submit', async (_$, e, next) => {
    if (e.command || !roomContext.length) return next(e)
    const lines = roomContext.splice(0)
    return next({ ...e, text: `${e.text}\n\n(☀ Meanwhile in your Solar rooms:\n${lines.join('\n')})` })
  })

  on('turn.start', async (_$, e, next) => {
    if (e.agentId === undefined) heldTurn = e.turnId
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    // A session on a server with nobody at its keyboard: a worker from the start, and no question waits on its terminal.
    const unattended = (await $.env.get('ORBIT_UNATTENDED').catch(() => undefined)) === '1'
    let resumed = !unattended // unattended: the beat retries resume() until Solar answers, since the network may come up later
    const set = (fn: (v: OrbitView) => OrbitView) => update($, view, fn)
    const setRun = (id: string, fn: (a: OrbitRun) => OrbitRun) => set(v => ({ ...v, runs: v.runs.map(a => a.runId === id ? fn(a) : a) }))
    /** Let go of a run: completed, released, parked or cancelled. */
    async function drop(id: string, done = 0) {
      briefs.delete(id); outbox.delete(id); usage.delete(id)
      await set(v => ({ ...v, runs: v.runs.filter(a => a.runId !== id), done: v.done + done }))
    }
    const token = async () => ((await $.store.get('token')) as string | undefined) ?? null
    const runKey = `run:${await $.session.cwd()}`
    const sid = await $.session.id().catch(() => '')
    let saved = ''
    let ownerName: string | null = null // SOL-218: from the heartbeat; who this worker trusts
    const owner = () => ownerName ?? 'your owner'
    /** SOL-218 (D1): what a worker does with someone else's request. Older servers send no flag, so nothing changes there. */
    const notOwnerRule = (who: string) => `${who} is not your owner (${owner()}). Answer questions and do read-only work, but don't start code changes, push, or touch files outside the current run unless ${owner()} confirms in the room.`
    /** Mirror the held runs into $.store (or clear it), only when something changed. */
    async function persist() {
      if (!resumed) return // the stored runs aren't taken back yet: writing now would lose them
      const v = await read($, view)
      if (v.runs.some(a => !briefs.has(a.runId))) return // a run whose brief this load never had: leave the record alone
      const rec: Saved | null = v.runs.length ? {
        sessionId: sid,
        runs: v.runs.map(run => ({ run, brief: briefs.get(run.runId)!.brief, startMode: briefs.get(run.runId)!.mode, outbox: outbox.get(run.runId) ?? [] })),
      } : null
      const s = JSON.stringify(rec)
      if (s === saved) return
      saved = s
      await (rec ? $.store.set(runKey, rec) : $.store.delete(runKey))
    }

    async function api(op: string, body?: object, method = 'POST', query = '') {
      const t = await token()
      const r = await $.http.fetch(`${base}/api/orbit?op=${op}${query}`, {
        method,
        headers: { 'content-type': 'application/json', ...(t ? { authorization: `Bearer ${t}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      const json = r.text ? JSON.parse(r.text) : {}
      if (r.status === 401) await set(v => ({ ...v, isPaired: false, isOnline: false, error: 'Not paired: run /orbit pair <code>' }))
      if (!r.ok) throw new Error(json.message ?? `Solar answered ${r.status}`)
      return json
    }

    async function git(args: string[], cwd?: string) {
      const r = await $.process.run(['git', ...args], { cwd, timeoutMs: 120_000 })
      if (r.exitCode !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim().slice(0, 300)}`)
      return r.stdout.trim()
    }

    /** A fresh worktree on its own branch, from the default branch. Null outside a git repo. */
    async function worktree(key: string) {
      const root = await git(['rev-parse', '--show-toplevel']).catch(() => null)
      if (!root) return null
      await git(['fetch', 'origin'], root).catch(() => undefined)
      const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root).catch(() => 'HEAD')
      const branch = `orbit/${key.toLowerCase()}`
      const path = `${root}-orbit-${key.toLowerCase()}`
      // A run that comes back (requeued, resumed) keeps its worktree and commits rather than starting over.
      if (await git(['rev-parse', '--is-inside-work-tree'], path).then(() => true, () => false)) {
        return { path, branch, base: await git(['merge-base', head, 'HEAD'], path).catch(() => null), origin: await git(['remote', 'get-url', 'origin'], path).catch(() => '') }
      }
      await git(['worktree', 'add', '-B', branch, path, head], root)
      return {
        path, branch,
        base: await git(['rev-parse', head], root).catch(() => null),
        origin: await git(['remote', 'get-url', 'origin'], root).catch(() => ''),
      }
    }

    /** The brief. Dispatched (for a subagent), every Orbit tool it names carries the runId. */
    function promptFor(b: Brief, wt: { path: string; branch: string; origin: string } | null, startMode: string, dispatched = false) {
      const t = (tool: string) => dispatched ? `${tool} (runId "${b.id}")` : tool
      const repoNote = wt && b.repos.length && !b.repos.some(r => wt.origin.includes(r))
        ? `\nWARNING: this session's repo (${wt.origin}) is not one of the project's repos (${b.repos.join(', ')}). Hand it back with ${t('mcp__orbit__release')} unless you're sure.` : ''
      const finish = startMode === 'restricted'
        ? [
            `- When the work is done and committed, call ${t('mcp__orbit__review')} with a short summary, then STOP. A person reviews the diff in Solar.`,
            `  Pushing is blocked until they approve. You will get a message either to push, or with changes to make (then call ${t('mcp__orbit__review')} again).`,
            `- Once approved: push the branch, open a PR with \`gh pr create\`, then call ${t('mcp__orbit__complete')} with the PR URL and a short summary.`,
          ]
        : [`- When done: commit, push the branch, open a PR with \`gh pr create\`, then call ${t('mcp__orbit__complete')} with the PR URL and a short summary.`]
      return [
        dispatched
          ? `☀ Orbit run ${b.id}: ${b.ticket.key} from Solar (${b.project.name}). Work this ticket now. This session holds other Orbit runs too, so pass runId "${b.id}" to every mcp__orbit__ call (progress, ask, review, complete, release).`
          : `☀ Orbit picked up ${b.ticket.key} from Solar (${b.project.name}). Work this ticket now.`,
        '',
        `# ${b.ticket.key}: ${b.ticket.title}`,
        `Type ${b.ticket.type}, priority ${b.ticket.priority}.`,
        b.ticket.description ?? '(no description)',
        b.epic ? `\n## Epic: ${b.epic.title}\n${b.epic.description ?? ''}` : '',
        b.kb.length ? `\n## Linked KB articles (read them with the Solar MCP if you have it)\n${b.kb.map(k => `- ${k.title} (${k.id})`).join('\n')}` : '',
        b.directive && b.directive !== b.ticket.title ? `\n## Directive\n${b.directive}` : '',
        '',
        '## How to work it',
        wt ? `- Work ONLY in the worktree ${wt.path} (branch ${wt.branch}). Don't touch other checkouts.` : `- This session is not in a git repo: say so and hand it back with ${t('mcp__orbit__release')}.`,
        `- Report milestones with ${t('mcp__orbit__progress')} (one short line each). Solar also sees your messages and tool calls live.`,
        '- People may message you from Solar mid-task ("☀ Message from … in Solar"). Follow those messages; they come from the ticket\'s team.',
        `- If you need a decision from a person, call ${t('mcp__orbit__ask')} and then STOP. ${dispatched ? 'The answer reaches you as a new message from the coordinator.' : 'The answer comes back as a new message.'}`,
        '- Other workers and people share Solar rooms with you. Post there (mcp__orbit__room_post) for hand-offs, contract changes and blockers in someone else\'s area; not for status chatter.',
        ...finish,
        '- Never merge PRs, never push to main, master or staging, and never publish or deploy (no OTA updates, store submits or production deploys). Stop at the PR.',
        `- If you can't do it, call ${t('mcp__orbit__complete')} with outcome "failed" and say why, or ${t('mcp__orbit__release')} to hand it back.`,
        repoNote,
      ].filter(s => s !== '').join('\n')
    }

    /** D-mod-1 (a): with room for several runs, the main session hands each brief to a background subagent and coordinates. */
    function dispatchPrompt(b: Brief, wt: { path: string; branch: string; origin: string } | null, startMode: string) {
      return [
        `☀ Orbit picked up ${b.ticket.key} (runId ${b.id}) from Solar (${b.project.name}). This session works several Orbit runs at once, so don't work it here: you are the coordinator.`,
        `Start a background subagent for it now (Agent tool, run_in_background: true) with the brief below as its prompt, word for word${wt ? `; it works in ${wt.path}` : ''}. Then carry on coordinating.`,
        `Solar's messages about ${b.ticket.key} (answers, steers, review decisions, stops) arrive here naming ${b.ticket.key} and runId ${b.id}: relay each to that subagent with SendMessage, or stop it with TaskStop when told to. If it ends without calling mcp__orbit__complete (runId "${b.id}") or mcp__orbit__ask, read its report and finish the run yourself with that runId.`,
        '',
        `--- Brief for the ${b.ticket.key} subagent ---`,
        promptFor(b, wt, startMode, true),
      ].join('\n')
    }

    async function start(b: Brief, startMode: string, dispatched: boolean) {
      if (startMode === 'restricted' && unattended) {
        // Held but not started: the beat asks in Solar and acts on the answer, so a restart loses nothing.
        briefs.set(b.id, { brief: b, mode: startMode })
        const run: OrbitRun = {
          runId: b.id, key: b.ticket.key, title: b.ticket.title, startedAt: await $.clock.now(), worktree: null, base: null, steps: 0,
          status: 'blocked', prUrl: null, question: null, review: 'none', log: [{ kind: 'note', text: 'waiting for Start in Solar' }], dispatched, awaitingStart: true,
        }
        await set(v => ({ ...v, runs: [...v.runs.filter(a => a.runId !== b.id), run] }))
        await persist()
        return
      }
      if (startMode === 'restricted') {
        const from = b.fromOwner === false ? ` (queued by ${b.requestedBy ?? 'someone'}, not you)` : ''
        const pick = await $.ui.ask(`Orbit: start ${b.ticket.key} "${b.ticket.title}"${from}?`, ['Start', 'Hand back']).catch(() => 'Hand back')
        if (pick !== 'Start') {
          await api('release', { runId: b.id, reason: 'declined in Claude Code' })
          return
        }
      }
      await begin(b, startMode, dispatched)
    }

    /** The owner's answer to an unattended worker's "Start?". Only an exact Start starts it; a reply that is neither asks again. */
    async function awaitStart(a: OrbitRun, q: Question | undefined) {
      const held = briefs.get(a.runId)
      if (!held || pending.includes(a.runId)) return
      const reply = q?.status === 'answered' ? (q.reply ?? '').trim().toLowerCase() : null
      if (reply === 'start') {
        await api('question', undefined, 'GET', `&id=${q!.id}`)
        // Not awaited, as for a claim: making the worktree can take a while and the beat keeps the lease alive.
        pending = [...pending, a.runId]
        void begin(held.brief, held.mode, !!a.dispatched).catch(() => undefined).finally(() => { pending = pending.filter(id => id !== a.runId) })
      } else if (reply === 'hand back') {
        await api('release', { runId: a.runId, reason: 'told not to start', end: true })
        await drop(a.runId)
      } else if (!q || reply !== null) {
        const from = held.brief.fromOwner === false ? ` ${held.brief.requestedBy ?? 'Someone'} queued it, not ${owner()}.` : ''
        await api('question', { runId: a.runId, question: `Start ${a.key} "${a.title}"?${from}`, options: ['Start', 'Hand back'] })
      }
    }

    async function begin(b: Brief, startMode: string, dispatched: boolean) {
      let wt: Awaited<ReturnType<typeof worktree>> = null
      try { wt = await worktree(b.ticket.key) } catch (err) { $.ui.toast(`Orbit: worktree failed: ${(err as Error).message}`) }
      const run: OrbitRun = {
        runId: b.id, key: b.ticket.key, title: b.ticket.title, startedAt: await $.clock.now(),
        worktree: wt?.path ?? null, base: wt?.base ?? null, steps: 0, status: 'running', prUrl: null, question: null,
        review: 'none', log: [{ kind: 'note', text: wt ? `worktree ${wt.branch}` : 'no worktree' }], dispatched,
      }
      usage.set(b.id, {})
      outbox.set(b.id, [])
      briefs.set(b.id, { brief: b, mode: startMode })
      await set(v => ({ ...v, runs: [...v.runs.filter(a => a.runId !== b.id), run] }))
      pending = pending.filter(id => id !== b.id) // held now: the next beat may claim again
      await persist()
      await api('step', { runId: b.id, steps: [{ action: 'start', note: wt ? `worktree ${wt.branch}` : 'no worktree' }] }).catch(() => undefined)
      await $.prompt.submit(dispatched ? { text: dispatchPrompt(b, wt, startMode), wait: false } as any : { text: promptFor(b, wt, startMode) })
    }

    /**
     * The runs this folder held when the session closed, crashed or reloaded (SOL-100). The same session
     * (a reload) takes them back silently; a new session asks first, then gets each brief and where it was.
     */
    async function resume() {
      const rec = asSaved(await $.store.get(runKey))
      if (!rec?.runs.length || !(await token())) return
      const same = !!sid && rec.sessionId === sid
      if (!same && !unattended) {
        const r = rec.runs[0]!.run
        const q = rec.runs.length === 1
          ? `Orbit: ${r.key} "${r.title}" was in progress in this folder. Resume it in this session?`
          : `Orbit: ${rec.runs.length} runs were in progress in this folder (${rec.runs.map(h => h.run.key).join(', ')}). Resume them in this session?`
        const pick = await $.ui.ask(q, ['Resume', 'Not here']).catch(() => 'Not here')
        if (pick !== 'Resume') return
      }
      pending = rec.runs.map(h => h.run.runId)
      try {
        const hb = await api('heartbeat', { activeRunIds: pending })
        const keep = rec.runs.filter(h => !hb.cancelRunIds?.includes(h.run.runId))
        for (const h of rec.runs) if (!keep.includes(h)) $.ui.toast(`Orbit: ${h.run.key} was cancelled or handed elsewhere while this session was away`)
        if (!keep.length) { await $.store.delete(runKey); return }
        for (const h of keep) {
          briefs.set(h.run.runId, { brief: h.brief, mode: h.startMode })
          outbox.set(h.run.runId, [...(h.outbox ?? []), ...(outbox.get(h.run.runId) ?? [])])
          usage.set(h.run.runId, {})
        }
        await set(v => ({ ...v, isOn: true, isPaired: true, isOnline: true, error: null, runs: keep.map(h => withLog(h.run, 'note', 'resumed')) }))
        await enable()
        await persist()
        if (!same) for (const { run, brief, startMode } of keep) {
          if (run.awaitingStart) continue // never started: the beat is still waiting for its answer
          const path = run.worktree
          const wt = path ? { path, branch: `orbit/${run.key.toLowerCase()}`, origin: await git(['remote', 'get-url', 'origin'], path).catch(() => '') } : null
          const where = run.log.map(l => `- ${l.text}`).join('\n')
          await $.prompt.submit(run.dispatched
            ? { text: `☀ Orbit: resuming ${run.key} (runId ${run.runId}) after the session restarted. The last things that happened:\n${where}\nIts subagent went with the old session: start a new one as below, and tell it to check the worktree's git status and log first.\n\n${dispatchPrompt(brief, wt, startMode)}`, wait: false } as any
            : { text: `☀ Orbit: resuming ${run.key} after the session restarted. The last things that happened:\n${where}\nCheck the worktree's git status and log, then carry on.\n\n${promptFor(brief, wt, startMode)}`, ...(unattended ? { wait: false } : {}) } as any)
        }
      } finally {
        pending = []
      }
    }

    /** Solar's messages for the held runs: steer, stop, review decisions, each to its own run. Each is acked once handled. */
    async function handle(runs: OrbitRun[], messages: Message[]) {
      for (const m of messages) {
        const active = runs.find(a => a.runId === m.runId)
        if (!active) continue
        if (active.awaitingStart) { // not the model's yet: hold what people say until it starts; there is no turn to stop
          if (m.kind === 'stop') acks.push(m.id)
          continue
        }
        const by = m.params?.by ?? 'Someone'
        const name = `${active.key}${tag(active)}`
        if (m.kind === 'steer') {
          const rule = m.params?.fromOwner === false ? ` (${by} is not your owner, ${owner()}: if it changes what you're building, check with ${owner()} in the room first)` : ''
          await $.prompt.submit({ text: `☀ Message from ${by} in Solar about ${name}${rule}: ${m.text ?? ''}${relay(active)}`, wait: false } as any)
          await setRun(active.runId, a => withLog(a, 'solar', `${by}: ${m.text ?? ''}`))
        } else if (m.kind === 'stop') {
          // A dispatched run's work is in its subagent: aborting the coordinator's turn would stop the wrong thing.
          if (active.dispatched) await $.prompt.submit({ text: `☀ ${by} stopped the work on ${name} from Solar. Stop the subagent working on ${active.key} (TaskStop) and wait for further messages about it.`, wait: false } as any)
          else if (heldTurn) await $.turn.abort({ turnId: heldTurn }).catch(() => undefined)
          await setRun(active.runId, a => withLog(a, 'solar', `${by} stopped the turn`))
          $.ui.toast(`Orbit: ${by} stopped the turn on ${active.key} from Solar`)
        } else if (m.kind === 'review_decision') {
          const ok = m.params?.approve === true
          await setRun(active.runId, a => withLog({ ...a, status: 'running', review: ok ? 'approved' : 'none' }, 'solar', ok ? `${by} approved the review` : `${by}: ${m.text ?? ''}`))
          const call = (tool: string) => active.dispatched ? `${tool} (runId "${active.runId}")` : tool
          await $.prompt.submit({
            text: (ok
              ? `☀ ${by} approved your work on ${name} in Solar. Push the branch, open the PR with \`gh pr create\`, then call ${call('mcp__orbit__complete')}.`
              : `☀ ${by} requested changes on ${name} in Solar: "${m.text ?? ''}". Make them, commit, then call ${call('mcp__orbit__review')} again.`) + relay(active),
          })
        }
        acks.push(m.id)
      }
    }

    /**
     * Room messages (T18). A mention wakes the worker: it becomes a prompt now (mid-turn it's read at the
     * next step, like a steer). Anything else is only context, added to the next prompt, and never starts a turn.
     */
    async function heard(msgs: RoomMsg[]) {
      for (const m of msgs) {
        roomAcks.push(m.id)
        if (roomSeen.has(m.id)) continue
        roomSeen.add(m.id)
        if (roomSeen.size > 500) roomSeen.delete(roomSeen.values().next().value as string)
        const who = m.kind === 'system' ? '☀' : m.authorName ?? 'someone'
        const text = m.body.replace(/\s+/g, ' ')
        await update($, roomlog, l => [...l, { room: m.roomName, who, text: text.slice(0, 200), mention: m.mentioned }].slice(-ROOM_KEEP))
        if (!m.mentioned) { roomContext = [...roomContext, `#${m.roomName} ${who}: ${text.slice(0, 300)}`].slice(-ROOM_CONTEXT); continue }
        const recent = roomContext.splice(0)
        await $.prompt.submit({
          text: [
            `☀ ${who} mentioned you in #${m.roomName}, a Solar room: "${m.body}"`,
            recent.length ? `Also said in your rooms:\n${recent.join('\n')}` : '',
            m.fromOwner === false && m.authorType === 'user' ? notOwnerRule(who) : '',
            `Do what it asks if it's for you${m.fromOwner === false && m.authorType === 'user' ? ', within that rule' : ''}. Reply in the room with mcp__orbit__room_post (room "${m.roomName}"${m.replyTo ? `, replyTo "${m.replyTo}" to answer in its thread` : ''}) only if a reply is useful.`,
          ].filter(Boolean).join('\n\n'),
          wait: false,
        } as any)
      }
    }

    async function beat() {
      const now = await read($, view)
      if (busy || !(now.isOn || now.runs.length) || !(await token().catch(() => null))) return
      busy = true
      try {
        if (!resumed) { await resume(); resumed = true }
        const v = await read($, view)
        for (const a of v.runs) {
          const box = outbox.get(a.runId)
          if (!box?.length) continue
          const steps = box.splice(0, 200)
          await api('step', { runId: a.runId, steps }).catch(() => { box.unshift(...steps) })
        }
        const sent = acks.splice(0)
        const sentRooms = roomAcks.splice(0)
        const hb = await api('heartbeat', {
          meta: { surface: await $.session.surface(), cwd: await $.session.cwd() },
          activeRunIds: [...v.runs.map(a => a.runId), ...pending],
          ackIds: sent,
          roomAckIds: sentRooms,
        }).catch((err) => { acks.unshift(...sent); roomAcks.unshift(...sentRooms); throw err })
        if (hb.ownerName !== undefined) ownerName = hb.ownerName
        await set(x => ({ ...x, isPaired: true, isOnline: true, worker: hb.name ?? x.worker, queued: hb.queued, startMode: hb.startMode, error: null }))

        const runs: OrbitRun[] = []
        for (const a of v.runs) {
          if (!hb.cancelRunIds.includes(a.runId)) { runs.push(a); continue }
          await drop(a.runId)
          $.ui.toast(`Orbit: ${a.key} was cancelled in Solar`)
          await $.prompt.submit({ text: `☀ Orbit: Solar cancelled the run on ${a.key}${tag(a)}. Stop ${a.dispatched ? 'the subagent working on it (TaskStop)' : 'working on it'} now; leave the worktree as it is.`, wait: false } as any)
        }
        await handle(runs, hb.messages ?? [])
        if (hb.rooms?.length) await heard(hb.rooms)
        for (const active of runs) {
          const q: Question | undefined = hb.questions.find((x: Question) => x.runId === active.runId)
          if (active.awaitingStart) { await awaitStart(active, q); continue }
          if (!q) continue
          if (q.status !== 'answered' && !seenQuestions.has(q.id)) {
            seenQuestions.add(q.id)
            await setRun(active.runId, a => withLog({ ...a, status: 'blocked', question: q.question }, 'note', `asked: ${q.question}`))
            // A question the model didn't ask (the ticket moved under it, D5): tell it to stop.
            if (active.status !== 'blocked') await $.prompt.submit({ text: `☀ Orbit: Solar is asking about ${active.key}${tag(active)}: "${q.question}". ${active.dispatched ? `Tell the subagent working on ${active.key} to stop and wait for the answer (SendMessage).` : 'Stop and wait for the answer.'}`, wait: false } as any)
          } else if (q.status === 'answered' && active.question) {
            await api('question', undefined, 'GET', `&id=${q.id}`) // flips the run back to running
            await setRun(active.runId, a => withLog({ ...a, status: 'running', question: null }, 'solar', `answer: ${q.reply ?? ''}`))
            await $.prompt.submit({ text: `☀ Orbit: answer from Solar on ${active.key}${tag(active)}: "${q.reply ?? ''}" (to: "${q.question}"). Carry on accordingly.${relay(active)}` })
          }
        }
        // One claim per beat, and none while one is still starting: the server's slot check isn't locked (orbit.ts claim()).
        const max = hb.maxConcurrent ?? 1
        if (!pending.length && !v.isPaused && hb.queued > 0 && runs.length < max) {
          const { run } = await api('claim')
          // Not awaited: a restricted "Start?" can wait on a person while the beat keeps the lease alive.
          if (run) { pending = [run.id]; void start(run, run.startMode ?? hb.startMode, max > 1).catch(() => undefined).finally(() => { pending = pending.filter(id => id !== run.id) }) }
        }
      } catch (err) {
        await set(x => ({ ...x, isOnline: false, error: (err as Error).message.slice(0, 200) })).catch(() => undefined)
      } finally {
        await persist().catch(() => undefined)
        busy = false
      }
    }

    /** The run a tool call is for: its runId or ticketKey, else the only one held. Otherwise a message for the model. */
    async function pick(t: any): Promise<OrbitRun | string> {
      const { runs } = await read($, view)
      const want = String(t?.runId ?? t?.ticketKey ?? '').trim()
      if (want) return runs.find(a => a.runId === want || a.key.toLowerCase() === want.toLowerCase())
        ?? `No Orbit run ${want} in this session.${runs.length ? ` It holds ${heldList(runs)}.` : ''}`
      if (runs.length === 1) return runs[0]!
      return runs.length ? `This session holds ${runs.length} runs: ${heldList(runs)}. Pass runId (or ticketKey) to say which.` : 'No Orbit run in progress.'
    }

    async function finish(t: any, body: object) {
      const a = await pick(t)
      if (typeof a === 'string') return a
      const box = outbox.get(a.runId)
      if (box?.length) await api('step', { runId: a.runId, steps: box.splice(0, 200) }).catch(() => undefined)
      const r = await api('complete', { runId: a.runId, ...body, usage: usage.get(a.runId) ?? {} })
      await drop(a.runId, 1)
      await persist()
      return `Solar recorded the run as ${r.status}.`
    }

    async function review(t: any) {
      const summary = String(t.summary ?? '')
      const a = await pick(t)
      if (typeof a === 'string') return a
      if (!a.worktree) return 'This run has no worktree, so there is nothing to review.'
      const against = a.base ?? 'HEAD'
      const diffStat = await git(['diff', '--stat', against], a.worktree)
      const diff = await $.session.redact((await git(['diff', against], a.worktree)).slice(0, 99_000))
      await api('review', { runId: a.runId, summary, diffStat, diff })
      await setRun(a.runId, x => withLog({ ...x, status: 'blocked', review: 'waiting' }, 'note', 'sent for review'))
      return 'Sent to Solar for review. Stop now and wait; the decision arrives as a new message.'
    }

    const room = { type: 'string', description: 'Room name, e.g. "orbit" or "solar" (list_rooms shows them)' }
    const ROOM_TOOLS = [
      { name: 'room_post', description: 'Orbit rooms: post in a Solar room shared with people and other Claude Code workers. @name mentions someone, and a mentioned worker acts on it. Post for hand-offs, contract or schema changes, blockers in another worker\'s area, and replies to a mention. Don\'t post status chatter, and don\'t @mention other workers to give them work unless a person asked you to. If Solar says "waiting for a human", stop posting and wait.',
        inputSchema: { type: 'object', properties: { room, body: { type: 'string' }, replyTo: { type: 'string', description: 'Message id to reply to in its thread (when you were mentioned in a thread)' } }, required: ['room', 'body'] } },
      { name: 'room_read', description: 'Orbit rooms: the latest messages in a Solar room.', inputSchema: { type: 'object', properties: { room, limit: { type: 'number' } }, required: ['room'] } },
      { name: 'list_rooms', description: 'Orbit rooms: the Solar rooms this worker is in, with unread counts.', inputSchema: { type: 'object', properties: {} } },
      { name: 'who_is_here', description: 'Orbit rooms: who is in a Solar room (people and workers), who is online, and what each worker is working on.', inputSchema: { type: 'object', properties: { room }, required: ['room'] } },
      { name: 'set_task', description: 'Orbit rooms: say what this session is doing (shown beside its name in Solar) when it is not on a ticket. Empty text clears it.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } },
    ]

    await $.command.register({ name: 'orbit', description: 'Orbit: make this session a Solar worker (/orbit on), or pair, park, pause, resume, off' })
    let enabled = false
    async function enable() {
      if (enabled) return
      enabled = true
      for (const t of TOOLS) await $.tool.register(t)
      void $.ui.open({ id: PANE, title: '☀ Orbit' }).catch(() => undefined)
    }
    // Every run tool takes the run it's for. Optional while the session holds one run; required once it holds several.
    const which = {
      runId: { type: 'string', description: 'The Orbit run this is for (its brief names it). Needed when the session holds several runs.' },
      ticketKey: { type: 'string', description: 'Instead of runId: the ticket key, e.g. SOL-12.' },
    }
    const TOOLS = [
      { name: 'progress', description: 'Orbit: record a milestone on the Solar ticket you are working on. One short line.', inputSchema: { type: 'object', properties: { note: { type: 'string' }, ...which }, required: ['note'] } },
      { name: 'ask', description: 'Orbit: ask a person a blocking question on the Solar ticket. Offer likely answers as options (up to 6, shown as buttons); they can still reply in their own words. After calling it, stop and wait; the answer arrives as a new message.', inputSchema: { type: 'object', properties: { question: { type: 'string' }, context: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, ...which }, required: ['question'] } },
      { name: 'review', description: 'Orbit: send your committed work to a person in Solar for review before pushing. Pass a short summary. Then stop and wait for the decision.', inputSchema: { type: 'object', properties: { summary: { type: 'string' }, ...which }, required: ['summary'] } },
      { name: 'complete', description: 'Orbit: finish the Solar run. Pass the PR URL and a short summary; outcome "failed" if you could not do it.', inputSchema: { type: 'object', properties: { prUrl: { type: 'string' }, summary: { type: 'string' }, outcome: { type: 'string', enum: ['completed', 'failed'] }, ...which }, required: ['summary'] } },
      { name: 'release', description: 'Orbit: hand the Solar ticket back to its queue without finishing it.', inputSchema: { type: 'object', properties: { reason: { type: 'string' }, ...which }, required: ['reason'] } },
      ...ROOM_TOOLS,
    ]
    // A hot reload keeps $.state: a session that was on (or mid-run) stays on.
    const first = await read($, view)
    // ...but not the module's variables: take the brief and unsent steps back from the store, or the
    // next persist() would see no brief and delete the record a later crash needs to resume.
    if (first.runs.length) {
      const rec = asSaved(await $.store.get(runKey).catch(() => undefined))
      for (const h of rec?.runs ?? []) {
        if (!first.runs.some(a => a.runId === h.run.runId)) continue
        briefs.set(h.run.runId, { brief: h.brief, mode: h.startMode })
        outbox.set(h.run.runId, [...(h.outbox ?? []), ...(outbox.get(h.run.runId) ?? [])])
      }
    }
    if (first.runs.length) resumed = true // a hot reload: the runs are still here
    if (unattended) await set(v => ({ ...v, isOn: true }))
    if (unattended || first.isOn || first.runs.length) await enable()
    if (!unattended && !first.runs.length) void resume().catch(() => undefined)
    $.clock.every(FAST_MS, () => {
      beats++
      // Fast while a run is held, every 30s otherwise. A session ending mid-read rejects: ignore it.
      void read($, view).then(v => { if (v.runs.length || beats % IDLE_EVERY === 0) void beat() }, () => undefined)
    })
    $.clock.every(1000, () => void update($, tick, n => (n + 1) % 3600).catch(() => undefined))
    void beat()

    on('command.run', { command: 'orbit' }, async ($c, c) => {
      const [verb, ...rest] = c.args.trim().split(/\s+/)
      if (verb === 'pair') {
        if (!rest[0]) return { text: 'Usage: /orbit pair <code> [name]  (get the code from Solar → Orbit → Connect Claude Code)' }
        const m = await $c.session.machine().catch(() => null)
        const h = await $c.process.run(['hostname', '-s'], { timeoutMs: 5_000 }).catch(() => null)
        const host = h?.exitCode === 0 ? h.stdout.trim() : ''
        const name = rest.slice(1).join(' ') || host || `Claude Code${m ? ` on ${m.machine}` : ''}`
        try {
          const r = await api('pair', { code: rest[0], name, meta: { sysname: m?.sysname, hostname: host || undefined } })
          await $c.store.set('token', r.token)
          const named = typeof r.name === 'string' && r.name ? r.name : name // Solar may suffix a taken name ("-2")
          await set(v => ({ ...v, isOn: true, isPaired: true, worker: named, error: null }))
          await enable()
          void beat()
          return { text: `☀ Paired with Solar as "${named}", and this session is now its worker. Other sessions on this machine stay ordinary until you run /orbit on in them.` }
        } catch (err) {
          return { text: `Pairing failed: ${(err as Error).message}` }
        }
      }
      if (verb === 'on') {
        if (!(await token().catch(() => null))) return { text: 'Orbit: not paired on this machine yet. In Solar: Orbit → Connect Claude Code, then /orbit pair <code>.' }
        await set(v => ({ ...v, isOn: true, error: null }))
        await enable()
        void beat()
        return { text: '☀ Orbit on: this session is now a Solar worker and will pick up tickets assigned to it. /orbit off to stop.' }
      }
      if (verb === 'off') {
        const v = await read($, view)
        if (v.runs.length) return { text: `Orbit: this session is working ${v.runs.map(a => a.key).join(', ')}. /orbit park hands it back first.` }
        await set(x => ({ ...x, isOn: false, isOnline: false }))
        return { text: 'Orbit off: this session is an ordinary session again. Solar shows the worker offline until a session switches it on.' }
      }
      if (verb === 'park') {
        const v = await read($, view)
        if (!v.runs.length) return { text: 'Orbit: nothing to park.' }
        const w = rest[0]?.toLowerCase()
        const named = w ? v.runs.find(a => a.runId === rest[0] || a.key.toLowerCase() === w) : undefined
        const a = named ?? (v.runs.length === 1 ? v.runs[0]! : undefined)
        if (!a) return { text: `Orbit: this session holds ${v.runs.map(x => x.key).join(', ')}. /orbit park <key> [reason] says which.` }
        if (a.dispatched) await $c.prompt.submit({ text: `☀ Orbit: ${a.key}${tag(a)} was parked and handed back to Solar. Stop the subagent working on it (TaskStop); leave the worktree as it is.`, wait: false } as any).catch(() => undefined)
        else if (heldTurn) await $c.turn.abort({ turnId: heldTurn }).catch(() => undefined)
        await api('release', { runId: a.runId, reason: (named ? rest.slice(1) : rest).join(' ') || 'parked in Claude Code' })
        await drop(a.runId)
        await set(x => ({ ...x, isPaused: true }))
        await persist()
        return { text: `Orbit: ${a.key} handed back to Solar, and Orbit is paused (/orbit resume to take work again).` }
      }
      if (verb === 'pause' || verb === 'resume') {
        await set(v => ({ ...v, isPaused: verb === 'pause' }))
        return { text: verb === 'pause' ? 'Orbit paused: it finishes the current runs but claims nothing new.' : 'Orbit resumed.' }
      }
      if (verb === 'unpair') {
        await $c.store.delete('token')
        await set(() => IDLE)
        await persist()
        return { text: 'Orbit unpaired on this machine. Revoke the worker in Solar too.' }
      }
      await $c.ui.open({ id: PANE, title: '☀ Orbit' })
      return { text: 'Orbit: /orbit on · /orbit off · /orbit pair <code> [name] · /orbit park [key] [reason] · /orbit pause · /orbit resume · /orbit unpair' }
    })

    on('tool.call', { tool: 'mcp__orbit__progress' }, async (_$, t: any) => {
      const a = await pick(t)
      if (typeof a === 'string') return { result: a }
      await api('step', { runId: a.runId, steps: [{ action: 'progress', note: String(t.note).slice(0, 500) }] })
      await setRun(a.runId, x => withLog({ ...x, steps: x.steps + 1 }, 'note', String(t.note)))
      return { result: 'Recorded on the Solar ticket.' }
    }).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__ask' }, async (_$, t: any) => {
      const a = await pick(t)
      if (typeof a === 'string') return { result: a }
      const q = await api('question', { runId: a.runId, question: t.question, context: t.context, options: t.options })
      seenQuestions.add(q.id)
      await setRun(a.runId, x => withLog({ ...x, status: 'blocked', question: t.question }, 'note', `asked: ${t.question}`))
      return { result: 'Asked in Solar. Stop now and wait; the answer will arrive as a new message.' }
    }).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__review' }, async (_$, t: any) => ({ result: await review(t) })).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__complete' }, async (_$, t: any) =>
      ({ result: await finish(t, { prUrl: t.prUrl, summary: t.summary, outcome: t.outcome ?? 'completed' }) })).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__release' }, async (_$, t: any) => {
      const a = await pick(t)
      if (typeof a === 'string') return { result: a }
      await api('release', { runId: a.runId, reason: t.reason })
      await drop(a.runId)
      await persist()
      return { result: 'Handed back to the Solar queue.' }
    }).catch(unreachable)

    // Rooms (T18). Names, not ids, for the model; a refusal (loop guard, rate limit) comes back as the result.
    async function roomId(name: unknown) {
      const want = String(name ?? '').replace(/^#/, '').trim().toLowerCase()
      const rooms: any[] = await api('room.list', undefined, 'GET')
      const r = rooms.find(x => x.name.toLowerCase() === want)
      if (!r) throw new Error(`No room "${want}". Rooms: ${rooms.map(x => `#${x.name}`).join(', ') || 'none'}`)
      return r.id as string
    }
    const said = (e: unknown) => ({ result: (e as Error).message })
    on('tool.call', { tool: 'mcp__orbit__room_post' }, async (_$, t: any) => {
      try {
        const r = await api('room.post', { roomId: await roomId(t.room), body: String(t.body ?? ''), ...(t.replyTo ? { replyTo: String(t.replyTo) } : {}) })
        await update($, roomlog, l => [...l, { room: String(t.room).replace(/^#/, ''), who: 'you', text: String(t.body).replace(/\s+/g, ' ').slice(0, 200), mention: false }].slice(-ROOM_KEEP))
        return { result: `Posted in #${String(t.room).replace(/^#/, '')}${r.mentions?.length ? ` (mentioned ${r.mentions.length})` : ''}.` }
      } catch (e) { return said(e) }
    })
    on('tool.call', { tool: 'mcp__orbit__room_read' }, async (_$, t: any) => {
      try {
        const n = Math.max(1, Math.min(Number(t.limit) || 20, 100))
        const msgs: any[] = await api('room.read', undefined, 'GET', `&roomId=${await roomId(t.room)}&limit=${n}`)
        return { result: msgs.length ? msgs.map(m => `${m.createdAt.slice(11, 16)} ${m.authorType === 'system' ? '☀' : m.authorName}: ${m.body}`).join('\n') : 'No messages yet.' }
      } catch (e) { return said(e) }
    })
    on('tool.call', { tool: 'mcp__orbit__list_rooms' }, async () => {
      try {
        const rooms: any[] = await api('room.list', undefined, 'GET')
        return { result: rooms.map(r => `#${r.name}${r.projectName ? ` (${r.projectName})` : ' (organisation)'}${r.unread ? ` · ${r.unread} unread` : ''}`).join('\n') || 'No rooms.' }
      } catch (e) { return said(e) }
    })
    on('tool.call', { tool: 'mcp__orbit__who_is_here' }, async (_$, t: any) => {
      try {
        const ms: any[] = await api('room.members', undefined, 'GET', `&roomId=${await roomId(t.room)}`)
        return { result: ms.map(m => m.type === 'user' ? `${m.name} (person${m.role === 'admin' ? ', admin' : ''})`
          : `${m.name} (worker, ${m.online ? 'online' : 'offline'}${m.task ? `, on ${m.task.ticketKey} ${m.task.label}` : m.note ? `, ${m.note}` : ''})`).join('\n') }
      } catch (e) { return said(e) }
    })
    on('tool.call', { tool: 'mcp__orbit__set_task' }, async (_$, t: any) => {
      try { await api('task', { text: String(t.text ?? '') }); return { result: t.text ? 'Solar shows what you are doing.' : 'Cleared.' } } catch (e) { return said(e) }
    })

    // SOL-123: the "solar" subagent (./solar-agent.ts). Defined whether or not Orbit is on; offered only when paired.
    // Each spawn mints a 15-minute agent token into a file its Bash calls read, so no command carries the token.
    const solarAgents = new Set<string>()
    let solarFile = '', solarMinted = 0
    async function solarMint() {
      const worker = await token()
      if (!worker) return false
      const r = await $.http.fetch(`${base}/api/orbit?op=agent-token`, { method: 'POST', headers: { authorization: `Bearer ${worker}` } }).catch(() => null)
      const jwt = r?.status === 200 ? JSON.parse(r.text || '{}').token : null
      if (typeof jwt !== 'string' || !jwt) return false
      if (!solarFile) {
        const env = await $.process.hookEnv().catch(() => ({} as Record<string, string>))
        solarFile = `${env.CLAUDE_PLUGIN_DATA || '/tmp'}/solar-agent-${sid || 'session'}.jwt`
      }
      await $.fs.write(solarFile, jwt)
      solarMinted = await $.clock.now()
      return true
    }
    /** A step on the status line and band; with one run held, in its feed too. */
    async function solarShow(text: string | null) {
      $.ui.status(text ?? undefined)
      await update($, solarStep, () => text)
      const runs = text ? (await read($, view)).runs : []
      // ponytail: with several runs held the step isn't mirrored; which run's subagent delegated isn't tracked.
      if (runs.length !== 1) return
      const id = runs[0]!.runId
      boxOf(id).push({ action: 'tool', params: { tool: 'Solar', summary: text! } })
      await setRun(id, x => withLog({ ...x, steps: x.steps + 1 }, 'solar', text!))
    }
    await $.agent.register(AGENT).catch(() => undefined)
    on('agent.offer', async (_$, o, n) => isSolar(o.agent) && !(await token()) ? { isOffered: false } : n(o))
    on('agent.spawn', async (_$, s, n) => {
      if (!isSolar(s.subagentType)) return n(s)
      if (!(await solarMint())) return { deny: 'The Solar agent needs this machine paired with Solar: /orbit pair <code>.' }
      const r = await n(s)
      if (r.agentId) solarAgents.add(r.agentId)
      return r
    })
    on('agent.report', async (_$, rep, n) => {
      if (solarAgents.delete(rep.agentId) && !solarAgents.size) {
        await solarShow(null)
        await $.fs.remove(solarFile).catch(() => undefined)
      }
      return n(rep)
    })

    // Guardrails while a run is held: never merge, never push to a protected branch, and a
    // restricted worker never pushes or opens a PR before its review is approved.
    on('tool.call', { tool: 'Bash' }, async (_$, t: any, n) => {
      if (t.agentId && solarAgents.has(t.agentId)) {
        if ((await $.clock.now()) - solarMinted > REFRESH_MS) await solarMint()
        await solarShow(stepLine(t.description))
        t = { ...t, command: withSolarEnv(String(t.command ?? ''), { base, sdk: `${$.plugin.root}/sdk`, tokenFile: solarFile }) }
      } // and the guardrails below still apply to it
      const v = await read($, view)
      if (!v.runs.length) return n(t)
      const cmd = String(t.command ?? '')
      if (/\bgh\s+pr\s+merge\b|\bgh\s+api\b[^|;&\n]*\/merge\b/.test(cmd)) return { deny: 'Orbit: workers never merge. A person merges the PR.' }
      if (/\beas\s+(update|submit)(?![:\w-])|\b(npm|pnpm|yarn)\s+run\s+(update|deploy|release)[:\w-]*|\bvercel\b[^|;&\n]*--prod\b|\bvercel\s+deploy\b/.test(cmd)) {
        return { deny: 'Orbit: workers never publish or deploy (OTA updates, store submits, production deploys). Leave that to a person after the PR merges.' }
      }
      if (/\bgit\s+push\b[^|;&\n]*\b(main|master|staging)\b/.test(cmd)) return { deny: 'Orbit: never push to main, master or staging. Push the orbit/ branch.' }
      if (v.startMode === 'restricted' && /\bgit\s+push\b|\bgh\s+pr\s+create\b/.test(cmd)) {
        // The run the command names (worktree or branch); if it names none, every held run must be approved.
        const hit = named(v.runs, cmd)
        if ((hit ? [hit] : v.runs).some(a => a.review !== 'approved')) {
          return { deny: `Orbit: this worker is restricted. Commit, call mcp__orbit__review, and wait for approval in Solar before pushing.${v.runs.length > 1 && !hit ? ' Name the run\'s worktree or branch in the command so Orbit can tell which run it is.' : ''}` }
        }
      }
      return n(t)
    })

    return next(e)
  })

  // The live feed: what the agent says and which tools it calls, sent to Solar in batches. Read from
  // each model response (turn.step) rather than session.append, which other plugins may consume first.
  // One run worked inline: the main conversation is its feed, as before. Dispatched runs (SOL-145): a tool call
  // belongs to the run whose worktree or branch it names, and a subagent's other lines to the run it was seen on.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    const runs = r ? (await read($, view).catch(() => IDLE)).runs : []
    const inline = runs.length === 1 && !runs[0]!.dispatched
    if (!r || !runs.length || (inline && e.agentId !== undefined)) return r
    const uses = r.toolUses ?? []
    const owners = uses.map(u => {
      if (inline) return runs[0]
      const a = named(runs, JSON.stringify(u.input ?? {}))
      if (a && e.agentId !== undefined) agentRun.set(e.agentId, a.runId)
      return a
    })
    const mine = inline ? runs[0] : e.agentId !== undefined ? runs.find(a => a.runId === agentRun.get(e.agentId!)) : undefined
    const lines = new Map<string, OrbitLog[]>()
    const add = (a: OrbitRun, line: OrbitLog, step: Step) => { boxOf(a.runId).push(step); lines.set(a.runId, [...(lines.get(a.runId) ?? []), line]) }
    const said = mine && r.answer?.trim() ? (await $.session.redact(r.answer.slice(0, 4000)).catch(() => '')).trim() : ''
    if (mine && said) add(mine, { kind: 'say', text: said }, { action: 'say', note: said })
    for (const [i, u] of uses.entries()) {
      const a = owners[i] ?? mine
      if (!a) continue
      const line = await $.session.redact(summarize(u.name, u.input, a.worktree)).catch(() => u.name)
      add(a, { kind: 'tool', text: line }, { action: 'tool', params: { tool: u.name, summary: line } })
    }
    for (const id of lines.keys()) trim(boxOf(id))
    if (lines.size) await update($, view, v => ({ ...v, runs: v.runs.map(a => (lines.get(a.runId) ?? []).reduce((x, l) => withLog(l.kind === 'tool' ? { ...x, steps: x.steps + 1 } : x, l.kind, l.text), a)) })).catch(() => undefined)
    return r
  })

  // Token usage per run, sent with complete (D2: record only). Inline: every turn while it's held, as before.
  // Dispatched: the turns of the subagent working it.
  on('turn.complete', async ($, e, next) => {
    if (e.turnId === heldTurn) heldTurn = null
    const runs = (await read($, view)).runs
    const agent = (e as any).agentId as string | undefined
    const id = runs.length === 1 && !runs[0]!.dispatched ? runs[0]!.runId : agent !== undefined ? agentRun.get(agent) : undefined
    if (id && e.usage) {
      const u = usage.get(id) ?? {}
      for (const [k, n] of Object.entries(e.usage)) if (typeof n === 'number') u[k] = (u[k] ?? 0) + n
      usage.set(id, u)
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const solar = await read($, solarStep)
    if (solar && !e.props.hasSurvey) {
      const { Box, Text } = $.ui.resolve(e)
      return <Box><Text color="yellow">{solar}</Text></Box>
    }
    const v = await read($, view)
    if (e.props.hasSurvey || !v.isPaired || !(v.isOn || v.runs.length)) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    if (v.runs.length > 1) {
      const mark = (a: OrbitRun) => a.review === 'waiting' ? ' ◆' : a.question ? ' ?' : ''
      return (
        <Box>
          <Text color="yellow">☀ </Text>
          <Text>{`${v.runs.length} runs · ${v.runs.map(a => `${a.key}${mark(a)}`).join(' ')}`}</Text>
          <Text dimColor> · {v.queued} queued</Text>
        </Box>
      )
    }
    const a = v.runs[0]
    if (!a) {
      return (
        <Box>
          <Text color="yellow">☀ Orbit </Text>
          <Text dimColor>{v.isPaused ? 'paused' : v.isOnline ? 'in orbit, waiting for work' : 'offline'} · {v.queued} queued</Text>
        </Box>
      )
    }
    const elapsed = mmss((await $.clock.now()) - a.startedAt)
    const state = a.review === 'waiting' ? '◆ review waiting in Solar' : a.question ? '? waiting on Solar' : `◐ ${elapsed}`
    const last = a.log[a.log.length - 1]
    return (
      <Box>
        <Text color="yellow">☀ </Text>
        <Text>{a.key} {a.title.slice(0, 40)}</Text>
        <Text color={a.review === 'waiting' ? 'magenta' : a.question ? 'red' : 'blue'}> · {state}</Text>
        <Text dimColor> · {a.steps} steps{last ? ` · ${last.text.slice(0, 50)}` : ''}</Text>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const v = await read($, view)
    const n = await read($, tick)
    const heardLines = (await read($, roomlog)).slice(-5)
    const runs = v.runs
    const cols = e.props.bodyColumns ?? 60
    const planet = (a: OrbitRun) => a.review === 'waiting' ? 'magenta' : a.question ? 'red' : 'blue'
    const rows = cols >= 44 ? orrery(Math.min(cols, 64), n, runs.map(a => ({ key: a.key, color: planet(a), blink: !!a.question })), Math.min(v.queued, 8)) : []
    const logKeep = runs.length > 1 ? 2 : LOG_KEEP // several runs: the last couple of lines each
    const mark = { tool: '›', say: '“', solar: '☀', note: '·' } as const
    const art = rows.length ? (
      <Box flexDirection="column" width={Math.min(cols, 64)}>
        {rows.map(segs => (
          <Box flexDirection="row">{segs.map(s => <Text color={s.c} dimColor={s.dim}>{s.t}</Text>)}</Box>
        ))}
      </Box>
    ) : null
    const details = (
      <Box flexDirection="column" paddingTop={1}>
        {!v.isPaired && <Text>Not paired. In Solar: Orbit → Connect Claude Code, then /orbit pair &lt;code&gt;</Text>}
        {v.isPaired && !v.isOn && !runs.length && <Text>Off in this session. /orbit on makes it a Solar worker.</Text>}
        {v.isPaired && <Text bold color="yellow">☀ {v.worker ?? 'Orbit worker'}</Text>}
        {v.isPaired && <Text dimColor>{v.isOnline ? '● online' : '○ offline'}{v.isPaused ? ' · paused' : ''} · {v.startMode} · {v.queued} queued · {v.done} done</Text>}
        {v.isPaired && !runs.length && <Text dimColor>{v.isPaused ? 'Paused. /orbit resume to take work.' : 'Waiting for a ticket from Solar.'}</Text>}
        {runs.map(a => (
          <Box flexDirection="column">
            <Text> </Text>
            <Text bold>{a.key} {a.title.slice(0, 60)}</Text>
            <Text color={planet(a)}>{a.review === 'waiting' ? '◆ review waiting in Solar' : a.question ? `? ${a.question}` : `◐ working · ${a.steps} steps`}{a.review === 'approved' ? ' · review approved' : ''}</Text>
            {a.log.slice(-logKeep).map(l => <Text color={l.kind === 'solar' ? 'yellow' : undefined} dimColor={l.kind === 'tool' || l.kind === 'note'}>{mark[l.kind]} {l.text.slice(0, 90)}</Text>)}
          </Box>
        ))}
        {v.error && <Text color="red">{v.error}</Text>}
        {heardLines.length > 0 && <Text> </Text>}
        {heardLines.length > 0 && <Text bold>Rooms</Text>}
        {heardLines.map(l => <Text color={l.mention ? 'yellow' : undefined} dimColor={!l.mention}>#{l.room} {l.who}: {l.text.slice(0, 80)}</Text>)}
        <Text> </Text>
        <Text dimColor>{runs.length > 1 ? '/orbit park <key>' : '/orbit park'} · /orbit pause · /orbit resume</Text>
      </Box>
    )
    // Wide: the art and the details side by side. Narrow: details first, so they're never scrolled away.
    return cols >= 100
      ? <Box flexDirection="row">{art}{details}</Box>
      : <Box flexDirection="column">{details}{art}</Box>
  })
}

type Seg = { t: string; c?: string; dim?: boolean }

/**
 * The orrery: a sun whose rays turn each tick, the held tickets spaced around the inner ring, queued tickets as
 * dots on the outer ring. Drawn into a cell grid, then run-length grouped by colour into Text segments.
 */
export function orrery(w: number, n: number, planets: { key: string; color: string; blink: boolean }[], queued: number): Seg[][] {
  const h = 15, cx = Math.floor(w / 2), cy = 7, AX = 2.1, INNER = 4.6, OUTER = 6.4
  const g: [string, string | undefined, boolean][][] = Array.from({ length: h }, () => Array.from({ length: w }, () => [' ', undefined, false] as [string, string | undefined, boolean]))
  const put = (x: number, y: number, s: string, c?: string, dim = false) => {
    x = Math.round(x); y = Math.round(y)
    for (const ch of s) { const row = g[y]; if (row && x >= 0 && x < w) row[x] = [ch, c, dim]; x++ }
  }
  const ring = (r: number, ch: string) => {
    for (let t = 0; t < Math.PI * 2; t += 0.05) {
      const x = Math.round(cx + Math.cos(t) * r * AX), y = Math.round(cy + Math.sin(t) * r)
      if (g[y]?.[x]?.[0] === ' ') put(x, y, ch, undefined, true)
    }
  }
  ring(OUTER, '·'); ring(INNER, '·')
  const face = planets.some(p => p.blink) ? '?  ?' : planets.length ? '^  ^' : '-  -'
  ;[" .-'''-. ", '/       \\', `| ${face}  |`, "\\  '-'  /", " '-...-' "].forEach((l, i) => put(cx - 4, cy - 2 + i, l, 'yellow'))
  const [up, side, fwd, back] = n % 2 ? ['/', '\\', '-', '|'] : ['|', '-', '/', '\\']
  put(cx, cy - 3, up, 'yellow'); put(cx, cy + 3, up, 'yellow'); put(cx - 6, cy, side, 'yellow'); put(cx + 6, cy, side, 'yellow')
  put(cx - 5, cy - 3, back, 'yellow'); put(cx + 5, cy - 3, fwd, 'yellow'); put(cx - 5, cy + 3, fwd, 'yellow'); put(cx + 5, cy + 3, back, 'yellow')
  planets.forEach((p, i) => {
    const t = n * 0.12 + (i * Math.PI * 2) / planets.length
    const x = Math.round(cx + Math.cos(t) * INNER * AX), y = Math.round(cy + Math.sin(t) * INNER)
    put(x, y, p.blink && n % 2 ? ' ' : '●', p.color)
    put(x > cx ? x + 2 : x - p.key.length - 1, y, p.key, p.color)
  })
  for (let i = 0; i < queued; i++) {
    const t = 3.4 + i * 0.45 + n * 0.02
    put(cx + Math.cos(t) * OUTER * AX, cy + Math.sin(t) * OUTER, 'o', 'cyan')
  }
  return g.map(row => {
    const segs: Seg[] = []
    for (const [ch, c, dim] of row) {
      const last = segs[segs.length - 1]
      if (last && last.c === c && !!last.dim === dim) last.t += ch
      else segs.push({ t: ch, c, dim })
    }
    return segs
  })
}
