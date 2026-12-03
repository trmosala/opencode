import { describe, expect, test } from "bun:test"
import { isAbortError } from "./bootstrap"

describe("isAbortError", () => {
  test("matches runtime abort and cancellation errors", () => {
    expect(isAbortError(new DOMException("The operation was aborted.", "AbortError"))).toBe(true)
    expect(isAbortError({ name: "CancelledError" })).toBe(true)
    expect(isAbortError(new Error("signal is aborted without reason"))).toBe(true)
    expect(isAbortError(new Error("This operation was aborted"))).toBe(true)
    expect(isAbortError(new Error("fetch failed", { cause: new DOMException("Aborted", "AbortError") }))).toBe(true)
  })

  test("keeps real errors that merely mention aborting", () => {
    expect(isAbortError(new Error("Provider load aborted: invalid config"))).toBe(false)
    expect(isAbortError(new Error("Network error"))).toBe(false)
    expect(isAbortError(undefined)).toBe(false)
    expect(isAbortError("aborted")).toBe(false)
  })
})
