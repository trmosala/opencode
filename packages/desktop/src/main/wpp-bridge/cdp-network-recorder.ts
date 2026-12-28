import type { WebContents } from "electron"
import { Schema } from "effect"
import { installInRootAndChildTargets } from "./cdp-targets"
import { isWppModelRequest } from "./model-request-filter"
import type { CdpNetworkSummary } from "./capture-verdict"

type CdpRecord = {
  key: string
  requestId: string
  firstSeenAt: number
  updatedAt: number
  url: string
  method: string
  status: number | null
  bytes: number
  finished: boolean
  failed: boolean
  failureText: string | null
  eventSourceMessages: number
  // Diagnostics for recorder_parser_miss: the CDP resource type ("Fetch"/"XHR"/"Document"/…), the
  // response mimeType, the request initiator type, and the kind of target that issued it
  // ("page"/"iframe"/"worker"/"service_worker"/…). Together with pageRecorderRequestSeen these tell
  // whether the page recorder was structurally blind (worker/service_worker), never armed in a
  // patchable frame (iframe/page + recorderSawRequest=false), or saw the request but failed to parse.
  type: string | null
  mimeType: string | null
  initiatorType: string | null
  targetType: string | null
}

const MAX_RECORDS = 100

export type NetworkWitness = {
  summarizeWindow: (sinceMs: number) => CdpNetworkSummary
}

// Electron leaves CDP event parameters untyped. Validate only the metadata the witness reads.
const target = Schema.Struct({ type: Schema.String })

const metadata = Schema.Struct({
  sessionId: Schema.optional(Schema.String),
  targetInfo: Schema.optional(target),
  requestId: Schema.optional(Schema.String),
  request: Schema.optional(Schema.Struct({ url: Schema.String, method: Schema.String })),
  initiator: Schema.optional(target),
  type: Schema.optional(Schema.String),
  response: Schema.optional(Schema.Struct({ status: Schema.Number, mimeType: Schema.optional(Schema.String) })),
  encodedDataLength: Schema.optional(Schema.Number),
  dataLength: Schema.optional(Schema.Number),
  errorText: Schema.optional(Schema.String),
})

const isMetadata = Schema.is(metadata)

// Register Network.enable on the shared target hub. Caller must armTargetAttach after all
// installers are registered so child iframes get the witness before they run.
export async function installNetworkWitness(contents: WebContents): Promise<NetworkWitness> {
  const dbg = contents.debugger
  const reducer = createCdpNetworkReducer()

  dbg.on("message", (_event, method, params, sessionId) => {
    if (method !== "Target.attachedToTarget" && !method.startsWith("Network.")) return

    if (isMetadata(params)) reducer.handle(method, params, sessionId)
  })

  await installInRootAndChildTargets(contents, async (sessionId) => {
    await dbg.sendCommand("Network.enable", {}, sessionId)
  })

  return {
    summarizeWindow: (sinceMs) => reducer.summarizeWindow(sinceMs),
  }
}

export function createCdpNetworkReducer(now = () => Date.now()) {
  const records: CdpRecord[] = []
  // sessionId -> target kind ("page"/"iframe"/"worker"/"service_worker"/…), learned from
  // Target.attachedToTarget. Lets a witnessed request report which target issued it, so a
  // worker-issued model POST (patch unreachable) is distinguishable from an iframe/page miss
  // (patchable but not armed) or a parse miss (recorderSawRequest=true).
  const sessionTargets = new Map<string, string>()

  return {
    handle(method: string, params: typeof metadata.Type, sessionId?: string) {
      if (method === "Target.attachedToTarget") {
        if (params.sessionId && params.targetInfo?.type) sessionTargets.set(params.sessionId, params.targetInfo.type)

        return
      }

      reduceCdpNetworkEvent(records, method, params, now(), sessionId, sessionTargets)

      if (records.length > MAX_RECORDS) records.splice(0, records.length - MAX_RECORDS)
    },
    summarizeWindow(sinceMs: number) {
      return summarizeCdpWindow(records, sinceMs)
    },
    records,
  }
}

