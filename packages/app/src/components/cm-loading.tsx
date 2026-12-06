import { createMemo } from "solid-js"
import spin from "../assets/cm-loading/spin.svg?no-inline"
import bounce from "../assets/cm-loading/bounce.svg?no-inline"
import chompRebuild from "../assets/cm-loading/chomp-rebuild.svg?no-inline"
import pixelRebuild from "../assets/cm-loading/pixel-rebuild.svg?no-inline"
import assemble from "../assets/cm-loading/assemble.svg?no-inline"
import flip3D from "../assets/cm-loading/flip-3d.svg?no-inline"
import still from "../assets/cm-loading/still.svg?no-inline"
import { prefersReducedMotion } from "@opencode/ui/motion"

export const cmLoading = [spin, bounce, chompRebuild, pixelRebuild, assemble, flip3D]

export function CMLoading(props: { class?: string }) {
  const animation = createMemo(() => cmLoading[Math.floor(Math.random() * cmLoading.length)])
  return <img src={prefersReducedMotion() ? still : animation()} class={props.class} alt="" aria-hidden="true" />
}
