import { makeEventListener } from "@solid-primitives/event-listener"
import { createSignal } from "solid-js"

export function createWindowFocus() {
  if (typeof document === "undefined") return () => true

  const read = () => document.visibilityState === "visible" && document.hasFocus()
  const [focused, setFocused] = createSignal(read())
  const update = () => setFocused(read())
  makeEventListener(window, "focus", update)
  makeEventListener(window, "blur", update)
  makeEventListener(document, "visibilitychange", update)
  return focused
}
