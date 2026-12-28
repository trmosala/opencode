import { Popover } from "@kobalte/core/popover"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { Loader } from "@opencode/ui/loader"
import { MenuScroll } from "@opencode/ui/menu-scroll"
import { createOverlayFocus } from "@opencode/ui/context/overlay-focus"
import { SessionProgressIndicatorV2 } from "@opencode/session-ui/v2/session-progress-indicator-v2"
import { Key } from "@solid-primitives/keyed"
import { createMemo, createSignal, Match, onCleanup, Show, Switch, untrack } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { composerLanePlacement, useComposerLaneAlignment } from "@/session/composer/composer-lane"
import { swarmCounts, type SwarmMember, type SwarmStatus } from "./swarm"
import {
  createSwarmState,
  selectSwarmView,
  SWARM_STOP_TIMEOUT_MS,
  transitionSwarm,
  type SwarmEffect,
  type SwarmEvent,
} from "./swarm-machine"
import "./swarm-panel.css"

const STATUS_KEY = {
  running: "session.swarm.status.running",
  succeeded: "session.swarm.status.succeeded",
  failed: "session.swarm.status.failed",
  interrupted: "session.swarm.status.interrupted",
  idle: "session.swarm.status.idle",
} as const satisfies Record<SwarmStatus, string>

