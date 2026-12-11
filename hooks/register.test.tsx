import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// The engine and Solar both stand beneath the mod here: `solar` answers /api/orbit by op.
const BAND = { plugin: 'orbit', component: 'AbovePrompt', props: { hasSurvey: false } as any } as const
const PANE = {
  plugin: 'orbit', component: 'Pane', requestId: 'orbit',
  props: { title: '☀ Orbit', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const BRIEF = {
  id: 'run-1', directive: 'Fix login', status: 'running', branch: null,
  ticket: { id: 't1', key: 'SOL-12', title: 'Fix login', description: 'It 500s', status: 'in_progress', priority: 'high', type: 'bug' },
  project: { id: 'p1', name: 'Solar', key: 'SOL' }, epic: null, repos: ['acme/solar'], kb: [],
}

type Proc = (argv: string[]) => { exitCode: number; stdout: string }
function engine(on: On, solar: Record<string, (body: any) => object>, seen: { op: string; body: any }[], prompts: string[], proc?: Proc, opened: string[] = []) {
  on('command.register', () => ({ value: { command: 'orbit' } }))
  on('tool.register', (_$, e: any) => ({ value: { tool: `mcp__orbit__${e.name}` } }))
  on('ui.open', (_$, e: any) => { opened.push(e.id); return { value: { isPlaced: true } } })
  on('session.surface', () => ({ value: 'terminal' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('process.run', (_$, e: any) => {
    const r = proc?.(e.argv ?? e.command ?? e.args ?? []) ?? { exitCode: 128, stdout: '' }
    return { value: { ...r, stderr: r.exitCode ? 'not a git repository' : '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.toast', () => ({ value: undefined } as any))
  on('session.redact', (_$, e: any) => ({ value: typeof e === 'string' ? e : e.text }))
  ;(on as any)('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'ran', stderr: '', interrupted: false } }))
  on('prompt.submit', (_$, e) => { prompts.push(e.text); return { text: e.text } })
  on('http.fetch', (_$, e: any) => {
    const op = new URL(e.url).searchParams.get('op')!
    const body = e.init?.body ? JSON.parse(e.init.body) : undefined
    seen.push({ op, body })
    const answer = solar[op]?.(body)
    return { value: { status: answer ? 200 : 404, ok: !!answer, headers: {}, text: JSON.stringify(answer ?? { message: 'no' }) } }
  })
}

test('unpaired: the pane says how to pair and nothing calls Solar', async ($, on) => {
  const seen: any[] = []
  mock.store(on, {})
  const clock = mock.clock(on)
  engine(on, {}, seen, [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(61_000)
  expect(seen).toHaveLength(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Not paired/ }))?.text).toMatch(/orbit pair/)
  await ui.unmount()
})

test('paired but not switched on: the session stays an ordinary session until /orbit on, and /orbit off stops it', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  const opened: string[] = []
  engine(on, { heartbeat: () => ({ name: 'sams-mbp', queued: 0, cancelRunIds: [], questions: [], messages: [], startMode: 'restricted', maxConcurrent: 1 }), claim: () => ({ run: null }) }, seen, [], undefined, opened)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(61_000)
  expect(seen).toHaveLength(0)
  expect(opened).toHaveLength(0)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /Orbit/ })).toBeUndefined()
  await band.unmount()

  const r = await $.command.run({ command: 'orbit', args: 'on' } as any)
  expect((r as any).text).toMatch(/this session is now a Solar worker/i)
  await clock.advance(1_000)
  expect(seen.some(s => s.op === 'heartbeat')).toBe(true)
  expect(opened).toContain('orbit')

  await $.command.run({ command: 'orbit', args: 'off' } as any)
  const before = seen.length
  await clock.advance(61_000)
  expect(seen.length).toBe(before)
})

test('permissive: a queued run is claimed, briefed as a turn, and completed through the tool', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let queued = 1
  engine(on, {
    heartbeat: () => ({ queued, cancelRunIds: [], questions: [], startMode: 'permissive', maxConcurrent: 1 }),
    claim: () => { queued = 0; return { run: BRIEF } },
    step: () => ({ stepCount: 1 }),
    complete: () => ({ status: 'completed' }),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)

  expect(prompts.length).toBe(1)
  expect(prompts[0]).toMatch(/SOL-12: Fix login/)
  expect(prompts[0]).toMatch(/not in a git repo/)
  for (const surface of ['terminal', 'desktop'] as const) {
    const band = await $.ui.mount({ ...BAND, surface })
    expect((await band.find({ type: 'Text', text: /SOL-12/ }))?.text).toMatch(/Fix login/)
    await band.unmount()
  }

  const done = await ($.tool.call as any)({ tool: 'mcp__orbit__complete', prUrl: 'https://github.com/acme/solar/pull/7', summary: 'Fixed' } as any)
  expect(JSON.stringify(done)).toMatch(/recorded the run as completed/)
  const complete = seen.find(s => s.op === 'complete')!
  expect(complete.body).toMatchObject({ runId: 'run-1', prUrl: 'https://github.com/acme/solar/pull/7', outcome: 'completed' })
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /waiting for work/ }))).toBeDefined()
  await band.unmount()
})

