# Orbit: the Claude Code mod

Orbit makes a Claude Code session a Solar worker. Tickets assigned to the worker in Solar are
picked up by the session, worked in a fresh git worktree, and reported back: progress, blocking
questions both ways, the PR and token usage. It's pull-only: the mod heartbeats every 30s and Solar
never connects to your machine.

## Install

At the prompt of a Claude Code session:

```
/plugin install orbit --marketplace OBHSoftware/orbit-mod
```

Or from a shell: `claude plugin install orbit --marketplace OBHSoftware/orbit-mod`.

Start the session in a clone of the repo the tickets belong to. To point at another Solar, set
`solarUrl` in `/plugin` config (default `https://app.projectsolar.space`).

## Use

Installing it changes nothing on its own: every session stays an ordinary Claude Code session until you
switch Orbit on in it.

1. In Solar, get a pairing code (Orbit → Connect Claude Code, or `POST /api/orbit?op=pairing-code`).
2. In Claude Code: `/orbit pair <code> [name]`. You pair once per machine. The name defaults to the machine's
   hostname. The token is kept in the mod's store, never in the transcript. The session you pair in becomes
   the worker.
3. In any later session you want working tickets: `/orbit on`. `/orbit off` makes it an ordinary session again.
   Only sessions that are on talk to Solar.
4. Assign a ticket to the worker in Solar. Within 30s the session claims it.
   - **restricted** (default): you're asked "Start SOL-12?" first; anything but Start hands it back. When the work
     is committed the agent calls `review` and stops; `git push` and `gh pr create` are blocked until someone
     approves the diff in Solar. "Request changes" goes back to the agent as a message.
   - **permissive**: it starts straight away and pushes without review.
5. The model works it with five tools: `progress`, `ask` (then waits for an answer from Solar), `review`,
   `complete` (PR URL and summary; moves the ticket to review), `release` (hands it back).
6. While it holds a run the mod checks Solar every 3s:
   - messages sent from Solar go into the running turn at its next step;
   - Stop in Solar aborts the current turn;
   - what the agent says and which tools it calls stream to Solar (paths and commands, never file contents,
     with credentials masked).
7. A run survives the session. The mod keeps the run it holds, with any steps Solar hasn't received yet,
   in its store for that folder:
   - after a reload it carries on silently;
   - a new session in the same folder asks "Resume SOL-12?". If you say yes, the agent gets the brief and
     the last few things that happened.

   Solar puts a run back in the worker's queue when no session has checked in for it for 3 minutes. When it
   is claimed again, the existing worktree and its commits are reused.
8. Several at once: with the worker's concurrency limit (Orbit page, 1–5) above 1, the session claims one
   more ticket per check-in until it holds that many. Each gets its own worktree, and the brief tells the session
   to hand it to a background subagent and coordinate. Every tool call and every message from Solar names
   the run by `runId`. With one run held, the tools work without it. With a limit of 1 nothing changes:
   the ticket is worked in the main conversation.

Always, during a run: merging PRs, pushes to main, master or staging, OTA updates, store submits and production deploys are refused.

`/orbit park [key] [reason]` hands a ticket back and pauses (the key picks one when several are held), `/orbit pause` stops new claims,
`/orbit resume` restarts them, `/orbit unpair` forgets the token, and `/orbit` opens the ☀ pane.

## On a server, with nobody at the keyboard

Start the session with `ORBIT_UNATTENDED=1` in its environment. Only a session started that way changes; every other
session on the machine behaves as above. Pair once first, in a session under the same user (`/orbit pair <code>`). Then:

- it is a worker from the start, with no `/orbit on`;
- on a restricted worker "Start SOL-12?" is asked in Solar, in the project's room, with Start and Hand back buttons. Only the
  worker's owner or an org admin can answer it, and nothing reaches the model until they do. Hand back cancels the run, so
  the worker doesn't claim it again; reassign the ticket to queue it again. The open question takes up one of the worker's slots;
- after a restart or reboot, a session started in the same folder takes its runs back without asking, and keeps trying
  until it can reach Solar.

Claude Code's own permission prompts still wait at the terminal, and Solar can't see them. Start the session with
`--permission-mode auto`; with `acceptEdits` it stops at its first shell command. Use a separate, unprivileged user.
Run one unattended session per folder.

## The Solar agent

On a paired machine (Orbit on or off) the mod adds a `solar` subagent. Hand it a Solar task in plain words
("move every high-priority T1 ticket into R2 and tell me what's blocked"); it writes short scripts against the
SDK in `sdk/` and answers in a few lines. The status line and band show each step (`☀ Solar · Reading T1's tickets`),
never the scripts. Each spawn gets a 15-minute agent token in a file under the plugin's data folder, read by its
commands, so the token never appears in a command or the transcript. It stops and asks before more than 20 writes
or anything irreversible.

## Develop

```bash
claude plugin validate .
claude plugin test .
```

## Licence

Apache-2.0. See `LICENSE`. The Solar and Orbit names are not covered by it.
