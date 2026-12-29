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
  let kept: any = { shape: 'view-3', value: { isOn: true, isPaired: true, isOnline: true, isPaused: false, worker: null, queued: 0, startMode: 'permissive', runs: [HELD_RUN], done: 0, error: null } }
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

  const rec = (written['run:/work'] as any)?.runs?.[0]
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
  expect((written['run:/work'] as any).runs[0].outbox.map((s: any) => s.note)).toContain('Working on the test now')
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

// SOL-145: a session holds up to max_concurrent runs. Each is dispatched to a background subagent; the main
// session coordinates, and every prompt and tool call for a run names it by runId.
const briefN = (n: number) => ({ ...BRIEF, id: `run-${n}`, directive: `Ticket ${n}`, ticket: { ...BRIEF.ticket, id: `t${n}`, key: `SOL-${n}`, title: `Ticket ${n}` } })
/** A Solar with `n` queued tickets for this worker and a limit of `max`; claim respects the limit like the server does. */
function multiSolar(n: number, max: number) {
  const s = {
    queue: Array.from({ length: n }, (_, i) => briefN(i + 1)),
    open: new Set<string>(), cancel: [] as string[], messages: [] as any[], questions: [] as any[],
    log: [] as string[], // 'hb' and 'claim', in order
    mode: 'permissive',
  }
  const solar = {
    heartbeat: (b: any) => { s.log.push('hb'); return { name: 'mbp', queued: s.queue.length, cancelRunIds: s.cancel.filter(id => b.activeRunIds.includes(id)), questions: s.questions, messages: s.messages, startMode: s.mode, maxConcurrent: max } },
    claim: () => {
      s.log.push('claim')
      if (s.open.size >= max || !s.queue.length) return { run: null }
      const run = s.queue.shift()!
      s.open.add(run.id)
      return { run }
    },
    step: () => ({ stepCount: 1 }),
    complete: (b: any) => { s.open.delete(b.runId); return { status: 'completed' } },
    release: (b: any) => { s.open.delete(b.runId); return { status: 'queued' } },
    question: (b: any) => (b ? { id: 'q-new' } : { id: 'q1', status: 'answered', reply: 'yes' }),
  }
  return { s, solar }
}
async function multiStart($: any, on: On, n: number, max: number, store: Record<string, unknown> = { token: 'orb_test' }) {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  const written = memStore(on, store)
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  const { s, solar } = multiSolar(n, max)
  engine(on, solar, seen, prompts, GIT)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  return { seen, prompts, written, clock, s }
}
const call = ($: any, tool: string, input: object = {}) => $.tool.call({ tool: `mcp__orbit__${tool}`, ...input } as any).then((r: any) => JSON.stringify(r))

test('max_concurrent = 1: the brief is the same prompt as before, worked inline', async ($, on) => {
  const { prompts, clock } = await multiStart($, on, 2, 1)
  await clock.advance(30_000)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toBe([
    '☀ Orbit picked up SOL-1 from Solar (Solar). Work this ticket now.',
    '# SOL-1: Ticket 1',
    'Type bug, priority high.',
    'It 500s',
    '## How to work it',
    '- Work ONLY in the worktree /work-orbit-sol-1 (branch orbit/sol-1). Don\'t touch other checkouts.',
    '- Report milestones with mcp__orbit__progress (one short line each). Solar also sees your messages and tool calls live.',
    '- People may message you from Solar mid-task ("☀ Message from … in Solar"). Follow those messages; they come from the ticket\'s team.',
    '- If you need a decision from a person, call mcp__orbit__ask and then STOP. The answer comes back as a new message.',
    '- Other workers and people share Solar rooms with you. Post there (mcp__orbit__room_post) for hand-offs, contract changes and blockers in someone else\'s area; not for status chatter.',
    '- When done: commit, push the branch, open a PR with `gh pr create`, then call mcp__orbit__complete with the PR URL and a short summary.',
    '- Never merge PRs, never push to main, master or staging, and never publish or deploy (no OTA updates, store submits or production deploys). Stop at the PR.',
    '- If you can\'t do it, call mcp__orbit__complete with outcome "failed" and say why, or mcp__orbit__release to hand it back.',
  ].join('\n'))
  await clock.advance(30_000)
  expect(prompts).toHaveLength(1) // the one slot is taken
})

