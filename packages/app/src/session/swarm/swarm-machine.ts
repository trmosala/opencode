/** An interrupt that has not settled by then counts as failed, so its button cannot stay busy. */
export const SWARM_STOP_TIMEOUT_MS = 10_000

export type SwarmStopFailure = { readonly reason: "timeout" } | { readonly reason: "error"; readonly message: string }

/**
 * The swarm dashboard: shut or open. Interrupts in flight live in `stopping` by session, with their attempt, and carry
 * on while the dashboard is shut. A failed interrupt stays in `failed` until it is retried or the dashboard closes.
 */
export type SwarmState =
  | {
      readonly status: "closed" | "open"
      readonly issued: number
      readonly stopping: Readonly<Record<string, number>>
      readonly failed: Readonly<Record<string, SwarmStopFailure>>
    }
  | { readonly status: "disposed" }

export type SwarmEvent =
  | { readonly type: "toggled"; readonly open: boolean }
  /** `running`: the member still runs, as the latest server state says. */
  | { readonly type: "stop.requested"; readonly sessionID: string; readonly running: boolean }
  | { readonly type: "stop.settled"; readonly attempt: number; readonly error?: string }
  | { readonly type: "stop.timed-out"; readonly attempt: number }
  | { readonly type: "disposed" }

export type SwarmEffect =
  | { readonly type: "stop.run"; readonly attempt: number; readonly sessionID: string }
  | { readonly type: "timer.start"; readonly attempt: number }
  /** Without `attempt`, cancels every timer. */
  | { readonly type: "timer.cancel"; readonly attempt?: number }

export type SwarmTransition = { readonly state: SwarmState; readonly effects: readonly SwarmEffect[] }

const NO_EFFECTS: readonly SwarmEffect[] = Object.freeze([])

export function createSwarmState(): SwarmState {
  return { status: "closed", issued: 0, stopping: {}, failed: {} }
}

export function transitionSwarm(state: SwarmState, event: SwarmEvent): SwarmTransition {
  if (state.status === "disposed") return unchanged(state)

  if (event.type === "disposed") return { state: { status: "disposed" }, effects: [{ type: "timer.cancel" }] }

  if (event.type === "toggled") {
    if ((state.status === "open") === event.open) return unchanged(state)

    return { state: { ...state, status: event.open ? "open" : "closed", failed: {} }, effects: NO_EFFECTS }
  }

  if (event.type === "stop.requested") {
    if (!event.running || state.stopping[event.sessionID] !== undefined) return unchanged(state)
    const issued = state.issued + 1
    const failed = Object.fromEntries(Object.entries(state.failed).filter(([id]) => id !== event.sessionID))

    return {
      state: { ...state, issued, stopping: { ...state.stopping, [event.sessionID]: issued }, failed },
      effects: [
        { type: "stop.run", attempt: issued, sessionID: event.sessionID },
        { type: "timer.start", attempt: issued },
      ],
    }
  }

  // A result for an attempt no longer in flight (it timed out, or the dashboard moved on) changes nothing.
  const sessionID = Object.keys(state.stopping).find((id) => state.stopping[id] === event.attempt)

  if (sessionID === undefined) return unchanged(state)
  const stopping = Object.fromEntries(Object.entries(state.stopping).filter(([id]) => id !== sessionID))

  const failure: SwarmStopFailure | undefined =
    event.type === "stop.timed-out"
      ? { reason: "timeout" }
      : event.error !== undefined
        ? { reason: "error", message: event.error }
        : undefined

  return {
    state: { ...state, stopping, failed: failure ? { ...state.failed, [sessionID]: failure } : state.failed },
    effects: [{ type: "timer.cancel", attempt: event.attempt }],
  }
}

export function selectSwarmView(state: SwarmState) {
  if (state.status === "disposed") return { open: false, stopping: {}, failed: {} }

  return { open: state.status === "open", stopping: state.stopping, failed: state.failed }
}

function unchanged(state: SwarmState): SwarmTransition {
  return { state, effects: NO_EFFECTS }
}
