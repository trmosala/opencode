import { app } from "electron"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolveCmAePlugin } from "../../cm-ae"
import log from "electron-log/main.js"
import { CHANNEL } from "../constants"
import { prepareDatabase } from "./cm-database"
import { WPP_PROXY_PORT } from "../wpp-bridge"
import { ensureO1CodeProvider, o1CodeConfigContent } from "../wpp-bridge/proxy/providerConfig.mjs"

export async function cookieMonsterSidecarEnv(state: string, registration: string) {
  await ensureO1CodeProvider().catch((error) => log.warn("CookieMonster provider seed failed", error))
  const plugin = (name: string, packaged: string) =>
    pathToFileURL(
      app.isPackaged ? join(process.resourcesPath, packaged) : dirname(fileURLToPath(import.meta.resolve(name))),
    ).href
  const ae = resolveCmAePlugin({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    version: app.getVersion(),
    warn: (message) => log.warn(message),
  })
  const browser = plugin("@cookiemonster/cm-browser/server", "cm-browser")
  const wpp = plugin("@cookiemonster/cm-v2/wpp-plugin", "cm-v2-wpp")
  const config = JSON.parse(o1CodeConfigContent(browser, ae))
  config.provider.cookiemonster.options.baseURL = `http://127.0.0.1:${WPP_PROXY_PORT}/v1`
  return {
    XDG_STATE_HOME: state,
    CM_SIDECAR_REGISTRATION: registration,
    OPENCODE_DB: await prepareDatabase(CHANNEL),
    OPENCODE_CONFIG_CONTENT:
      process.env.OPENCODE_CONFIG_CONTENT ??
      JSON.stringify({
        ...config,
        plugin: [...config.plugin, wpp],
      }),
  }
}
