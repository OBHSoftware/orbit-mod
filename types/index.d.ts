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
  active: OrbitRun | null
  done: number
  error: string | null
}

/** A line heard in one of the worker's Solar rooms (T18), newest last. */
export type OrbitRoomLine = { room: string; who: string; text: string; mention: boolean }

declare module 'claude-code' {
  interface PluginState {
    orbit: { view: Shaped<OrbitView>; tick: number; rooms: OrbitRoomLine[] }
  }
}
