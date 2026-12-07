import { For } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { Cm3Icon } from "./cm3-icon"

const starters = [
  { icon: "magnifying-glass", title: "quietCompanion.trace", prompt: "quietCompanion.tracePrompt" },
  { icon: "code", title: "quietCompanion.build", prompt: "quietCompanion.buildPrompt" },
  { icon: "eye", title: "quietCompanion.review", prompt: "quietCompanion.reviewPrompt" },
] as const

export function Cm3Starters(props: { onSelect: (prompt: string) => void }) {
  const language = useLanguage()
  return (
    <ul class="cm3-starters" aria-label={language.t("quietCompanion.suggestions")}>
      <For each={starters}>
        {(starter) => (
          <li>
            <button type="button" onClick={() => props.onSelect(language.t(starter.prompt))}>
              <Cm3Icon name={starter.icon} />
              {language.t(starter.title)}
            </button>
          </li>
        )}
      </For>
    </ul>
  )
}
