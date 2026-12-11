import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { OrbitLog, OrbitRoomLine, OrbitRun, OrbitView } from '../types'

// Orbit: this session is a Solar worker. Pull-only (a mod can't listen). It heartbeats every 30s while
// idle and every 3s while it holds a run, so messages from Solar reach the agent within seconds.
// One ticket per session: messages go into the main conversation's turn. Spec: Solar KB "Orbit".

const IDLE: OrbitView = {
  isOn: false, isPaired: false, isOnline: false, isPaused: false, worker: null, queued: 0,
  startMode: 'restricted', active: null, done: 0, error: null,
}
const view = atom({ plugin: 'orbit', key: 'view' } as const, IDLE, { shape: 'view-2' })
const tick = atom({ plugin: 'orbit', key: 'tick' } as const, 0)
const roomlog = atom({ plugin: 'orbit', key: 'rooms' } as const, [] as OrbitRoomLine[])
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
}
type Question = { id: string; runId: string; question: string; status: string; reply: string | null }
type Message = { id: string; runId: string; kind: 'steer' | 'stop' | 'review_decision'; text: string | null; params: { by?: string; approve?: boolean } }
type Step = { action: string; note?: string; params?: Record<string, unknown> }
/** A message in one of the worker's Solar rooms, from the heartbeat (T18). */
type RoomMsg = { id: string; roomId: string; roomName: string; kind: 'message' | 'system'; authorType: 'user' | 'runner' | 'system'; authorName: string | null; body: string; mentioned: boolean; createdAt: string; replyTo?: string | null }
/** What $.store keeps per folder while a run is held, so a reload or a new session can pick it up (SOL-100). */
type Held = { run: OrbitRun; brief: Brief; startMode: string; sessionId: string; outbox: Step[] }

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
  let seenQuestion: string | null = null
  let usage: Record<string, number> = {}
  let heldTurn: string | null = null // the main loop's running turn, for Stop
  let outbox: Step[] = [] // feed steps waiting to be sent
  let acks: string[] = [] // Solar messages handled, acked on the next heartbeat
  let pending: string | null = null // a run claimed or being resumed, not yet active
  let heldBrief: Brief | null = null
  let heldMode = 'restricted'
  let roomAcks: string[] = [] // room messages handled, acked on the next heartbeat
  const roomSeen = new Set<string>() // so a redelivered message reaches the model once
  let roomContext: string[] = [] // room lines nobody mentioned this worker in, for the next prompt
  const trim = () => {
    while (outbox.length > OUTBOX_MAX) { const i = outbox.findIndex(s => s.action === 'tool'); outbox.splice(i < 0 ? 0 : i, 1) }
  }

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
    const set = (fn: (v: OrbitView) => OrbitView) => update($, view, fn)
    const setRun = (fn: (a: OrbitRun) => OrbitRun) => set(v => ({ ...v, active: v.active && fn(v.active) }))
    const token = async () => ((await $.store.get('token')) as string | undefined) ?? null
    const runKey = `run:${await $.session.cwd()}`
    const sid = await $.session.id().catch(() => '')
    let saved = ''
    /** Mirror the held run into $.store (or clear it), only when something changed. */
    async function persist() {
      const v = await read($, view)
      if (v.active && !heldBrief) return // a run whose brief this load never had: leave its record alone
      const rec: Held | null = v.active && heldBrief ? { run: v.active, brief: heldBrief, startMode: heldMode, sessionId: sid, outbox } : null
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

    function promptFor(b: Brief, wt: { path: string; branch: string; origin: string } | null, startMode: string) {
      const repoNote = wt && b.repos.length && !b.repos.some(r => wt.origin.includes(r))
        ? `\nWARNING: this session's repo (${wt.origin}) is not one of the project's repos (${b.repos.join(', ')}). Hand it back with mcp__orbit__release unless you're sure.` : ''
      const finish = startMode === 'restricted'
        ? [
            '- When the work is done and committed, call mcp__orbit__review with a short summary, then STOP. A person reviews the diff in Solar.',
            '  Pushing is blocked until they approve. You will get a message either to push, or with changes to make (then call mcp__orbit__review again).',
            '- Once approved: push the branch, open a PR with `gh pr create`, then call mcp__orbit__complete with the PR URL and a short summary.',
          ]
        : ['- When done: commit, push the branch, open a PR with `gh pr create`, then call mcp__orbit__complete with the PR URL and a short summary.']
      return [
        `☀ Orbit picked up ${b.ticket.key} from Solar (${b.project.name}). Work this ticket now.`,
        '',
        `# ${b.ticket.key}: ${b.ticket.title}`,
        `Type ${b.ticket.type}, priority ${b.ticket.priority}.`,
        b.ticket.description ?? '(no description)',
        b.epic ? `\n## Epic: ${b.epic.title}\n${b.epic.description ?? ''}` : '',
        b.kb.length ? `\n## Linked KB articles (read them with the Solar MCP if you have it)\n${b.kb.map(k => `- ${k.title} (${k.id})`).join('\n')}` : '',
        b.directive && b.directive !== b.ticket.title ? `\n## Directive\n${b.directive}` : '',
        '',
        '## How to work it',
        wt ? `- Work ONLY in the worktree ${wt.path} (branch ${wt.branch}). Don't touch other checkouts.` : '- This session is not in a git repo: say so and hand it back with mcp__orbit__release.',
        '- Report milestones with mcp__orbit__progress (one short line each). Solar also sees your messages and tool calls live.',
        '- People may message you from Solar mid-task ("☀ Message from … in Solar"). Follow those messages; they come from the ticket\'s team.',
        '- If you need a decision from a person, call mcp__orbit__ask and then STOP. The answer comes back as a new message.',
        '- Other workers and people share Solar rooms with you. Post there (mcp__orbit__room_post) for hand-offs, contract changes and blockers in someone else\'s area; not for status chatter.',
        ...finish,
        '- Never merge PRs, never push to main, master or staging, and never publish or deploy (no OTA updates, store submits or production deploys). Stop at the PR.',
        '- If you can\'t do it, call mcp__orbit__complete with outcome "failed" and say why, or mcp__orbit__release to hand it back.',
        repoNote,
      ].filter(s => s !== '').join('\n')
    }

    async function start(b: Brief, startMode: string) {
      if (startMode === 'restricted') {
        const pick = await $.ui.ask(`Orbit: start ${b.ticket.key} "${b.ticket.title}"?`, ['Start', 'Hand back']).catch(() => 'Hand back')
        if (pick !== 'Start') {
          await api('release', { runId: b.id, reason: 'declined in Claude Code' })
          return
        }
      }
      let wt: Awaited<ReturnType<typeof worktree>> = null
      try { wt = await worktree(b.ticket.key) } catch (err) { $.ui.toast(`Orbit: worktree failed: ${(err as Error).message}`) }
      const active: OrbitRun = {
        runId: b.id, key: b.ticket.key, title: b.ticket.title, startedAt: await $.clock.now(),
        worktree: wt?.path ?? null, base: wt?.base ?? null, steps: 0, status: 'running', prUrl: null, question: null,
        review: 'none', log: [{ kind: 'note', text: wt ? `worktree ${wt.branch}` : 'no worktree' }],
      }
      usage = {}
      outbox = []
      heldBrief = b
      heldMode = startMode
      await set(v => ({ ...v, active }))
      await persist()
      await api('step', { runId: b.id, steps: [{ action: 'start', note: wt ? `worktree ${wt.branch}` : 'no worktree' }] }).catch(() => undefined)
      await $.prompt.submit({ text: promptFor(b, wt, startMode) })
    }

    /**
     * A run this folder held when the session closed, crashed or reloaded (SOL-100). The same session
     * (a reload) takes it back silently; a new session asks first, then gets the brief and where it was.
     */
    async function resume() {
      const rec = (await $.store.get(runKey)) as Held | undefined
      if (!rec?.run || !(await token())) return
      const same = !!sid && rec.sessionId === sid
      if (!same) {
        const pick = await $.ui.ask(`Orbit: ${rec.run.key} "${rec.run.title}" was in progress in this folder. Resume it in this session?`, ['Resume', 'Not here']).catch(() => 'Not here')
        if (pick !== 'Resume') return
      }
      pending = rec.run.runId
      try {
        const hb = await api('heartbeat', { activeRunIds: [rec.run.runId] })
        if (hb.cancelRunIds?.includes(rec.run.runId)) {
          await $.store.delete(runKey)
          $.ui.toast(`Orbit: ${rec.run.key} was cancelled or handed elsewhere while this session was away`)
          return
        }
        heldBrief = rec.brief
        heldMode = rec.startMode
        outbox = [...(rec.outbox ?? []), ...outbox]
        await set(v => ({ ...v, isOn: true, isPaired: true, isOnline: true, error: null, active: withLog(rec.run, 'note', 'resumed') }))
        await enable()
        await persist()
        if (!same) {
          const path = rec.run.worktree
          const wt = path ? { path, branch: `orbit/${rec.run.key.toLowerCase()}`, origin: await git(['remote', 'get-url', 'origin'], path).catch(() => '') } : null
          const where = rec.run.log.map(l => `- ${l.text}`).join('\n')
          await $.prompt.submit({ text: `☀ Orbit: resuming ${rec.run.key} after the session restarted. The last things that happened:\n${where}\nCheck the worktree's git status and log, then carry on.\n\n${promptFor(rec.brief, wt, rec.startMode)}` })
        }
      } finally {
        pending = null
      }
    }

    /** Solar's messages for the active run: steer, stop, review decisions. Each is acked once handled. */
    async function handle(active: OrbitRun, messages: Message[]) {
      for (const m of messages) {
        if (m.runId !== active.runId) continue
        const by = m.params?.by ?? 'Someone'
        if (m.kind === 'steer') {
          await $.prompt.submit({ text: `☀ Message from ${by} in Solar about ${active.key}: ${m.text ?? ''}`, wait: false } as any)
          await setRun(a => withLog(a, 'solar', `${by}: ${m.text ?? ''}`))
        } else if (m.kind === 'stop') {
          if (heldTurn) await $.turn.abort({ turnId: heldTurn }).catch(() => undefined)
          await setRun(a => withLog(a, 'solar', `${by} stopped the turn`))
          $.ui.toast(`Orbit: ${by} stopped the turn on ${active.key} from Solar`)
        } else if (m.kind === 'review_decision') {
          const ok = m.params?.approve === true
          await setRun(a => withLog({ ...a, status: 'running', review: ok ? 'approved' : 'none' }, 'solar', ok ? `${by} approved the review` : `${by}: ${m.text ?? ''}`))
          await $.prompt.submit({
            text: ok
              ? `☀ ${by} approved your work on ${active.key} in Solar. Push the branch, open the PR with \`gh pr create\`, then call mcp__orbit__complete.`
              : `☀ ${by} requested changes on ${active.key} in Solar: "${m.text ?? ''}". Make them, commit, then call mcp__orbit__review again.`,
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
            `Do what it asks if it's for you. Reply in the room with mcp__orbit__room_post (room "${m.roomName}"${m.replyTo ? `, replyTo "${m.replyTo}" to answer in its thread` : ''}) only if a reply is useful.`,
          ].filter(Boolean).join('\n\n'),
          wait: false,
        } as any)
      }
    }

    async function beat() {
      const now = await read($, view)
      if (busy || !(now.isOn || now.active) || !(await token().catch(() => null))) return
      busy = true
      try {
        const v = await read($, view)
        const active = v.active
        if (active && outbox.length) {
          const steps = outbox.splice(0, 200)
          await api('step', { runId: active.runId, steps }).catch(() => { outbox.unshift(...steps) })
        }
        const sent = acks.splice(0)
        const sentRooms = roomAcks.splice(0)
        const hb = await api('heartbeat', {
          meta: { surface: await $.session.surface(), cwd: await $.session.cwd() },
          activeRunIds: active ? [active.runId] : pending ? [pending] : [],
          ackIds: sent,
          roomAckIds: sentRooms,
        }).catch((err) => { acks.unshift(...sent); roomAcks.unshift(...sentRooms); throw err })
        await set(x => ({ ...x, isPaired: true, isOnline: true, worker: hb.name ?? x.worker, queued: hb.queued, startMode: hb.startMode, error: null }))

        if (active && hb.cancelRunIds.includes(active.runId)) {
          await set(x => ({ ...x, active: null }))
          $.ui.toast(`Orbit: ${active.key} was cancelled in Solar`)
          await $.prompt.submit({ text: `☀ Orbit: Solar cancelled the run on ${active.key}. Stop working on it now; leave the worktree as it is.`, wait: false } as any)
          return
        }
        if (active) await handle(active, hb.messages ?? [])
        if (hb.rooms?.length) await heard(hb.rooms)
        const q: Question | undefined = active && hb.questions.find((x: Question) => x.runId === active.runId)
        if (active && q) {
          if (q.status !== 'answered' && seenQuestion !== q.id) {
            seenQuestion = q.id
            await setRun(a => withLog({ ...a, status: 'blocked', question: q.question }, 'note', `asked: ${q.question}`))
            // A question the model didn't ask (the ticket moved under it, D5): tell it to stop.
            if (active.status !== 'blocked') await $.prompt.submit({ text: `☀ Orbit: Solar is asking about ${active.key}: "${q.question}". Stop and wait for the answer.`, wait: false } as any)
          } else if (q.status === 'answered' && active.question) {
            await api('question', undefined, 'GET', `&id=${q.id}`) // flips the run back to running
            await setRun(a => withLog({ ...a, status: 'running', question: null }, 'solar', `answer: ${q.reply ?? ''}`))
            await $.prompt.submit({ text: `☀ Orbit: answer from Solar on ${active.key}: "${q.reply ?? ''}" (to: "${q.question}"). Carry on accordingly.` })
          }
          return
        }
        if (!active && !pending && !v.isPaused && hb.queued > 0) {
          const { run } = await api('claim')
          // Not awaited: a restricted "Start?" can wait on a person while the beat keeps the lease alive.
          if (run) { pending = run.id; void start(run, hb.startMode).catch(() => undefined).finally(() => { pending = null }) }
        }
      } catch (err) {
        await set(x => ({ ...x, isOnline: false, error: (err as Error).message.slice(0, 200) })).catch(() => undefined)
      } finally {
        await persist().catch(() => undefined)
        busy = false
      }
    }

    async function finish(body: object) {
      const v = await read($, view)
      if (!v.active) return 'There is no Orbit run in progress.'
      if (outbox.length) await api('step', { runId: v.active.runId, steps: outbox.splice(0, 200) }).catch(() => undefined)
      const r = await api('complete', { runId: v.active.runId, ...body, usage })
      await set(x => ({ ...x, active: null, done: x.done + 1 }))
      await persist()
      return `Solar recorded the run as ${r.status}.`
    }

    async function review(summary: string) {
      const v = await read($, view)
      const a = v.active
      if (!a) return 'No Orbit run in progress.'
      if (!a.worktree) return 'This run has no worktree, so there is nothing to review.'
      const against = a.base ?? 'HEAD'
      const diffStat = await git(['diff', '--stat', against], a.worktree)
      const diff = await $.session.redact((await git(['diff', against], a.worktree)).slice(0, 99_000))
      await api('review', { runId: a.runId, summary, diffStat, diff })
      await setRun(x => withLog({ ...x, status: 'blocked', review: 'waiting' }, 'note', 'sent for review'))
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
    const TOOLS = [
      { name: 'progress', description: 'Orbit: record a milestone on the Solar ticket you are working on. One short line.', inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] } },
      { name: 'ask', description: 'Orbit: ask a person a blocking question on the Solar ticket. Offer likely answers as options (up to 6, shown as buttons); they can still reply in their own words. After calling it, stop and wait; the answer arrives as a new message.', inputSchema: { type: 'object', properties: { question: { type: 'string' }, context: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, required: ['question'] } },
      { name: 'review', description: 'Orbit: send your committed work to a person in Solar for review before pushing. Pass a short summary. Then stop and wait for the decision.', inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } },
      { name: 'complete', description: 'Orbit: finish the Solar run. Pass the PR URL and a short summary; outcome "failed" if you could not do it.', inputSchema: { type: 'object', properties: { prUrl: { type: 'string' }, summary: { type: 'string' }, outcome: { type: 'string', enum: ['completed', 'failed'] } }, required: ['summary'] } },
      { name: 'release', description: 'Orbit: hand the Solar ticket back to its queue without finishing it.', inputSchema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] } },
      ...ROOM_TOOLS,
    ]
    // A hot reload keeps $.state: a session that was on (or mid-run) stays on.
    const first = await read($, view)
    // ...but not the module's variables: take the brief and unsent steps back from the store, or the
    // next persist() would see no brief and delete the record a later crash needs to resume.
    if (first.active) {
      const rec = (await $.store.get(runKey).catch(() => undefined)) as Held | undefined
      if (rec?.run?.runId === first.active.runId) {
        heldBrief = rec.brief
        heldMode = rec.startMode
        outbox = [...(rec.outbox ?? []), ...outbox]
      }
    }
    if (first.isOn || first.active) await enable()
    if (!first.active) void resume().catch(() => undefined)
    $.clock.every(FAST_MS, () => {
      beats++
      // Fast while a run is active, every 30s otherwise. A session ending mid-read rejects: ignore it.
      void read($, view).then(v => { if (v.active || beats % IDLE_EVERY === 0) void beat() }, () => undefined)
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
        if (v.active) return { text: `Orbit: this session is working ${v.active.key}. /orbit park hands it back first.` }
        await set(x => ({ ...x, isOn: false, isOnline: false }))
        return { text: 'Orbit off: this session is an ordinary session again. Solar shows the worker offline until a session switches it on.' }
      }
      if (verb === 'park') {
        const v = await read($, view)
        if (!v.active) return { text: 'Orbit: nothing to park.' }
        if (heldTurn) await $c.turn.abort({ turnId: heldTurn }).catch(() => undefined)
        await api('release', { runId: v.active.runId, reason: rest.join(' ') || 'parked in Claude Code' })
        await set(x => ({ ...x, active: null, isPaused: true }))
        await persist()
        return { text: `Orbit: ${v.active.key} handed back to Solar, and Orbit is paused (/orbit resume to take work again).` }
      }
      if (verb === 'pause' || verb === 'resume') {
        await set(v => ({ ...v, isPaused: verb === 'pause' }))
        return { text: verb === 'pause' ? 'Orbit paused: it finishes the current run but claims nothing new.' : 'Orbit resumed.' }
      }
      if (verb === 'unpair') {
        await $c.store.delete('token')
        await set(() => IDLE)
        await persist()
        return { text: 'Orbit unpaired on this machine. Revoke the worker in Solar too.' }
      }
      await $c.ui.open({ id: PANE, title: '☀ Orbit' })
      return { text: 'Orbit: /orbit on · /orbit off · /orbit pair <code> [name] · /orbit park [reason] · /orbit pause · /orbit resume · /orbit unpair' }
    })

    on('tool.call', { tool: 'mcp__orbit__progress' }, async (_$, t: any) => {
      const v = await read($, view)
      if (!v.active) return { result: 'No Orbit run in progress.' }
      await api('step', { runId: v.active.runId, steps: [{ action: 'progress', note: String(t.note).slice(0, 500) }] })
      await setRun(a => withLog({ ...a, steps: a.steps + 1 }, 'note', String(t.note)))
      return { result: 'Recorded on the Solar ticket.' }
    }).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__ask' }, async (_$, t: any) => {
      const v = await read($, view)
      if (!v.active) return { result: 'No Orbit run in progress.' }
      const q = await api('question', { runId: v.active.runId, question: t.question, context: t.context, options: t.options })
      seenQuestion = q.id
      await setRun(a => withLog({ ...a, status: 'blocked', question: t.question }, 'note', `asked: ${t.question}`))
      return { result: 'Asked in Solar. Stop now and wait; the answer will arrive as a new message.' }
    }).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__review' }, async (_$, t: any) => ({ result: await review(String(t.summary ?? '')) })).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__complete' }, async (_$, t: any) =>
      ({ result: await finish({ prUrl: t.prUrl, summary: t.summary, outcome: t.outcome ?? 'completed' }) })).catch(unreachable)
    on('tool.call', { tool: 'mcp__orbit__release' }, async (_$, t: any) => {
      const v = await read($, view)
      if (!v.active) return { result: 'No Orbit run in progress.' }
      await api('release', { runId: v.active.runId, reason: t.reason })
      await set(x => ({ ...x, active: null }))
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

    // Guardrails while a run is active: never merge, never push to a protected branch, and a
    // restricted worker never pushes or opens a PR before its review is approved.
    on('tool.call', { tool: 'Bash' }, async (_$, t: any, n) => {
      const v = await read($, view)
      const a = v.active
      if (!a) return n(t)
      const cmd = String(t.command ?? '')
      if (/\bgh\s+pr\s+merge\b|\bgh\s+api\b[^|;&\n]*\/merge\b/.test(cmd)) return { deny: 'Orbit: workers never merge. A person merges the PR.' }
      if (/\beas\s+(update|submit)(?![:\w-])|\b(npm|pnpm|yarn)\s+run\s+(update|deploy|release)[:\w-]*|\bvercel\b[^|;&\n]*--prod\b|\bvercel\s+deploy\b/.test(cmd)) {
        return { deny: 'Orbit: workers never publish or deploy (OTA updates, store submits, production deploys). Leave that to a person after the PR merges.' }
      }
      if (/\bgit\s+push\b[^|;&\n]*\b(main|master|staging)\b/.test(cmd)) return { deny: 'Orbit: never push to main, master or staging. Push the orbit/ branch.' }
      if (v.startMode === 'restricted' && a.review !== 'approved' && /\bgit\s+push\b|\bgh\s+pr\s+create\b/.test(cmd)) {
        return { deny: 'Orbit: this worker is restricted. Commit, call mcp__orbit__review, and wait for approval in Solar before pushing.' }
      }
      return n(t)
    })

    return next(e)
  })

  // The live feed: what the agent says and which tools it calls, sent to Solar in batches. Read from
  // each model response (turn.step) rather than session.append, which other plugins may consume first.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    const a = e.agentId === undefined && r ? (await read($, view).catch(() => IDLE)).active : null
    if (!a) return r
    const said = r.answer?.trim() ? (await $.session.redact(r.answer.slice(0, 4000)).catch(() => '')).trim() : ''
    const lines: OrbitLog[] = said ? [{ kind: 'say', text: said }] : []
    if (said) outbox.push({ action: 'say', note: said })
    for (const u of r.toolUses ?? []) {
      const line = await $.session.redact(summarize(u.name, u.input, a.worktree)).catch(() => u.name)
      outbox.push({ action: 'tool', params: { tool: u.name, summary: line } })
      lines.push({ kind: 'tool', text: line })
    }
    trim()
    if (lines.length) await update($, view, v => ({ ...v, active: v.active && lines.reduce((a, l) => withLog(l.kind === 'tool' ? { ...a, steps: a.steps + 1 } : a, l.kind, l.text), v.active) })).catch(() => undefined)
    return r
  })

  // Token usage while a run is active, sent with complete (D2: record only).
  on('turn.complete', async ($, e, next) => {
    if (e.turnId === heldTurn) heldTurn = null
    if ((await read($, view)).active && e.usage) {
      for (const [k, n] of Object.entries(e.usage)) if (typeof n === 'number') usage[k] = (usage[k] ?? 0) + n
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, view)
    if (e.props.hasSurvey || !v.isPaired || !(v.isOn || v.active)) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const a = v.active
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
    const a = v.active
    const cols = e.props.bodyColumns ?? 60
    const planet = a ? (a.review === 'waiting' ? 'magenta' : a.question ? 'red' : 'blue') : 'gray'
    const rows = cols >= 44 ? orrery(Math.min(cols, 64), n, a ? { key: a.key, color: planet, blink: !!a.question } : null, Math.min(v.queued, 8)) : []
    const tag = { tool: '›', say: '“', solar: '☀', note: '·' } as const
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
        {v.isPaired && !v.isOn && !a && <Text>Off in this session. /orbit on makes it a Solar worker.</Text>}
        {v.isPaired && <Text bold color="yellow">☀ {v.worker ?? 'Orbit worker'}</Text>}
        {v.isPaired && <Text dimColor>{v.isOnline ? '● online' : '○ offline'}{v.isPaused ? ' · paused' : ''} · {v.startMode} · {v.queued} queued · {v.done} done</Text>}
        {v.isPaired && !a && <Text dimColor>{v.isPaused ? 'Paused. /orbit resume to take work.' : 'Waiting for a ticket from Solar.'}</Text>}
        {a && <Text> </Text>}
        {a && <Text bold>{a.key} {a.title.slice(0, 60)}</Text>}
        {a && <Text color={planet}>{a.review === 'waiting' ? '◆ review waiting in Solar' : a.question ? `? ${a.question}` : `◐ working · ${a.steps} steps`}{a.review === 'approved' ? ' · review approved' : ''}</Text>}
        {a?.log.map(l => <Text color={l.kind === 'solar' ? 'yellow' : undefined} dimColor={l.kind === 'tool' || l.kind === 'note'}>{tag[l.kind]} {l.text.slice(0, 90)}</Text>)}
        {v.error && <Text color="red">{v.error}</Text>}
        {heardLines.length > 0 && <Text> </Text>}
        {heardLines.length > 0 && <Text bold>Rooms</Text>}
        {heardLines.map(l => <Text color={l.mention ? 'yellow' : undefined} dimColor={!l.mention}>#{l.room} {l.who}: {l.text.slice(0, 80)}</Text>)}
        <Text> </Text>
        <Text dimColor>/orbit park · /orbit pause · /orbit resume</Text>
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
 * The orrery: a sun whose rays turn each tick, the active ticket on the inner ring, queued tickets as
 * dots on the outer ring. Drawn into a cell grid, then run-length grouped by colour into Text segments.
 */
export function orrery(w: number, n: number, active: { key: string; color: string; blink: boolean } | null, queued: number): Seg[][] {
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
  const face = active ? (active.blink ? '?  ?' : '^  ^') : '-  -'
  ;[" .-'''-. ", '/       \\', `| ${face}  |`, "\\  '-'  /", " '-...-' "].forEach((l, i) => put(cx - 4, cy - 2 + i, l, 'yellow'))
  const [up, side, fwd, back] = n % 2 ? ['/', '\\', '-', '|'] : ['|', '-', '/', '\\']
  put(cx, cy - 3, up, 'yellow'); put(cx, cy + 3, up, 'yellow'); put(cx - 6, cy, side, 'yellow'); put(cx + 6, cy, side, 'yellow')
  put(cx - 5, cy - 3, back, 'yellow'); put(cx + 5, cy - 3, fwd, 'yellow'); put(cx - 5, cy + 3, fwd, 'yellow'); put(cx + 5, cy + 3, back, 'yellow')
  if (active) {
    const t = n * 0.12
    const x = Math.round(cx + Math.cos(t) * INNER * AX), y = Math.round(cy + Math.sin(t) * INNER)
    put(x, y, active.blink && n % 2 ? ' ' : '●', active.color)
    put(x > cx ? x + 2 : x - active.key.length - 1, y, active.key, active.color)
  }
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
