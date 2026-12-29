export type OrbitLog = { kind: 'tool' | 'say' | 'solar' | 'note'; text: string }

export type OrbitRun = {
  runId: string
  key: string
  title: string
  startedAt: number
  worktree: string | null
  /** The commit the branch started from; the review diff is taken against it. */
  base: string | null
  steps: number
  status: 'running' | 'blocked'
  prUrl: string | null
  question: string | null
  /** Restricted workers: none → waiting (sent for review) → approved (may push). */
  review: 'none' | 'waiting' | 'approved'
  /** The last few things that happened, newest last, for the pane and band. */
  log: OrbitLog[]
  /** Handed to a background subagent (max_concurrent > 1, SOL-145); false: worked inline in the main conversation. */
  dispatched?: boolean
  /** Unattended and restricted: claimed, but waiting for its owner's Start in Solar. Nothing has been sent to the model. */
  awaitingStart?: boolean
}

export type OrbitView = {
  /** This session is a worker. Off by default: pairing is per machine, switching on is per session. */
  isOn: boolean
  isPaired: boolean
  isOnline: boolean
  isPaused: boolean
  worker: string | null
  queued: number
  startMode: 'restricted' | 'permissive'
  /** Every run this session holds, oldest first (up to the worker's max_concurrent). */
  runs: OrbitRun[]
  done: number
  error: string | null
}

/** A line heard in one of the worker's Solar rooms (T18), newest last. */
export type OrbitRoomLine = { room: string; who: string; text: string; mention: boolean }

declare module 'claude-code' {
  interface PluginState {
    orbit: { view: Shaped<OrbitView>; tick: number; rooms: OrbitRoomLine[]; /** The Solar agent's step while it works (SOL-123). */ solar: string | null }
  }
}