test('restricted: a start nobody confirms is handed back', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  engine(on, {
    heartbeat: () => ({ queued: 1, cancelRunIds: [], questions: [], startMode: 'restricted', maxConcurrent: 1 }),
    claim: () => ({ run: BRIEF }),
    release: () => ({ status: 'queued' }),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  expect(prompts).toHaveLength(0)
  expect(seen.find(s => s.op === 'release')?.body).toMatchObject({ runId: 'run-1' })
})

test('a question raised in Solar pauses the run; its answer resumes it', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let q: any[] = []
  let claimed = false
  engine(on, {
    heartbeat: () => ({ queued: claimed ? 0 : 1, cancelRunIds: [], questions: q, startMode: 'permissive', maxConcurrent: 1 }),
    claim: () => { claimed = true; return { run: BRIEF } },
    step: () => ({}),
    question: () => ({ id: 'q1', status: 'answered', reply: 'continue' }),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  q = [{ id: 'q1', runId: 'run-1', question: 'Moved to In review by a rule. Continue, stop, or hand back?', status: 'awaiting_reply', reply: null }]
  await clock.advance(30_000)
  expect(prompts[1]).toMatch(/Stop and wait/)
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await pane.find({ type: 'Text', text: /\? Moved to In review/ }))).toBeDefined()
  await pane.unmount()
  q = [{ ...q[0], status: 'answered', reply: 'continue' }]
  await clock.advance(30_000)
  expect(prompts[2]).toMatch(/answer from Solar on SOL-12: "continue"/)
})

test('a run cancelled in Solar stops the session working on it', async ($, on) => {
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let cancel: string[] = []
  let claimed = false
  engine(on, {
    heartbeat: () => ({ queued: claimed ? 0 : 1, cancelRunIds: cancel, questions: [], startMode: 'permissive', maxConcurrent: 1 }),
    claim: () => { claimed = true; return { run: BRIEF } },
    step: () => ({}),
  }, [], prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  cancel = ['run-1']
  await clock.advance(30_000)
  expect(prompts[1]).toMatch(/cancelled the run on SOL-12/)
})

// A git that works: the run gets a worktree, and diff answers for the review.
const GIT: Proc = (argv) => {
  const a = argv.join(' ')
  if (a.includes('--show-toplevel')) return { exitCode: 0, stdout: '/work' }
  if (a.includes('symbolic-ref')) return { exitCode: 0, stdout: 'origin/main' }
  if (a.includes('rev-parse origin/main')) return { exitCode: 0, stdout: 'abc123' }
  if (a.includes('get-url')) return { exitCode: 0, stdout: 'git@github.com:acme/solar.git' }
  if (a.includes('diff --stat')) return { exitCode: 0, stdout: ' login.ts | 2 +-' }
  if (a.startsWith('git diff')) return { exitCode: 0, stdout: '-old\n+new' }
  if (a.startsWith('hostname')) return { exitCode: 0, stdout: 'sams-mbp\n' }
  return { exitCode: 0, stdout: '' }
}

test('steering: a message from Solar goes into the running turn, a stop aborts it, and both are acked', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  const aborted: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  on('turn.abort', (_$, e: any) => { aborted.push(e.turnId); return { value: undefined } as any })
  on('turn.start', (_$, e: any) => ({ turnId: e.turnId }))
  let claimed = false
  let messages: any[] = []
  engine(on, {
    heartbeat: () => ({ queued: claimed ? 0 : 1, cancelRunIds: [], questions: [], messages, startMode: 'permissive', maxConcurrent: 1 }),
    claim: () => { claimed = true; return { run: BRIEF } },
    step: () => ({}),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  await $.turn.start({ text: '', turnId: 'turn-9' } as any)
  messages = [
    { id: 'm1', runId: 'run-1', kind: 'steer', text: 'Use a 301', params: { by: 'Sam' } },
    { id: 'm2', runId: 'run-1', kind: 'stop', text: null, params: { by: 'Sam' } },
  ]
  await clock.advance(3_000) // a run is active: the mod beats every 3s
  expect(prompts[1]).toMatch(/Message from Sam in Solar about SOL-12: Use a 301/)
  expect(aborted).toEqual(['turn-9'])
  messages = []
  await clock.advance(3_000)
  expect(seen.filter(s => s.op === 'heartbeat').at(-1)!.body.ackIds).toEqual(['m1', 'm2'])
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /Sam: Use a 301/ })).toBeDefined()
  await pane.unmount()
})

