import { createResource, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@opencode/ui/button"
import { Popover } from "@opencode/ui/popover"
import { usePlatform } from "@/runtime/platform/platform"
import { useLanguage } from "@/runtime/i18n/language"
import { showToast } from "@opencode/ui/toast"

export function WppAuthControl(props: { compact?: boolean }) {
  const platform = usePlatform()
  const language = useLanguage()
  const [state, setState] = createStore({ open: false })
  const auth = () => platform.wppAuth
  const [mode, modeActions] = createResource(
    () => state.open && auth(),
    (bridge) => bridge.chatMode(),
  )
  const status = () => auth()?.state().status ?? "unknown"
  const label = () => language.t(`wpp.auth.${status()}`)
  const failed = () => showToast({ title: language.t("common.requestFailed") })

  return (
    <Show when={auth()}>
      <Popover
        open={state.open}
        onOpenChange={(open) => setState("open", open)}
        triggerAs={Button}
        triggerProps={{
          variant: "ghost",
          class: "flex items-center gap-2 px-2 text-xs [app-region:no-drag]",
          "aria-label": language.t("wpp.auth.label", { status: label() }),
        }}
        trigger={
          <>
            <span
              aria-hidden="true"
              class="size-2 shrink-0 rounded-full"
              classList={{
                "bg-icon-success-base": status() === "signed-in",
                "bg-icon-critical-base": status() === "signed-out",
                "bg-icon-warning-base": status() === "checking",
                "bg-icon-weak": status() === "unknown",
              }}
            />
            <span>{language.t("wpp.auth.label", { status: label() })}</span>
          </>
        }
        placement={props.compact ? "bottom-end" : "top-start"}
        class="w-64 max-w-[calc(100vw-32px)]"
      >
        <div class="flex flex-col gap-3" data-component="wpp-auth-controls">
          <p role="status">{language.t("wpp.auth.label", { status: label() })}</p>
          <p class="text-xs text-text-weak">
            <Show keyed when={auth()?.state().checkedAt} fallback={language.t("wpp.auth.notChecked")}>
              {(time) =>
                language.t("wpp.auth.lastChecked", {
                  time: new Intl.DateTimeFormat(language.locale(), { dateStyle: "short", timeStyle: "short" }).format(
                    time,
                  ),
                })
              }
            </Show>
          </p>
          <Button
            onClick={() => {
              void auth()?.toggleLogin().catch(failed)
            }}
          >
            {language.t(auth()?.state().loginVisible ? "wpp.auth.hideLogin" : "wpp.auth.showLogin")}
          </Button>
          <label class="flex gap-2 items-center">
            {language.t("wpp.auth.mode")}
            <select
              value={mode() ?? "assistant"}
              onChange={(event) => {
                const next = event.currentTarget.value === "agent" ? "agent" : "assistant"
                void auth()
                  ?.setChatMode(next)
                  .then((result) => {
                    modeActions.mutate(result.mode)
                    if (result.busy) showToast({ title: language.t("wpp.auth.modeBusy") })
                  })
                  .catch(failed)
              }}
            >
              <option value="assistant">{language.t("wpp.auth.assistant")}</option>
              <option value="agent">{language.t("wpp.auth.agent")}</option>
            </select>
          </label>
          <Button
            disabled={status() === "checking"}
            onClick={() => {
              void auth()?.check().catch(failed)
            }}
          >
            {language.t("wpp.auth.check")}
          </Button>
        </div>
      </Popover>
    </Show>
  )
}