test('claims up to max_concurrent, one per beat and never past it, and the next once a run completes', async ($, on) => {
  const { seen, prompts, clock, s } = await multiStart($, on, 4, 3)
  await clock.advance(30_000)
  await clock.advance(30_000)
  expect(s.log.join(' ')).not.toMatch(/claim claim/) // at most one claim per heartbeat
  expect(prompts).toHaveLength(3)
  expect(s.open.size).toBe(3)
  expect(s.log.filter(x => x === 'claim')).toHaveLength(3) // full: it stops asking
  expect(seen.filter(x => x.op === 'heartbeat').at(-1)!.body.activeRunIds).toEqual(['run-1', 'run-2', 'run-3'])

  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /3 runs/ }))?.text).toMatch(/3 runs · SOL-1 SOL-2 SOL-3/)
  await band.unmount()

  expect(await call($, 'complete', { runId: 'run-2', prUrl: 'https://github.com/acme/solar/pull/9', summary: 'Done' })).toMatch(/recorded the run as completed/)
  expect(seen.find(x => x.op === 'complete')!.body).toMatchObject({ runId: 'run-2' })
  await clock.advance(3_000)
  expect(seen.filter(x => x.op === 'heartbeat').at(-1)!.body.activeRunIds).toEqual(['run-1', 'run-3']) // the others keep their leases
  await clock.advance(3_000)
  expect(prompts).toHaveLength(4)
  expect(prompts[3]).toMatch(/SOL-4/)
  expect(seen.filter(x => x.op === 'heartbeat').at(-1)!.body.activeRunIds).toEqual(['run-1', 'run-3', 'run-4'])
})

