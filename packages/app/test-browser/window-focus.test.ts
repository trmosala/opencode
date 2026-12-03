import { expect, spyOn, test } from "bun:test"
import { createEffect, createRoot } from "solid-js"
import { createWindowFocus } from "@/utils/window-focus"

test("tracks focus only while the document is visible", () => {
  const hasFocus = spyOn(document, "hasFocus").mockReturnValue(false)
  const observed: boolean[] = []
  let visibility: DocumentVisibilityState = "visible"
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility })

  const dispose = createRoot((dispose) => {
    const focused = createWindowFocus()
    createEffect(() => observed.push(focused()))
    return dispose
  })

  try {
    expect(observed).toEqual([false])

    hasFocus.mockReturnValue(true)
    window.dispatchEvent(new Event("focus"))
    expect(observed).toEqual([false, true])

    visibility = "hidden"
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new Event("focus"))
    expect(observed).toEqual([false, true, false])

    visibility = "visible"
    document.dispatchEvent(new Event("visibilitychange"))
    expect(observed).toEqual([false, true, false, true])

    hasFocus.mockReturnValue(false)
    window.dispatchEvent(new Event("blur"))
    expect(observed).toEqual([false, true, false, true, false])
  } finally {
    dispose()
    hasFocus.mockRestore()
    Reflect.deleteProperty(document, "visibilityState")
  }
})
