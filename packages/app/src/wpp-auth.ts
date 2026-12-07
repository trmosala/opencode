import type { Accessor } from "solid-js"

export type WppAuthStatus = "unknown" | "checking" | "signed-in" | "signed-out"

export type WppAuthState = {
  status: WppAuthStatus
  checkedAt: number | null
  loginVisible: boolean
}

export type WppChatMode = "assistant" | "agent"

export type WppAuthPlatform = {
  chatMode: () => Promise<WppChatMode>
  setChatMode: (mode: WppChatMode) => Promise<{ mode: WppChatMode; busy: boolean }>
  state: Accessor<WppAuthState>
  check: () => Promise<WppAuthState>
  toggleLogin: () => Promise<void>
}
