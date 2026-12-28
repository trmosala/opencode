import { describe, expect, test } from "bun:test"
import {
  createSwarmState,
  selectSwarmView,
  transitionSwarm,
  type SwarmEffect,
  type SwarmEvent,
  type SwarmState,
} from "./swarm-machine"

function replay(events: readonly SwarmEvent[], state: SwarmState = createSwarmState()) {
  const effects: SwarmEffect[] = []

  const final = events.reduce((current, event) => {
    const result = transitionSwarm(current, event)
    effects.push(...result.effects)

    return result.state
  }, state)

  return { state: final, effects }
}

describe("swarm machine", () => {
  test("an interrupt claims its attempt at once, so a second press does not send another", () => {
    const first = transitionSwarm(createSwarmState(), { type: "stop.requested", sessionID: "ses_a", running: true })

    expect(first.effects).toEqual([
      { type: "stop.run", attempt: 1, sessionID: "ses_a" },
      { type: "timer.start", attempt: 1 },
    ])
    expect(selectSwarmView(first.state).stopping).toEqual({ ses_a: 1 })

    const again = transitionSwarm(first.state, { type: "stop.requested", sessionID: "ses_a", running: true })

    expect(again.state).toBe(first.state)
    expect(again.effects).toEqual([])
  })

  test("a member that already ended is not interrupted", () => {
    const state = createSwarmState()

    expect(transitionSwarm(state, { type: "stop.requested", sessionID: "ses_a", running: false }).state).toBe(state)
  })

  test("each exit settles the attempt", () => {
    const start: SwarmEvent = { type: "stop.requested", sessionID: "ses_a", running: true }

    const succeeded = replay([start, { type: "stop.settled", attempt: 1 }])
    expect(selectSwarmView(succeeded.state)).toMatchObject({ stopping: {}, failed: {} })

    const failed = replay([start, { type: "stop.settled", attempt: 1, error: "boom" }])
    expect(selectSwarmView(failed.state)).toMatchObject({
      stopping: {},
      failed: { ses_a: { reason: "error", message: "boom" } },
    })

    const timedOut = replay([start, { type: "stop.timed-out", attempt: 1 }])
    expect(selectSwarmView(timedOut.state)).toMatchObject({ stopping: {}, failed: { ses_a: { reason: "timeout" } } })
    expect(timedOut.effects.at(-1)).toEqual({ type: "timer.cancel", attempt: 1 })
  })

  test("a result that lands after its timeout changes nothing", () => {
    const timedOut = replay([
      { type: "stop.requested", sessionID: "ses_a", running: true },
      { type: "stop.timed-out", attempt: 1 },
    ])

    expect(transitionSwarm(timedOut.state, { type: "stop.settled", attempt: 1 }).state).toBe(timedOut.state)
  })

  test("retrying one member preserves the other failure and ignores the old attempt", () => {
    const failed = replay([
      { type: "toggled", open: true },
      { type: "stop.requested", sessionID: "ses_a", running: true },
      { type: "stop.requested", sessionID: "ses_b", running: true },
      { type: "stop.settled", attempt: 2, error: "boom" },
      { type: "stop.timed-out", attempt: 1 },
    ])

    expect(transitionSwarm(failed.state, { type: "toggled", open: true }).state).toBe(failed.state)
    const retry = transitionSwarm(failed.state, { type: "stop.requested", sessionID: "ses_a", running: true })
    expect(selectSwarmView(retry.state)).toEqual({
      open: true,
      stopping: { ses_a: 3 },
      failed: { ses_b: { reason: "error", message: "boom" } },
    })
    expect(transitionSwarm(retry.state, { type: "stop.settled", attempt: 1 }).state).toBe(retry.state)
  })

  test("closing keeps interrupts in flight and drops shown failures", () => {
    const closed = replay([
      { type: "toggled", open: true },
      { type: "stop.requested", sessionID: "ses_a", running: true },
      { type: "stop.requested", sessionID: "ses_b", running: true },
      { type: "stop.settled", attempt: 2, error: "boom" },
      { type: "toggled", open: false },
    ])

    expect(selectSwarmView(closed.state)).toEqual({ open: false, stopping: { ses_a: 1 }, failed: {} })
  })

  test("disposing cancels every timer and ignores later results", () => {
    const disposed = replay([{ type: "stop.requested", sessionID: "ses_a", running: true }, { type: "disposed" }])

    expect(disposed.effects.at(-1)).toEqual({ type: "timer.cancel" })
    expect(transitionSwarm(disposed.state, { type: "stop.settled", attempt: 1 }).state).toBe(disposed.state)
  })
})