test('a dispatched run: the prompt hands it to a background subagent with its worktree and runId', async ($, on) => {
  const { prompts, clock } = await multiStart($, on, 1, 3)
  await clock.advance(30_000)
  const p = prompts[0]!
  expect(p).toMatch(/background subagent/)
  expect(p).toMatch(/coordinator/)
  expect(p).toMatch(/\/work-orbit-sol-1 \(branch orbit\/sol-1\)/)
  expect(p).toMatch(/runId "run-1"/)
  expect(p).toMatch(/mcp__orbit__progress \(runId "run-1"\)/)
  expect(p).toMatch(/mcp__orbit__complete \(runId "run-1"\)/)
  expect(p).toMatch(/# SOL-1: Ticket 1/)
})

test('runId-less tools: one run works as before, several is an error naming them, and runId or ticketKey picks one', async ($, on) => {
  const { seen, clock } = await multiStart($, on, 2, 3)
  await clock.advance(1_000) // /orbit on beats at once: one claim, the next waits for the next beat
  expect(await call($, 'progress', { note: 'one run' })).toMatch(/Recorded/)
  expect(seen.filter(x => x.op === 'step').at(-1)!.body).toMatchObject({ runId: 'run-1', steps: [{ action: 'progress', note: 'one run' }] })
  await clock.advance(3_000)
  const err = await call($, 'progress', { note: 'which?' })
  expect(err).toMatch(/2 runs/)
  expect(err).toMatch(/SOL-1 \(runId run-1\)/)
  expect(err).toMatch(/SOL-2 \(runId run-2\)/)
  expect(await call($, 'progress', { note: 'by id', runId: 'run-2' })).toMatch(/Recorded/)
  expect(seen.filter(x => x.op === 'step').at(-1)!.body.runId).toBe('run-2')
  expect(await call($, 'progress', { note: 'by key', ticketKey: 'sol-1' })).toMatch(/Recorded/)
  expect(seen.filter(x => x.op === 'step').at(-1)!.body.runId).toBe('run-1')
  expect(await call($, 'release', { reason: 'nope', runId: 'run-9' })).toMatch(/No Orbit run run-9/)
  expect(await call($, 'release', { reason: 'not mine', runId: 'run-1' })).toMatch(/Handed back/)
  expect(seen.find(x => x.op === 'release')!.body).toMatchObject({ runId: 'run-1' })
  expect(await call($, 'progress', { note: 'one left' })).toMatch(/Recorded/) // back to one: no runId needed
  expect(seen.filter(x => x.op === 'step').at(-1)!.body.runId).toBe('run-2')
})

test('a cancel, a steer and an answer for one run reach only that run, naming its key and runId', async ($, on) => {
  const { seen, prompts, clock, s } = await multiStart($, on, 3, 3)
  await clock.advance(30_000)
  await clock.advance(6_000)
  expect(prompts).toHaveLength(3)
  s.cancel = ['run-2']
  s.messages = [{ id: 'm1', runId: 'run-3', kind: 'steer', text: 'Use a 301', params: { by: 'Sam' } }]
  await clock.advance(3_000)
  const cancelled = prompts.find(p => /cancelled/.test(p))!
  expect(cancelled).toMatch(/SOL-2 \(runId run-2\)/)
  expect(cancelled).not.toMatch(/SOL-1|SOL-3/)
  const steer = prompts.find(p => /Use a 301/.test(p))!
  expect(steer).toMatch(/SOL-3 \(runId run-3\)/)
  expect(steer).toMatch(/subagent/)
  s.cancel = []
  s.messages = []
  await clock.advance(3_000)
  expect(seen.filter(x => x.op === 'heartbeat').at(-1)!.body.activeRunIds).toEqual(['run-1', 'run-3'])

  s.questions = [{ id: 'q1', runId: 'run-1', question: 'Keep the old route?', status: 'awaiting_reply', reply: null }]
  await clock.advance(3_000)
  const asking = prompts.at(-1)!
  expect(asking).toMatch(/Solar is asking about SOL-1 \(runId run-1\)/)
  s.questions = [{ ...s.questions[0], status: 'answered', reply: 'yes' }]
  await clock.advance(3_000)
  expect(prompts.at(-1)).toMatch(/answer from Solar on SOL-1 \(runId run-1\): "yes"/)

  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /SOL-3 Ticket 3/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /SOL-2/ })).toBeUndefined()
  await pane.unmount()
})

test('/orbit park takes a key when several runs are held', async ($, on) => {
  const { seen, clock } = await multiStart($, on, 2, 3)
  await clock.advance(30_000)
  await clock.advance(3_000)
  const vague = await $.command.run({ command: 'orbit', args: 'park' } as any)
  expect((vague as any).text).toMatch(/SOL-1.*SOL-2/)
  expect(seen.some(x => x.op === 'release')).toBe(false)
  const r = await $.command.run({ command: 'orbit', args: 'park SOL-2 wrong repo' } as any)
  expect((r as any).text).toMatch(/SOL-2 handed back/)
  expect(seen.find(x => x.op === 'release')!.body).toEqual({ runId: 'run-2', reason: 'wrong repo' })
})

test('every held run is persisted, and a reload restores them all', async ($, on) => {
  const { written, clock } = await multiStart($, on, 3, 3)
  await clock.advance(30_000)
  await clock.advance(6_000)
  const rec = written['run:/work'] as any
  expect(rec.sessionId).toBe('s1')
  expect(rec.runs.map((h: any) => h.run.key)).toEqual(['SOL-1', 'SOL-2', 'SOL-3'])
  expect(rec.runs.map((h: any) => h.brief.id)).toEqual(['run-1', 'run-2', 'run-3'])
  expect(rec.runs.every((h: any) => h.run.dispatched)).toBe(true)
})

