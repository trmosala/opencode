import { app } from "electron"
import log from "electron-log/main.js"
import { startWppBridge } from "./index"
import { wppAuth, openWppLogin } from "./session"

export function startDesktopWpp() {
  void startWppBridge({
    checkAuth: wppAuth.check,
    openLogin: () => {
      openWppLogin()
    },
  }).catch((error) => log.error("WPP bridge failed to start", error))
  void wppAuth.check()
  if (process.env.WPP_LOGIN === "1") openWppLogin()
  const probe = process.env.WPP_RECORDER_URL
  if (!app.isPackaged && probe) {
    void import("./recorder-prototype")
      .then(({ runRecorderPrototype }) => runRecorderPrototype(probe))
      .then((result) => log.info("WPP recorder probe", { armed: result.armed, frames: result.events.length }))
      .catch((error) => log.error("WPP recorder probe failed", error))
  }
}