test('the live feed: what the agent says and the tools it calls reach Solar within a beat', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  ;(on as any)('turn.step', async function* (_$: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: 'Found it: the token check is inverted.', stopReason: 'tool_use', usage: null,
      toolUses: [{ id: 'tu1', name: 'Edit', input: { file_path: 'src/login.ts', old_string: 'secret', new_string: 'x' } }] }
  })
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let claimed = false
  engine(on, {
    heartbeat: () => ({ queued: claimed ? 0 : 1, cancelRunIds: [], questions: [], messages: [], startMode: 'permissive', maxConcurrent: 1 }),
    claim: () => { claimed = true; return { run: BRIEF } },
    step: () => ({}),
  }, seen, [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  const stream = ($ as any).turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 })
  for await (const _ of stream) { /* drain */ }
  await clock.advance(3_000)
  const steps = seen.filter(s => s.op === 'step').flatMap(s => s.body.steps)
  expect(steps).toContainEqual({ action: 'say', note: 'Found it: the token check is inverted.' })
  expect(steps).toContainEqual({ action: 'tool', params: { tool: 'Edit', summary: 'Edit src/login.ts' } })
  expect(JSON.stringify(steps)).not.toMatch(/secret/)
})

test('restricted: pushing waits for a review approved in Solar; merging is never allowed', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  ;(on as any)('tool.call', { tool: 'AskUserQuestion' }, (_$: unknown, e: any) =>
    ({ result: { questions: e.questions, answers: Object.fromEntries(e.questions.map((q: any) => [q.question, 'Start'])) } } as any))
  let claimed = false
  let messages: any[] = []
  engine(on, {
    heartbeat: () => ({ queued: claimed ? 0 : 1, cancelRunIds: [], questions: [], messages, startMode: 'restricted', maxConcurrent: 1 }),
    claim: () => { claimed = true; return { run: BRIEF } },
    step: () => ({}),
    review: () => ({ stepCount: 3 }),
  }, seen, prompts, GIT)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  expect(prompts[0]).toMatch(/call mcp__orbit__review/)

  const early = await $.tool.call({ tool: 'Bash', command: 'git push -u origin orbit/sol-12' } as any)
  expect(JSON.stringify(early)).toMatch(/restricted/)
  const reviewed = await $.tool.call({ tool: 'mcp__orbit__review', summary: 'Fixed the inverted check' } as any)
  expect(JSON.stringify(reviewed)).toMatch(/Sent to Solar for review/)
  expect(seen.find(s => s.op === 'review')!.body).toMatchObject({ runId: 'run-1', summary: 'Fixed the inverted check', diffStat: 'login.ts | 2 +-', diff: '-old\n+new' })

  messages = [{ id: 'd1', runId: 'run-1', kind: 'review_decision', text: null, params: { by: 'Sam', approve: true } }]
  await clock.advance(3_000)
  expect(prompts.at(-1)).toMatch(/Sam approved your work on SOL-12/)
  const pushed = await $.tool.call({ tool: 'Bash', command: 'git push -u origin orbit/sol-12' } as any)
  expect(JSON.stringify(pushed)).toMatch(/ran/)
  expect(JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'git push origin main' } as any))).toMatch(/never push to main/)
  expect(JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'gh pr merge 7 --squash' } as any))).toMatch(/never merge/)
  expect(JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'gh api -X PUT repos/acme/solar/pulls/7/merge' } as any))).toMatch(/never merge/)
  for (const command of ['npm run update:production', 'eas update --branch production', 'eas submit -p ios', 'npx vercel --prod', 'vercel deploy'])
    expect(JSON.stringify(await $.tool.call({ tool: 'Bash', command } as any))).toMatch(/never publish or deploy/)
  expect(JSON.stringify(await $.tool.call({ tool: 'Bash', command: 'eas update:list --branch production' } as any))).toMatch(/ran/)
})