// The session's subagents as one capsule in the composer lane, opening a dashboard of every child: who it is, which
// model it runs, how it ended and what it reported, with controls to open it or interrupt it.
export function SessionSwarmPill(props: {
  members: readonly SwarmMember[]
  modelName: (model: NonNullable<SwarmMember["model"]>) => string
  onOpen: (member: SwarmMember) => void
  // Settles when the interrupt was accepted; rejects with the server's error.
  onStop: (member: SwarmMember) => Promise<void>
}) {
  const language = useLanguage()
  const alignment = useComposerLaneAlignment()
  const overlayFocus = createOverlayFocus()
  const [machine, setMachine] = createSignal(createSwarmState())
  const view = createMemo(() => selectSwarmView(machine()))
  const timers = new Map<number, ReturnType<typeof setTimeout>>()
  let trigger: HTMLButtonElement | undefined

  const counts = createMemo(() => swarmCounts(props.members), undefined, {
    equals: (a, b) => a.total === b.total && a.running === b.running && a.failed === b.failed,
  })

  const label = () =>
    language.plural(counts().failed ? "session.swarm.summaryFailed" : "session.swarm.summary", counts().total, {
      running: String(counts().running),
      failed: String(counts().failed),
    })

  const dispatch = (event: SwarmEvent) => {
    const current = untrack(machine)
    const result = transitionSwarm(current, event)

    if (result.state !== current) setMachine(result.state)
    result.effects.forEach(execute)
  }

  const execute = (effect: SwarmEffect) => {
    if (effect.type === "timer.start") {
      timers.set(
        effect.attempt,
        setTimeout(() => dispatch({ type: "stop.timed-out", attempt: effect.attempt }), SWARM_STOP_TIMEOUT_MS),
      )

      return
    }

    if (effect.type === "timer.cancel") {
      if (effect.attempt === undefined) {
        timers.forEach(clearTimeout)
        timers.clear()

        return
      }

      clearTimeout(timers.get(effect.attempt))
      timers.delete(effect.attempt)

      return
    }

    // Read at run time, so the interrupt cancels the jobs the tree runs now.
    const member = untrack(() => props.members.find((item) => item.sessionID === effect.sessionID))

    void Promise.resolve()
      .then(() => (member ? props.onStop(member) : undefined))
      .then(
        () => dispatch({ type: "stop.settled", attempt: effect.attempt }),
        (error) =>
          dispatch({
            type: "stop.settled",
            attempt: effect.attempt,
            error: error instanceof Error ? error.message : String(error),
          }),
      )
  }

  onCleanup(() => dispatch({ type: "disposed" }))

  const stop = (member: SwarmMember) =>
    dispatch({ type: "stop.requested", sessionID: member.sessionID, running: member.status === "running" })

  return (
    <Show when={counts().total > 0}>
      <div data-component="session-swarm-pill" class="flex min-w-0 shrink">
        <Popover
          open={view().open}
          onOpenChange={(open) => {
            overlayFocus.openChanged(open)
            dispatch({ type: "toggled", open })
          }}
          placement={composerLanePlacement(alignment())}
          gutter={8}
        >
          <Popover.Trigger
            ref={trigger}
            as="button"
            type="button"
            data-slot="session-swarm-pill"
            data-composer-pill
            aria-label={label()}
            class="tabular-nums"
          >
            <span data-composer-pill-icon class="flex size-4 shrink-0 items-center justify-center">
              <Show
                when={counts().running > 0}
                fallback={<Icon name={counts().failed ? "circle-x" : "sessions-stack"} />}
              >
                <SessionProgressIndicatorV2 />
              </Show>
            </span>
            <span class="min-w-0 truncate">
              <bdi>{label()}</bdi>
            </span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              data-slot="session-swarm-panel"
              data-composer-pill-panel
              data-floating-overlay
              aria-label={label()}
              onCloseAutoFocus={(event) => overlayFocus.restore(event, trigger)}
            >
              <MenuScroll data-slot="session-swarm-list" class="max-h-[min(420px,60vh)]" viewportClass="p-1">
                <div role="list" class="flex flex-col gap-1">
                  <Key each={props.members} by="sessionID">
                    {(member) => {
                      const id = untrack(() => member().sessionID)
                      const stopping = () => view().stopping[id] !== undefined
                      const failure = () => view().failed[id]

                      return (
                        <div role="listitem" data-slot="session-swarm-row" data-status={member().status}>
                          <div data-slot="session-swarm-row-head">
                            <span class="flex size-4 shrink-0 items-center justify-center">
                              <StatusGlyph status={member().status} />
                            </span>
                            <span data-slot="session-swarm-assignment">
                              <bdi class="font-[530]">
                                {agentName(member().agent, language.t("ui.tool.agent.default"))}
                              </bdi>{" "}
                              <bdi class="text-v2-text-text-muted">{member().title}</bdi>
                            </span>
                            <span data-slot="session-swarm-status" role="status">
                              {language.t(STATUS_KEY[member().status])}
                            </span>
                            <IconButton
                              type="button"
                              size="small"
                              variant="ghost-muted"
                              icon={<Icon name="square-arrow-top-right" />}
                              aria-label={language.t("session.swarm.open")}
                              onClick={() => {
                                dispatch({ type: "toggled", open: false })
                                props.onOpen(member())
                              }}
                            />
                            <Show when={member().status === "running" || stopping()}>
                              <IconButton
                                type="button"
                                size="small"
                                variant="ghost-muted"
                                icon={stopping() ? <Loader /> : <Icon name="close" />}
                                aria-label={language.t(
                                  stopping() ? "session.swarm.interrupting" : "session.running.stop.subagent",
                                )}
                                aria-disabled={stopping() || undefined}
                                aria-busy={stopping() || undefined}
                                onClick={() => stop(member())}
                              />
                            </Show>
                          </div>
                          <div data-slot="session-swarm-meta">
                            <Show when={member().model}>
                              {(model) => (
                                <>
                                  <span dir="auto">
                                    {language.t("session.swarm.configured", { model: props.modelName(model()) })}
                                  </span>
                                  <Show when={model().variant}>{(variant) => <span dir="auto">{variant()}</span>}</Show>
                                </>
                              )}
                            </Show>
                            <Show when={member().jobs.length > 0}>
                              <span class="tabular-nums">
                                {language.plural("session.swarm.jobs", member().jobs.length)}
                              </span>
                            </Show>
                          </div>
                          <Show when={failure()}>
                            {(value) => (
                              <p data-slot="session-swarm-error" role="alert">
                                {(() => {
                                  const current = value()

                                  return current.reason === "timeout"
                                    ? language.t("session.swarm.stop.timeout")
                                    : language.t("session.swarm.stop.failed", { error: current.message })
                                })()}
                              </p>
                            )}
                          </Show>
                          <Show when={member().reportUnloaded}>
                            <div data-slot="session-swarm-meta">{language.t("session.swarm.report.unloaded")}</div>
                          </Show>
                          <Show when={member().report?.evidence?.availability === "none" && !member().report?.text}>
                            <div data-slot="session-swarm-meta">{language.t("session.swarm.report.none")}</div>
                          </Show>
                          <Show when={member().report?.text ? member().report : undefined}>
                            {(report) => (
                              <details data-slot="session-swarm-report" data-state={report().state}>
                                <summary>
                                  <Switch fallback={language.t("session.swarm.report")}>
                                    <Match when={report().evidence?.availability === "partial"}>
                                      <span data-slot="session-swarm-unverified">
                                        {language.t("session.swarm.report.partial")}
                                      </span>
                                    </Match>
                                    <Match when={report().evidence?.availability === "full"}>
                                      {language.t("session.swarm.report.full")}
                                    </Match>
                                    <Match when={report().evidence?.availability === "none"}>
                                      {language.t("session.swarm.report.none")}
                                    </Match>
                                  </Switch>
                                </summary>
                                <div data-slot="session-swarm-report-body" data-scrollable dir="auto">
                                  {report().text}
                                </div>
                                <Show when={report().evidence} keyed>
                                  {(detail) =>
                                    detail.availability !== "none" && (
                                      <div data-slot="session-swarm-source">
                                        <Show when={detail.route} keyed>
                                          {(route) => (
                                            <div dir="auto">
                                              {language.t("session.swarm.report.route", {
                                                agent: route.agent,
                                                model: `${route.model.providerID}/${route.model.id}${route.model.variant ? `#${route.model.variant}` : ""}`,
                                              })}
                                            </div>
                                          )}
                                        </Show>
                                        {language.t("session.swarm.report.source", { id: detail.messageID })}
                                      </div>
                                    )
                                  }
                                </Show>
                              </details>
                            )}
                          </Show>
                        </div>
                      )
                    }}
                  </Key>
                </div>
              </MenuScroll>
            </Popover.Content>
          </Popover.Portal>
        </Popover>
      </div>
    </Show>
  )
}

function agentName(agent: string | undefined, fallback: string) {
  if (!agent) return fallback

  return `${agent[0].toUpperCase()}${agent.slice(1)}`
}

function StatusGlyph(props: { status: SwarmStatus }) {
  return (
    <Switch>
      <Match when={props.status === "running"}>
        <SessionProgressIndicatorV2 class="text-v2-icon-icon-muted" />
      </Match>
      <Match when={props.status === "succeeded"}>
        <Icon name="circle-check" data-slot="session-swarm-glyph" />
      </Match>
      <Match when={props.status === "failed"}>
        <Icon name="circle-x" data-slot="session-swarm-glyph" />
      </Match>
      <Match when={props.status === "interrupted"}>
        <Icon name="circle-ban-sign" data-slot="session-swarm-glyph" />
      </Match>
    </Switch>
  )
}
