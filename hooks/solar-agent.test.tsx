import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { stepLine, withSolarEnv } from './solar-agent'

// SOL-123: the "solar" subagent. The engine and Solar stand beneath the mod: Solar answers op=agent-token.
const BAND = { plugin: 'orbit', component: 'AbovePrompt', props: { hasSurvey: false } as any } as const
const JWT = 'eyJ.agent-token.sig'

function engine(on: On, paired: boolean) {
  const seen = { registered: [] as any[], status: [] as (string | undefined)[], files: new Map<string, string>(), bash: [] as any[], fetches: [] as string[] }
  const store: Record<string, unknown> = paired ? { token: 'orb_test' } : {}
  on('store.get', (_$, e: any) => ({ value: store[e.key] } as any))
  on('store.set', (_$, e: any) => { store[e.key] = e.value; return { value: undefined } as any })
  on('store.delete', (_$, e: any) => { delete store[e.key]; return { value: undefined } as any })
  on('session.cwd', () => ({ value: '/work' }))
  on('session.id', () => ({ value: 'sess-1' }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('command.register', () => ({ value: { command: 'orbit' } }))
  on('tool.register', (_$, e: any) => ({ value: { tool: `mcp__orbit__${e.name}` } }))
  on('process.run', () => ({ value: { exitCode: 128, stdout: '', stderr: 'no', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data/orbit' } }))
  on('agent.register', (_$, e: any) => { seen.registered.push(e); return { value: { agent: `orbit:${e.name}` } } as any })
  on('agent.offer', () => ({ isOffered: true }))
  on('agent.spawn', () => ({ model: 'sonnet', agentId: 'solar-1' }))
  on('agent.report', (_$, e) => ({ text: e.text }))
  on('ui.status', (_$, e: any) => { seen.status.push(e.text); return { value: undefined } as any })
  on('fs.write', (_$, e: any) => { seen.files.set(e.path, e.text); return { value: undefined } as any })
  on('fs.remove', (_$, e: any) => { seen.files.delete(e.path); return { value: undefined } as any })
  ;(on as any)('tool.call', { tool: 'Bash' }, (_$: unknown, e: any) => { seen.bash.push(e); return { result: { stdout: 'ran', stderr: '', interrupted: false } } })
  on('http.fetch', (_$, e: any) => {
    const op = new URL(e.url).searchParams.get('op')!
    seen.fetches.push(op)
    const ok = op === 'agent-token' && e.init?.headers?.authorization === 'Bearer orb_test'
    return { value: { status: ok ? 200 : 404, ok, headers: {}, text: JSON.stringify(ok ? { token: JWT, expiresIn: 900 } : { message: 'no' }) } }
  })
  return { ...seen, clock: mock.clock(on) }
}

test('a step maps to its status line: the description, never the command', () => {
  expect(stepLine('Reading T1\'s tickets')).toBe('☀ Solar · Reading T1\'s tickets')
  expect(stepLine(undefined)).toBe('☀ Solar · working')
  expect(stepLine('  Moving 9\n tickets   into R2 ')).toBe('☀ Solar · Moving 9 tickets into R2')
  expect(stepLine('x'.repeat(200))).toHaveLength('☀ Solar · '.length + 80)
})

test('the env prefix reads the token from the file and quotes paths with spaces', () => {
  const cmd = withSolarEnv('node -e 1', { base: 'https://s.example', sdk: '/Users/a/Application Support/orbit/sdk', tokenFile: "/data/it's.jwt" })
  expect(cmd).toBe(`export SOLAR_URL='https://s.example' SOLAR_SDK='/Users/a/Application Support/orbit/sdk' SOLAR_AGENT_TOKEN="$(cat '/data/it'\\''s.jwt')"; node -e 1`)
})

test('paired: the agent is registered; a spawn mints a token into a file, its Bash steps show in the status line and band, and the report clears them', async ($, on) => {
  const seen = engine(on, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  expect(seen.registered).toEqual([expect.objectContaining({ name: 'solar', tools: ['Bash'], model: 'sonnet' })])
  expect(await $.agent.offer({ agent: 'orbit:solar', description: '', source: 'plugin', provider: { plugin: 'orbit', tier: 'plugin' } } as any)).toEqual({ isOffered: true })

  const r = await $.agent.spawn({ subagentType: 'orbit:solar', prompt: 'Move every high-priority T1 ticket into R2', description: 'Solar task' } as any)
  expect(r.agentId).toBe('solar-1')
  expect(seen.fetches).toEqual(['agent-token'])
  expect(seen.files.get('/data/orbit/solar-agent-sess-1.jwt')).toBe(JWT)

  await $.tool.call({ tool: 'Bash', command: 'node "$SOLAR_SDK/search.mjs" issues', description: 'Finding the issue operations', agentId: 'solar-1' } as any)
  await $.tool.call({ tool: 'Bash', command: 'node --input-type=module <<\'JS\'\nJS', description: 'Reading T1\'s tickets', agentId: 'solar-1' } as any)
  expect(seen.status).toEqual(['☀ Solar · Finding the issue operations', '☀ Solar · Reading T1\'s tickets'])
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: /Solar/ }))?.text).toBe('☀ Solar · Reading T1\'s tickets')
  await band.unmount()

  // The command carries the env and reads the token from the file; the token itself is in no tool input.
  const cmd = seen.bash[1].command as string
  expect(cmd).toMatch(/^export SOLAR_URL='https:\/\/app\.projectsolar\.space' SOLAR_SDK='.*\/sdk' SOLAR_AGENT_TOKEN="\$\(cat '\/data\/orbit\/solar-agent-sess-1\.jwt'\)"; node --input-type=module/)
  for (const b of seen.bash) expect(JSON.stringify(b)).not.toContain(JWT)

  // The main agent's own Bash is untouched.
  await $.tool.call({ tool: 'Bash', command: 'ls' } as any)
  expect(seen.bash.at(-1).command).toBe('ls')
  expect(seen.status).toHaveLength(2)

  // Only the final answer goes back; the status line and band clear, and the token file goes.
  const rep = await $.agent.report({ agentId: 'solar-1', subagentType: 'orbit:solar', provider: { plugin: 'orbit', tier: 'plugin' } as any, status: 'completed', text: 'Moved 9 tickets into R2. Blocked: T1-4.' })
  expect(rep.text).toBe('Moved 9 tickets into R2. Blocked: T1-4.')
  expect(seen.status.at(-1)).toBeUndefined()
  expect(seen.files.size).toBe(0)
  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await after.find({ type: 'Text', text: /Solar ·/ })).toBeUndefined()
  await after.unmount()
})

test('a step more than 10 minutes after the last token gets a fresh one first', async ($, on) => {
  const seen = engine(on, true)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  await $.agent.spawn({ subagentType: 'orbit:solar', prompt: 'x', description: 'x' } as any)
  await $.tool.call({ tool: 'Bash', command: 'true', description: 'a', agentId: 'solar-1' } as any)
  expect(seen.fetches.filter(f => f === 'agent-token')).toHaveLength(1)
  await seen.clock.advance(11 * 60_000)
  await $.tool.call({ tool: 'Bash', command: 'true', description: 'b', agentId: 'solar-1' } as any)
  expect(seen.fetches.filter(f => f === 'agent-token')).toHaveLength(2)
})

test('unpaired: the agent is not offered and a spawn is refused without calling Solar', async ($, on) => {
  const seen = engine(on, false)
  await $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })
  expect(await $.agent.offer({ agent: 'orbit:solar', description: '', source: 'plugin', provider: { plugin: 'orbit', tier: 'plugin' } } as any)).toEqual({ isOffered: false })
  expect(await $.agent.offer({ agent: 'Explore', description: '', source: 'built-in', provider: { plugin: 'engine', tier: 'core' } } as any)).not.toEqual({ isOffered: false })
  const r = await $.agent.spawn({ subagentType: 'orbit:solar', prompt: 'x', description: 'x' } as any)
  expect(r.deny).toMatch(/orbit pair/)
  expect(seen.fetches).toEqual([])
})