test('pairing names the worker after the machine\'s hostname', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  mock.store(on, {})
  mock.clock(on)
  on('session.machine', () => ({ value: { sysname: 'Darwin', release: '25', machine: 'arm64', runtimes: [], packageManagers: [] } }))
  engine(on, { pair: () => ({ token: 'orb_new', workerId: 'w1' }) }, seen, [], GIT)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  const r = await $.command.run({ command: 'orbit', args: 'pair ABCD-2345' } as any)
  expect((r as any).text).toMatch(/Paired with Solar as "sams-mbp"/)
  expect(seen.find(s => s.op === 'pair')!.body).toMatchObject({ code: 'ABCD-2345', name: 'sams-mbp' })
})

test('pairing shows the name Solar assigned when the hostname was already taken', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  mock.store(on, {})
  mock.clock(on)
  on('session.machine', () => ({ value: { sysname: 'Darwin', release: '25', machine: 'arm64', runtimes: [], packageManagers: [] } }))
  engine(on, { pair: () => ({ token: 'orb_new', workerId: 'w2', name: 'sams-mbp-2' }) }, seen, [], GIT)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  const r = await $.command.run({ command: 'orbit', args: 'pair ABCD-2345' } as any)
  expect(seen.find(s => s.op === 'pair')!.body).toMatchObject({ name: 'sams-mbp' })
  expect((r as any).text).toMatch(/Paired with Solar as "sams-mbp-2"/)
})

// SOL-100: a run survives a reload, a crash or a new session in the same folder.
const HELD_RUN = {
  runId: 'run-1', key: 'SOL-12', title: 'Fix login', startedAt: 0, worktree: null, base: null, steps: 4, status: 'running',
  prUrl: null, question: null, review: 'none', log: [{ kind: 'tool', text: 'Edit src/login.ts' }, { kind: 'say', text: 'Login fixed, adding a test' }],
}
const held = (sessionId: string, outbox: object[] = []) => ({
  token: 'orb_test',
  'run:/work': { run: HELD_RUN, brief: BRIEF, startMode: 'permissive', sessionId, outbox },
})
/** An in-memory store the test can read back (mock.store can't be inspected). */
function memStore(on: On, entries: Record<string, unknown>) {
  const m: Record<string, unknown> = { ...entries }
  on('store.get', (_$, e: any) => ({ value: m[e.key] } as any))
  on('store.set', (_$, e: any) => { m[e.key] = e.value; return { value: undefined } as any })
  on('store.delete', (_$, e: any) => { delete m[e.key]; return { value: undefined } as any })
  on('store.keys', () => ({ value: Object.keys(m) } as any))
  return m
}
const HB = { name: 'sams-mbp', queued: 0, cancelRunIds: [] as string[], questions: [], messages: [], startMode: 'permissive', maxConcurrent: 1 }

test('a reload that lost the view takes the run back silently and sends the steps it was holding', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, held('s1', [{ action: 'say', note: 'held through the reload' }]))
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  engine(on, { heartbeat: () => HB, step: () => ({ stepCount: 5 }) }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)

  expect(seen.some(s => s.op === 'heartbeat' && s.body.activeRunIds?.includes('run-1'))).toBe(true)
  expect(seen.find(s => s.op === 'step')?.body.steps).toEqual([{ action: 'say', note: 'held through the reload' }])
  expect(seen.some(s => s.op === 'claim')).toBe(false)
  expect(prompts).toHaveLength(0) // the conversation is still there: nothing to re-brief
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /SOL-12/ }))?.text).toMatch(/Fix login/)
  await band.unmount()
})

