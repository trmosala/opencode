import {
  createContext,
  createEffect,
  createSignal,
  type Accessor,
  Show,
  Suspense,
  useContext,
  type Component,
  type ParentProps,
} from "solid-js"
import { useLocation } from "@solidjs/router"
import { Schema } from "effect"
import { Persistence } from "@/runtime/persistence/schema"
import { Persist, persisted } from "@/runtime/persistence/storage"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { ResizeHandle } from "@opencode/ui/resize-handle"
import { IconButton } from "@opencode/ui/icon-button"
import { useLanguage } from "@/runtime/i18n/language"
import "./split-workspace.css"

const mime = "application/x-cookiemonster-chat"
const Split = createContext<{
  href: Accessor<string | undefined>
  fraction: Accessor<number>
  resize(fraction: number): void
  open(href: string): void
  close(): void
  drag(event: DragEvent, href: string): void
}>()
export const useCmSplit = () => useContext(Split)

const valid = (value: string) => /^\/server\/[^/]+\/session\/[^/?#]+$/.test(value)

export function SplitProvider(props: ParentProps) {
  const location = useLocation()
  const [state, setState, , ready] = persisted(
    Persist.window("chat-split"),
    Persistence.struct({
      href: Schema.String,
      fraction: Schema.Number,
    }),
    { href: "", fraction: 0.5 },
  )
  const href = () => (ready() && valid(state.href) ? state.href : undefined)
  const open = (value: string) => {
    if (ready() && valid(value) && value !== location.pathname) setState("href", value)
  }
  const close = () => setState("href", "")
  createEffect(() => {
    if (href() === location.pathname) close()
  })
  return (
    <Split.Provider
      value={{
        href,
        open,
        close,
        fraction: () => state.fraction,
        resize: (fraction) => setState("fraction", fraction),
        drag: (event, route) => {
          if (!valid(route) || !event.dataTransfer) return
          event.dataTransfer.effectAllowed = "copy"
          event.dataTransfer.setData(mime, route)
        },
      }}
    >
      {props.children}
    </Split.Provider>
  )
}

export function SplitWorkspace(props: ParentProps<{ secondary: Component<{ href: string }> }>) {
  const split = useCmSplit()
  const language = useLanguage()
  const [width, setWidth] = createSignal(0)
  const [over, setOver] = createSignal(false)
  const [focused, setFocused] = createSignal("primary")
  let root!: HTMLDivElement
  createResizeObserver(
    () => root,
    (rect) => setWidth(rect.width),
  )
  const wide = () => width() >= 720
  const size = () => Math.max(360, Math.min(width() - 360, width() * (split?.fraction() ?? 0.5)))
  const target = (event: DragEvent) =>
    wide() &&
    !!event.dataTransfer?.types.includes(mime) &&
    event.clientX > root.getBoundingClientRect().right - Math.min(240, width() / 3)
  const close = () => {
    split?.close()
    setFocused("primary")
  }
  return (
    <div
      ref={root}
      class="cm-chat-workspace"
      onDragOver={(event) => {
        setOver(target(event))
        if (!target(event)) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node) || !root.contains(event.relatedTarget)) setOver(false)
      }}
      onDrop={(event) => {
        setOver(false)
        if (!target(event)) return
        event.preventDefault()
        split?.open(event.dataTransfer?.getData(mime) ?? "")
      }}
    >
      <div
        class="cm-chat-pane"
        style={{ width: wide() && split?.href() ? `${size()}px` : "100%" }}
        data-chat-pane="primary"
        data-focused={focused() === "primary"}
        onFocusIn={() => setFocused("primary")}
        onPointerDown={() => setFocused("primary")}
      >
        {props.children}
      </div>
      <Show when={wide() && split?.href()} keyed>
        {(route) => (
          <>
            <div class="cm-chat-divider">
              <ResizeHandle
                direction="horizontal"
                min={360}
                max={width() - 360}
                size={size()}
                onResize={(next) => split?.resize(next / width())}
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label={language.t("chat.split.resize")}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                  event.preventDefault()
                  split?.resize((size() + (event.key === "ArrowRight" ? 16 : -16)) / width())
                }}
              />
            </div>
            <div
              class="cm-chat-pane cm-chat-secondary"
              data-chat-pane="secondary"
              data-focused={focused() === "secondary"}
              onFocusIn={() => setFocused("secondary")}
              onPointerDown={() => setFocused("secondary")}
            >
              <div class="cm-chat-controls">
                <span>{language.t("chat.split.second")}</span>
                <IconButton
                  icon="close"
                  size="small"
                  variant="ghost"
                  onClick={close}
                  aria-label={language.t("chat.split.close")}
                />
              </div>
              <Suspense>
                <props.secondary href={route} />
              </Suspense>
            </div>
          </>
        )}
      </Show>
      <Show when={over()}>
        <div class="cm-chat-drop">{language.t("chat.split.drop")}</div>
      </Show>
    </div>
  )
}