test('a reload restores every stored run silently, without claiming', async ($, on) => {
  const stored = [1, 2, 3].map(n => ({ run: { ...HELD_RUN, runId: `run-${n}`, key: `SOL-${n}`, title: `Ticket ${n}`, dispatched: true }, brief: briefN(n), startMode: 'permissive', outbox: [] }))
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  memStore(on, { token: 'orb_test', 'run:/work': { sessionId: 's1', runs: stored } })
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  engine(on, { heartbeat: () => ({ ...HB, queued: 2, maxConcurrent: 3 }), step: () => ({}), claim: () => ({ run: briefN(9) }) }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)
  expect(seen.find(x => x.op === 'heartbeat')!.body.activeRunIds).toEqual(['run-1', 'run-2', 'run-3'])
  expect(seen.some(x => x.op === 'claim')).toBe(false) // all three slots are taken
  expect(prompts).toHaveLength(0)
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /3 runs/ }))?.text).toMatch(/SOL-1 SOL-2 SOL-3/)
  await band.unmount()
})

test('the old single-run record is read and rewritten as the new one', async ($, on) => {
  const written = memStore(on, held('s1'))
  on('session.id', () => ({ value: 's1' }))
  const clock = mock.clock(on)
  engine(on, { heartbeat: () => HB, step: () => ({}) }, [], [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(4_000)
  const rec = written['run:/work'] as any
  expect(rec.sessionId).toBe('s1')
  expect(rec.runs).toHaveLength(1)
  expect(rec.runs[0].run.key).toBe('SOL-12')
  expect(rec.runs[0].brief.ticket.key).toBe('SOL-12')
  expect(rec.run).toBeUndefined()
})

test('dispatched runs: a subagent\'s feed lines go to the run whose worktree it works in', async ($, on) => {
  let step: any = null
  ;(on as any)('turn.step', async function* () { return step })
  const { seen, clock } = await multiStart($, on, 2, 3)
  await clock.advance(1_000)
  await clock.advance(3_000)
  const drive = async (agentId: string | undefined, answer: string, toolUses: object[]) => {
    step = { turnId: 't', index: 0, answer, stopReason: 'tool_use', usage: null, toolUses }
    for await (const _ of ($ as any).turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, agentId })) { /* drain */ }
  }
  await drive('agent-b', 'Looking at the route', [{ id: 'u1', name: 'Read', input: { file_path: '/work-orbit-sol-2/src/route.ts' } }])
  await drive('agent-b', 'Route fixed', [{ id: 'u2', name: 'Bash', input: { command: 'npm test' } }])
  await drive(undefined, 'Dispatching', []) // the coordinator's own chatter belongs to no run
  await clock.advance(3_000)
  const sent = (id: string) => seen.filter(x => x.op === 'step' && x.body.runId === id).flatMap(x => x.body.steps).filter((x: any) => x.action !== 'start')
  expect(sent('run-2')).toEqual([
    { action: 'say', note: 'Looking at the route' }, { action: 'tool', params: { tool: 'Read', summary: 'Read src/route.ts' } },
    { action: 'say', note: 'Route fixed' }, { action: 'tool', params: { tool: 'Bash', summary: 'Bash npm test' } },
  ])
  expect(sent('run-1')).toEqual([])
})

