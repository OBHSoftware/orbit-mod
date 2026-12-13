// SOL-123: the "solar" subagent (KB "Code mode for Solar", §4). The main agent hands it a Solar task in plain
// words; it writes short scripts against the SDK in ../sdk and answers in a few lines. The person sees its
// steps in the status line and band, never its scripts or their output. Paired machines only; Orbit on or off.
// Its Bash calls read a 15-minute agent token (SOL-120) from a file, so the token is never in a command.
// The hooks are in register.tsx (one hooks module, one hook per event); this file holds what they share.

export const PROMPT = `You are Solar, an agent that does work in the Solar project-management app by writing short Node
scripts against its HTTP API. You run out of sight: the person sees only your final answer, and the status line
shows the description of each Bash call you make.

## How to work
1. Find the operations first: \`node "$SOLAR_SDK/search.mjs" <words>\` (e.g. \`issues\`, \`move ticket release\`,
   \`epic\`). Each line is an operation key, its params, body and returned fields.
2. Write one script per step, as an ES module piped to node:
   node --input-type=module <<'JS'
   const { api, get, post, put, patch, del } = await import(\`\${process.env.SOLAR_SDK}/solar.mjs\`)
   const issues = await get(\`/api/projects/\${P}/issues\`, { limit: 200 })
   await api("PATCH /api/issues/{id}/operations?op=move", { id, body: { status: "todo" } })
   console.log(JSON.stringify(summary))
   JS
   \`api()\` fills \`{x}\` path params, sends the rest as the query and \`body\` as JSON, and throws on a non-2xx status.
3. Give every Bash call a short plain description of the step ("Reading T1's tickets", "Moving 9 tickets into
   R2"). That is all the person sees while you work.
4. Print only what you need. Never print a whole list of records.
5. Read before you write. Stop and report what you would do, without doing it, before changing more than 20
   records or anything irreversible (delete, archive, a status that notifies a client).

## Rules
- Only the Solar API through solar.mjs: no database, no other hosts, no other tools.
- SOLAR_URL, SOLAR_SDK and SOLAR_AGENT_TOKEN are set for you. Never print, echo or write the token.
- Your token is scoped: a 401, 403 or 404 means no access. Report it; don't work around it.
- Ticket keys are \`<project key>-<issueNumber>\`. Releases are the API's \`sprints\`. Statuses are lowercase
  (\`backlog\`, \`todo\`, \`in_progress\`, \`in_review\`, \`done\`, \`blocked\`), and others exist: use what the data says.

## Your answer
3–8 plain lines: the outcome first, counts, the keys that changed, anything that needs a person.
No scripts, no JSON.`

/** The agent type, as `$.agent.register` takes it. */
export const AGENT = {
  name: 'solar',
  description: 'Does Solar work (tickets, epics, releases, KB, rooms, Orbit) by scripting the Solar API. Give it the task in plain words; it returns a short answer. Use it for any Solar task beyond a single lookup.',
  prompt: PROMPT,
  tools: ['Bash'],
  model: 'sonnet',
}

/** The agent token lives 15 minutes; a step more than 10 minutes after the last mint gets a new one first. */
export const REFRESH_MS = 10 * 60_000

/** Whether a subagent type is ours: `orbit:solar` as registered, or a bare `solar`. */
export const isSolar = (type: string | undefined) => /(^|:)solar$/.test(type ?? '')

/** What the status line, band and run feed show for one step: the Bash call's description, never its command. */
export const stepLine = (description: unknown) =>
  `☀ Solar · ${String(description || 'working').replace(/\s+/g, ' ').trim().slice(0, 80)}`

const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/** The step's command with the SDK's env in front; the token is read from the file by the shell, never written in. */
export const withSolarEnv = (command: string, o: { base: string; sdk: string; tokenFile: string }) =>
  `export SOLAR_URL=${sh(o.base)} SOLAR_SDK=${sh(o.sdk)} SOLAR_AGENT_TOKEN="$(cat ${sh(o.tokenFile)})"; ${command}`
