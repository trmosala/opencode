import { createEffect, type ParentProps } from "solid-js"
import { Schema } from "effect"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { useTheme } from "@opencode/ui/theme/context"
import { usePlatform } from "@/runtime/platform/platform"
import { useLanguage } from "@/runtime/i18n/language"
import { Persistence } from "@/runtime/persistence/schema"
import { Persist, persisted } from "@/runtime/persistence/storage"
import cookieMonsterBannerLight from "@/assets/cookie-monster-banner-light.svg"
import cookieMonsterBannerDark from "@/assets/cookie-monster-banner-dark.svg"
import releaseFilm from "@/assets/release/cm-2.2.5-features.mp4"
import { WppAuthControl } from "./wpp-auth-control"
import "./cm3-live.css"

export function Cm3Brand(props: { class?: string }) {
  const theme = useTheme()
  const language = useLanguage()
  return (
    <img
      class={props.class}
      alt={language.t("quietCompanion.brand")}
      src={theme.mode() === "dark" ? cookieMonsterBannerDark : cookieMonsterBannerLight}
    />
  )
}

export function Cm3Shell(props: ParentProps) {
  const dialog = useDialog()
  const platform = usePlatform()
  const language = useLanguage()
  const [seen, setSeen, , ready] = persisted(
    Persist.global("cm.release-film"),
    Persistence.struct({
      shown: Schema.Boolean,
    }),
    { shown: false },
  )

  createEffect(() => {
    if (!platform.cookieMonster || !ready() || seen.shown) return
    setSeen("shown", true)
    void dialog.show(() => (
      <Dialog size="large">
        <DialogHeader>
          <DialogTitleGroup title={language.t("cm.featureFilm.title")} />
        </DialogHeader>
        <video controls autoplay playsinline src={releaseFilm} class="w-full" />
      </Dialog>
    ))
  })

  return (
    <section class="cm3-shell min-h-0 flex flex-1 flex-col" data-component="cm3-shell">
      <Cm3Brand class="cm3-shell-logo" />
      {props.children}
      <div class="shrink-0 px-2 pb-1">
        <WppAuthControl />
      </div>
    </section>
  )
}