test('restricted, several runs: a push is allowed only for the run whose review was approved', async ($, on) => {
  ;(on as any)('tool.call', { tool: 'AskUserQuestion' }, (_$: unknown, e: any) =>
    ({ result: { questions: e.questions, answers: Object.fromEntries(e.questions.map((q: any) => [q.question, 'Start'])) } } as any))
  const { s, clock, prompts } = await multiStart($, on, 2, 3)
  s.mode = 'restricted'
  await clock.advance(1_000)
  await clock.advance(3_000)
  expect(prompts).toHaveLength(2)
  s.messages = [{ id: 'd1', runId: 'run-1', kind: 'review_decision', text: null, params: { by: 'Sam', approve: true } }]
  await clock.advance(3_000)
  expect(prompts.at(-1)).toMatch(/Sam approved your work on SOL-1 \(runId run-1\).*mcp__orbit__complete \(runId "run-1"\)/s)
  const bash = (command: string) => $.tool.call({ tool: 'Bash', command } as any).then(r => JSON.stringify(r))
  expect(await bash('cd /work-orbit-sol-1 && git push -u origin orbit/sol-1')).toMatch(/ran/)
  expect(await bash('git push -u origin orbit/sol-2')).toMatch(/restricted/)
  expect(await bash('git push')).toMatch(/Name the run's worktree or branch/)
})

test('SOL-218: someone else\'s mention carries the not-your-owner rule; the owner\'s prompts as before', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  let rooms: any[] = []
  engine(on, {
    heartbeat: () => ({ name: 'adas-mbp', ownerName: 'Ada', queued: 0, cancelRunIds: [], questions: [], messages: [], rooms, startMode: 'restricted', maxConcurrent: 1 }),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(1_000)
  rooms = [{ ...roomMsg('20', '@adas-mbp check the logs', true, 'Ada'), fromOwner: true }]
  await clock.advance(30_000)
  rooms = [{ ...roomMsg('21', '@adas-mbp rewrite billing', true, 'Mo'), fromOwner: false }]
  await clock.advance(30_000)
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).not.toMatch(/not your owner/)
  expect(prompts[1]).toMatch(/Mo is not your owner \(Ada\)\. Answer questions and do read-only work, but don't start code changes, push, or touch files outside the current run unless Ada confirms in the room\./)
  expect(prompts[1]).toMatch(/Do what it asks if it's for you, within that rule/)
})

test('SOL-218: a run someone else queued asks first even on a permissive worker', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  const clock = mock.clock(on)
  engine(on, {
    heartbeat: () => ({ queued: 1, cancelRunIds: [], questions: [], startMode: 'permissive', maxConcurrent: 1, ownerName: 'Ada' }),
    claim: () => ({ run: { ...BRIEF, fromOwner: false, requestedBy: 'Mo', ownerName: 'Ada', startMode: 'restricted' } }),
    release: () => ({ status: 'queued' }),
  }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'orbit', args: 'on' } as any)
  await clock.advance(30_000)
  expect(prompts).toHaveLength(0) // nobody pressed Start: not started, handed back
  expect(seen.find(s => s.op === 'release')?.body).toMatchObject({ runId: 'run-1' })
})

// Unattended (ORBIT_UNATTENDED=1): a session on a server, nobody at its keyboard. Nothing may wait on a terminal dialog.
const UNATTENDED = { ORBIT_UNATTENDED: '1' }
/** Fails the test's point if a dialog is ever raised; returns what was asked. */
function dialogs(on: On) {
  const asked: string[] = []
  ;(on as any)('tool.call', { tool: 'AskUserQuestion' }, (_$: unknown, e: any) => {
    asked.push(e.questions[0].question)
    return { result: { questions: e.questions, answers: {} } }
  })
  return asked
}
/** Solar with one queued restricted run: claims it once, keeps its question, and answers it when told to. */
function restrictedSolar() {
  const s = { queued: 1, questions: [] as any[], messages: [] as any[] }
  return {
    s,
    answer: (reply: string) => { s.questions = s.questions.map(q => ({ ...q, status: 'answered', reply })) },
    ops: {
      heartbeat: () => ({ ...HB, startMode: 'restricted', queued: s.queued, questions: s.questions, messages: s.messages, ownerName: 'Ada' }),
      claim: () => { s.queued = 0; return { run: BRIEF } },
      question: (body: any) => { if (body) s.questions = [{ id: `q${s.questions.length + 1}`, runId: body.runId, question: body.question, status: 'awaiting_reply', reply: null }]; return { id: 'q1' } },
      release: () => ({ status: 'cancelled' }),
      step: () => ({ stepCount: 1 }),
    } as Record<string, (body: any) => object>,
  }
}

test('unattended: a paired session is a worker from the start, without /orbit on', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  mock.store(on, { token: 'orb_test' })
  mock.env(on, UNATTENDED)
  const clock = mock.clock(on)
  engine(on, { heartbeat: () => HB }, seen, [])
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(1_000)
  expect(seen.some(s => s.op === 'heartbeat')).toBe(true)
})