export function reduceCdpNetworkEvent(
  records: CdpRecord[],
  method: string,
  value: typeof metadata.Type,
  ts: number,
  sessionId = "",
  sessionTargets?: Map<string, string>,
) {
  if (!value.requestId) return

  const key = `${sessionId || "root"}:${value.requestId}`

  if (method === "Network.requestWillBeSent") {
    const request = value.request

    if (!request || !isWppModelRequest(request)) return

    records.push({
      key,
      requestId: value.requestId,
      firstSeenAt: ts,
      updatedAt: ts,
      url: request.url,
      method: request.method.toUpperCase(),
      status: null,
      bytes: 0,
      finished: false,
      failed: false,
      failureText: null,
      eventSourceMessages: 0,
      type: value.type || null,
      mimeType: null,
      initiatorType: value.initiator?.type || null,
      targetType: sessionTargets?.get(sessionId) ?? (sessionId ? "child" : "page"),
    })

    return
  }

  const record = records.find((candidate) => candidate.key === key)

  if (!record) return

  record.updatedAt = ts

  if (method === "Network.responseReceived") {
    record.status = value.response?.status || record.status

    if (value.response?.mimeType) record.mimeType = value.response.mimeType

    return
  }

  if (method === "Network.dataReceived") {
    record.bytes += value.encodedDataLength ?? value.dataLength ?? 0

    return
  }

  if (method === "Network.eventSourceMessageReceived") {
    record.eventSourceMessages += 1

    return
  }

  if (method === "Network.loadingFinished") {
    record.finished = true
    record.bytes = Math.max(record.bytes, value.encodedDataLength ?? 0)

    return
  }

  if (method === "Network.loadingFailed") {
    record.failed = true
    record.failureText = value.errorText || "Network request failed."
  }
}

export function summarizeCdpWindow(records: CdpRecord[], sinceMs: number): CdpNetworkSummary {
  const relevant = records.filter((record) => record.firstSeenAt >= sinceMs)
  const record = selectPrimaryRecord(relevant)

  return {
    cdpRequestSeen: Boolean(record),
    cdpStatus: record?.status || null,
    cdpBytes: record?.bytes || 0,
    cdpFinished: record?.finished === true,
    cdpFailed: record?.failed === true,
    failureText: record?.failureText || null,
    eventSourceMessages: record?.eventSourceMessages || 0,
    requestCount: Number.isFinite(sinceMs) ? relevant.length : undefined,
    url: record?.url || null,
    method: record?.method || null,
    requestType: record?.type || null,
    mimeType: record?.mimeType || null,
    initiatorType: record?.initiatorType || null,
    targetType: record?.targetType || null,
  }
}

// A WPP turn fires several model-matching POSTs (observed: 4–5), of which the model completion is
// the SSE stream and the rest are short telemetry beacons (small text/plain 204s) — and a beacon is
// usually LAST. Picking .at(-1) therefore described a beacon, not the stream: cdpBytes/cdpMimeType
// pointed at the wrong request, and a completion that FAILED could be masked by a beacon that
// finished (misclassifying wpp_request_failed as recorder_parser_miss). Select the request that
// represents the model response instead: a failed one first (so a real failure surfaces over a
// finished beacon), then the stream (SSE mime / eventSource frames), then the byte-heaviest.
function selectPrimaryRecord(relevant: CdpRecord[]): CdpRecord | undefined {
  if (relevant.length === 0) return undefined
  const stream = relevant.filter(isStreamLikeRecord)
  const pool = stream.length > 0 ? stream : relevant
  const failed = pool.filter((record) => record.failed)

  if (failed.length > 0) return failed.at(-1)

  return pool.reduce((best, record) => (record.bytes >= best.bytes ? record : best))
}

function isStreamLikeRecord(record: CdpRecord): boolean {
  return (
    String(record.mimeType || "")
      .toLowerCase()
      .includes("event-stream") || record.eventSourceMessages > 0
  )
}