test('a reload that kept the view keeps the stored run, so a crash after it can still resume', async ($, on) => {
  // A hot reload keeps $.state (the view, with its active run) but starts the module's variables over.
  // These two hooks stand in for the engine's kept state.
  let kept: any = { shape: 'view-2', value: { isOn: true, isPaired: true, isOnline: true, isPaused: false, worker: null, queued: 0, startMode: 'permissive', active: HELD_RUN, done: 0, error: null } }
  let version = 1
  ;(on as any)('state.get', { plugin: 'orbit', key: 'view' }, () => ({ value: { value: kept, version } }))
  ;(on as any)('state.set', { plugin: 'orbit', key: 'view' }, (_$: unknown, e: any) => { kept = e.value; version++; return { value: { version } } })
  ;(on as any)('turn.step', async function* (_$: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: 'Still on it', stopReason: 'end_turn', usage: null, toolUses: [] }
  })
  const written = memStore(on, held('s1'))
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  const seen: { op: string; body: any }[] = []
  engine(on, { heartbeat: () => HB, step: () => ({ stepCount: 5 }) }, seen, [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)
  expect(seen.some(s => s.op === 'heartbeat' && s.body.activeRunIds?.includes('run-1'))).toBe(true)
  expect(seen.some(s => s.op === 'claim')).toBe(false)
  for await (const _ of ($ as any).turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 })) { /* drain */ }
  await clock.advance(4_000)

  const rec = written['run:/work'] as any
  expect(rec?.run?.key).toBe('SOL-12')
  expect(rec?.brief?.ticket?.key).toBe('SOL-12')
  expect(rec.run.log.map((l: any) => l.text)).not.toContain('resumed') // the kept view, not resume()
})

test('a new session in the folder asks, then resumes with the brief and where it was', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  const written = memStore(on, held('old-session'))
  on('session.id', () => ({ value: 'new-session' }))
  const asked: string[] = []
  ;(on as any)('tool.call', { tool: 'AskUserQuestion' }, (_$: unknown, e: any) => {
    const q = e.questions[0].question
    asked.push(q)
    return { result: { questions: e.questions, answers: { [q]: 'Resume' } } }
  })
  const clock = mock.clock(on)
  engine(on, { heartbeat: () => HB }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)

  expect(asked.join()).toMatch(/SOL-12/)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatch(/resuming SOL-12/)
  expect(prompts[0]).toMatch(/Login fixed, adding a test/)
  expect(prompts[0]).toMatch(/# SOL-12: Fix login/)
  expect((written['run:/work'] as any)?.sessionId).toBe('new-session')
})

test('a run cancelled in Solar while the session was away is dropped, not resumed', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  const written = memStore(on, held('s1'))
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  engine(on, { heartbeat: () => ({ ...HB, cancelRunIds: ['run-1'] }) }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)

  expect(prompts).toHaveLength(0)
  expect(written['run:/work']).toBeUndefined()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /SOL-12/ })).toBeUndefined()
  await band.unmount()
})

test('steps made while Solar is unreachable are kept in the store until it answers', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  ;(on as any)('turn.step', async function* (_$: unknown, e: any) {
    return { turnId: e.turnId, index: e.index, answer: 'Working on the test now', stopReason: 'end_turn', usage: null, toolUses: [] }
  })
  const written = memStore(on, held('s1'))
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  let up = true
  engine(on, { heartbeat: () => up ? HB : undefined as any, step: () => up ? { stepCount: 1 } : undefined as any }, seen, [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)
  up = false
  for await (const _ of ($ as any).turn.step({ turnId: 't1', index: 0, model: 'm', messageCount: 1 })) { /* drain */ }
  await clock.advance(6_000)
  expect((written['run:/work'] as any).outbox.map((s: any) => s.note)).toContain('Working on the test now')
  up = true
  await clock.advance(4_000)
  expect(seen.filter(s => s.op === 'step').flatMap(s => s.body.steps).map((s: any) => s.note)).toContain('Working on the test now')
})

// Orbit rooms (T18): room messages ride the heartbeat. A mention wakes the worker; anything else is context only.
const roomMsg = (id: string, body: string, mentioned: boolean, who = 'Ethan') =>
  ({ id, roomId: 'r1', roomName: 'orbit', kind: 'message', authorType: 'user', authorName: who, body, mentioned, createdAt: '2026-12-11T10:00:00Z' })