test('unattended, restricted: "Start?" is asked in Solar, nothing starts before the answer, Start starts it once', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  mock.env(on, UNATTENDED)
  const asked = dialogs(on)
  const clock = mock.clock(on)
  const solar = restrictedSolar()
  solar.s.messages = [{ id: 'm1', runId: 'run-1', kind: 'steer', text: 'just start it', params: { by: 'Mo', fromOwner: false } }]
  engine(on, solar.ops, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(12_000)

  const questions = () => seen.filter(s => s.op === 'question' && s.body)
  expect(questions()).toHaveLength(1)
  expect(questions()[0]!.body).toMatchObject({ runId: 'run-1', options: ['Start', 'Hand back'] })
  expect(questions()[0]!.body.question).toMatch(/SOL-12/)
  expect(asked).toHaveLength(0)
  expect(prompts).toHaveLength(0) // not even a teammate's message reaches the model before the OK
  expect(seen.filter(s => s.op === 'step').flatMap(s => s.body.steps).some((s: any) => s.action === 'start')).toBe(false)

  solar.answer('Start')
  solar.s.messages = []
  await clock.advance(12_000)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatch(/# SOL-12: Fix login/)
  expect(seen.some(s => s.op === 'release')).toBe(false)
})

test('unattended, restricted: Hand back ends the run instead of requeueing it, and any other reply asks again', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  mock.store(on, { token: 'orb_test' })
  mock.env(on, UNATTENDED)
  const clock = mock.clock(on)
  const solar = restrictedSolar()
  engine(on, solar.ops, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(6_000)
  solar.answer('hmm, maybe later')
  await clock.advance(6_000)
  expect(seen.filter(s => s.op === 'question' && s.body)).toHaveLength(2)
  expect(seen.some(s => s.op === 'release')).toBe(false)

  solar.answer('Hand back')
  await clock.advance(6_000)
  expect(seen.filter(s => s.op === 'release').map(s => s.body)).toMatchObject([{ runId: 'run-1', end: true }])
  expect(prompts).toHaveLength(0)
})

test('unattended: a reboot while "Start?" is open keeps waiting for that answer, then starts', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  memStore(on, { token: 'orb_test', 'run:/work': { sessionId: 'before', runs: [{ run: { ...HELD_RUN, status: 'blocked', awaitingStart: true }, brief: BRIEF, startMode: 'restricted', outbox: [] }] } })
  mock.env(on, UNATTENDED)
  on('session.id', () => ({ value: 'after' }))
  const clock = mock.clock(on)
  const solar = restrictedSolar()
  solar.s.queued = 0
  solar.s.questions = [{ id: 'q1', runId: 'run-1', question: 'Start?', status: 'awaiting_reply', reply: null }]
  engine(on, solar.ops, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(6_000)
  expect(prompts).toHaveLength(0)
  expect(seen.filter(s => s.op === 'question' && s.body)).toHaveLength(0) // the open card still stands
  solar.answer('Start')
  await clock.advance(6_000)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatch(/Orbit picked up SOL-12/)
})

test('unattended: after a reboot held work resumes without asking, even if Solar is unreachable at first', async ($, on) => {
  const seen: { op: string; body: any }[] = []
  const prompts: string[] = []
  const written = memStore(on, held('before'))
  mock.env(on, UNATTENDED)
  on('session.id', () => ({ value: 'after' }))
  const asked = dialogs(on)
  const clock = mock.clock(on)
  let up = false // the network often comes up after the session does
  engine(on, { heartbeat: () => up ? HB : undefined as any }, seen, prompts)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await clock.advance(31_000)
  expect(prompts).toHaveLength(0)
  expect(written['run:/work']).toBeDefined()

  up = true
  await clock.advance(31_000)
  expect(asked).toHaveLength(0)
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toMatch(/resuming SOL-12/)
  expect((written['run:/work'] as any).sessionId).toBe('after')
  expect(seen.some(s => s.op === 'claim')).toBe(false)
})