test('rooms: a mention wakes the worker once, other messages only ride along with the next prompt, and all are acked', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let rooms: any[] = [roomMsg('7', 'Morning all, staging is green', false)]
  engine(on, {
    heartbeat: () => ({ name: 'mac-studio', queued: 0, cancelRunIds: [], questions: [], messages: [], rooms, startMode: 'restricted', maxConcurrent: 1 }),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(1_000)
  expect(prompts).toHaveLength(0) // nobody mentioned it: no turn starts

  rooms = [roomMsg('7', 'Morning all, staging is green', false), roomMsg('8', '@mac-studio take SOL-125', true)] // 7 redelivered (not acked yet)
  await clock.advance(30_000)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatch(/Ethan mentioned you in #orbit, a Solar room: "@mac-studio take SOL-125"/)
  expect(prompts[0]).toMatch(/Also said in your rooms:\n#orbit Ethan: Morning all, staging is green/)
  expect(seen.filter(s => s.op === 'heartbeat').at(-1)!.body.roomAckIds).toEqual(['7'])

  await clock.advance(30_000) // redelivered again before the ack landed: still seen once
  expect(prompts).toHaveLength(1)
  expect(seen.filter(s => s.op === 'heartbeat').at(-1)!.body.roomAckIds).toEqual(['7', '8'])

  rooms = [roomMsg('9', 'FYI the migration is merged', false, 'Sam')]
  await clock.advance(30_000)
  await $.prompt.submit({ text: 'what next?' } as any)
  expect(prompts.at(-1)).toBe('what next?\n\n(☀ Meanwhile in your Solar rooms:\n#orbit Sam: FYI the migration is merged)')
  await $.prompt.submit({ text: 'and now?' } as any)
  expect(prompts.at(-1)).toBe('and now?') // context is used once

  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /#orbit Ethan: @mac-studio take SOL-125/ })).toBeDefined()
  await pane.unmount()
})

test('rooms: the tools post by room name, and a loop-guard refusal comes back to the model as the result', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let refuse = false
  engine(on, {
    heartbeat: () => ({ name: 'mac-studio', queued: 0, cancelRunIds: [], questions: [], messages: [], rooms: [], startMode: 'restricted', maxConcurrent: 1 }),
    'room.list': () => [{ id: 'r1', name: 'orbit', projectName: null, unread: 2 }, { id: 'r2', name: 'solar', projectName: 'Solar', unread: 0 }],
    'room.post': () => (refuse ? undefined as any : { id: '10', hop: 1, mentions: [{ type: 'runner', id: 'w2' }] }),
    'room.members': () => [{ type: 'user', name: 'Ethan', role: 'admin' }, { type: 'runner', name: 'laptop', online: true, task: { ticketKey: 'SOL-119', label: 'Spike' } }],
    task: () => ({ ok: true }),
  }, seen, [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(1_000)

  const listed = await ($.tool.call as any)({ tool: 'mcp__orbit__list_rooms' })
  expect(JSON.stringify(listed)).toMatch(/#orbit \(organisation\) · 2 unread/)
  const posted = await ($.tool.call as any)({ tool: 'mcp__orbit__room_post', room: '#solar', body: '@laptop migration adds orbit_rooms' })
  expect(JSON.stringify(posted)).toMatch(/Posted in #solar \(mentioned 1\)/)
  expect(seen.find(s => s.op === 'room.post')!.body).toEqual({ roomId: 'r2', body: '@laptop migration adds orbit_rooms' })
  const who = await ($.tool.call as any)({ tool: 'mcp__orbit__who_is_here', room: 'solar' })
  expect(JSON.stringify(who)).toMatch(/laptop \(worker, online, on SOL-119 Spike\)/)
  const nope = await ($.tool.call as any)({ tool: 'mcp__orbit__room_post', room: 'nowhere', body: 'hi' })
  expect(JSON.stringify(nope)).toMatch(/No room \\"nowhere\\". Rooms: #orbit, #solar/)
  refuse = true
  const refused = await ($.tool.call as any)({ tool: 'mcp__orbit__room_post', room: 'orbit', body: 'again' })
  expect(JSON.stringify(refused)).toMatch(/no/) // Solar's refusal message reaches the model, not a crash
  await ($.tool.call as any)({ tool: 'mcp__orbit__set_task', text: 'watching staging' })
  expect(seen.find(s => s.op === 'task')!.body).toEqual({ text: 'watching staging' })
})
