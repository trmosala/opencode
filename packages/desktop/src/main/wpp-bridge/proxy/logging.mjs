import { mkdir, writeFile, readdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { MODEL_IDS, RENAMED_MODEL_IDS } from "./modelProfiles.mjs"
import { redact } from "./policy.mjs"

const DEFAULT_LOG_KEEP = 200

// Only generated run-JSON files (ISO-timestamp prefix). Anything else in the dir — and the
// root debug log, which lives outside logDir — is never touched by pruning.
const RUN_LOG_PATTERN = /^\d{4}-\d{2}-\d{2}T.*\.json$/u

export async function writeRunLog(record) {
  if (process.env.O1_CODE_PROXY_LOGS === "0") {
    return null
  }

  const logDir = process.env.O1_CODE_PROXY_LOG_DIR || join(process.cwd(), "logs")
  const fileName = `${new Date().toISOString().replace(/[:.]/g, "-")}-${record.id || "run"}.json`
  const path = join(logDir, fileName)

  await mkdir(logDir, { recursive: true })
  await writeFile(path, `${JSON.stringify(redact(runLogRecord(record)), null, 2)}\n`, "utf8")
  await pruneRunLogs(logDir).catch(() => {})

  return path
}

// Construct the default log independently of upstream payloads. New worker fields, diagnostic
// messages and partial specialist reports must never silently become a second transcript.
export function runLogRecord(record, includePayloads = process.env.O1_CODE_PROXY_LOG_PAYLOADS === "1") {
  if (includePayloads) return record

  const summary = {
    id: record.id,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    responseSource: ["network", "dom"].includes(record.responseSource) ? record.responseSource : null,
    lowFidelity: record.lowFidelity === true,
    prompt: payloadSummary(record.prompt),
    toolRecoveryCount: count(record.toolRecoveryCount),
    completionRecoveryCount: count(record.completionRecoveryCount),
    attempts: counts(record.attempts, [
      "bridgeRuns",
      "witnessedRequests",
      "unwitnessedRuns",
      "preSubmitRetries",
      "toolRecoveries",
      "completionRecoveries",
    ]),
  }

  if (record.request) summary.request = requestSummary(record.request)

  if (record.error) summary.error = failureSummary(record.error)

  const context = record.context

  if (context) {
    summary.context = {
      request: metrics(context.request),
      prompt: metrics(context.prompt),
      input: counts(context.input, ["estimatedTokens", "imageTokens"]),
      messages: counts(context.messages, ["total", "serialized"]),
      tools: { count: count(context.tools?.count), schema: metrics(context.tools?.schema) },
      images: counts(context.images, ["count", "totalBytes"]),
    }
  }

  const sizes = record.responseMetrics

  if (sizes) {
    summary.responseMetrics = {
      rawFinalText: metrics(sizes.rawFinalText),
      assistantContent: metrics(sizes.assistantContent),
      toolCalls: { count: count(sizes.toolCalls?.count), arguments: metrics(sizes.toolCalls?.arguments) },
    }
  }

  const response = record.response

  if (response) {
    summary.response = {
      content: payloadSummary(response.content),
      tool_calls: Array.isArray(response.tool_calls)
        ? response.tool_calls.map((call) => ({ function: { arguments: payloadSummary(call?.function?.arguments) } }))
        : undefined,
      finishReason: ["stop", "length", "tool_calls", "content_filter"].includes(response.finishReason)
        ? response.finishReason
        : undefined,
      usage: counts(response.usage, ["prompt_tokens", "completion_tokens", "total_tokens"]),
    }
  }

  if (record.o1Code) {
    const raw = record.o1Code.response

    summary.o1Code = {
      prompt: payloadSummary(record.o1Code.prompt),
      response: {
        finalText: payloadSummary(raw?.finalText),
        chunks: payloadSummary(raw?.chunks),
        events: payloadSummary(raw?.events),
        unparsed: payloadSummary(raw?.unparsed),
      },
    }
  }

  return summary
}

function requestSummary(request) {
  const messages = Array.isArray(request.messages) ? request.messages : []
  const roles = ["system", "developer", "user", "assistant", "tool", "function"]

  return {
    model: MODEL_IDS.includes(request.model) || RENAMED_MODEL_IDS.has(request.model) ? request.model : null,
    stream: request.stream === true,
    messageCount: messages.length,
    messageRoles: messages.map((message) => (roles.includes(message?.role) ? message.role : "unknown")),
    toolCount: Array.isArray(request.tools) ? request.tools.length : 0,
  }
}

// Unknown codes may carry free-form upstream text, even when they use a familiar prefix.
const FAILURE_CODES = new Set([
  "o1_code_agent_chat_timeout",
  "o1_code_assistant_popover_timeout",
  "o1_code_capture_failure",
  "o1_code_chat_busy",
  "o1_code_client_aborted",
  "o1_code_extension_timeout",
  "o1_code_fresh_chat_failed",
  "o1_code_greeting_not_settled",
  "o1_code_image_attachment_desync",
  "o1_code_incomplete_tool_call",
  "o1_code_project_load_timeout",
  "o1_code_prompt_too_large",
  "o1_code_protocol_incompatible",
  "o1_code_protocol_probe_failed",
  "o1_code_proxy_error",
  "o1_code_proxy_port_conflict",
  "o1_code_recorder_not_armed",
  "o1_code_required_tool_not_called",
  "o1_code_tool_choice_violation",
  "o1_code_submission_unverified",
  "o1_code_task_incomplete",
  "o1_code_thread_desync",
  "o1_code_worker_pool_error",
  "o1_code_wrong_agent",
  "o1_code_wrong_project",
  "wpp_auth_required",
])

function failureSummary(error) {
  const summary = {
    type: FAILURE_CODES.has(error.type) ? error.type : "unknown",
    statusCode: count(error.statusCode),
    retryCount: count(error.retryCount),
  }

  const details = error.diagnostics

  if (!details) return summary

  if (error.type === "o1_code_agent_chat_timeout") {
    const phases = ["waiting-roster", "roster-loading", "roster-ui", "chat-navigation", "verifying-agent"]

    summary.diagnostics = {
      phase: phases.includes(details.phase) ? details.phase : undefined,
      chatClicks: count(details.chatClicks),
    }
  }

  if (error.type === "o1_code_assistant_popover_timeout") {
    summary.diagnostics = {
      phase: details.phase === "assistant-popover" ? details.phase : undefined,
      clickCount: count(details.clickCount),
    }

    for (const key of ["buttonFound", "expanded", "disabled", "unobscured", "iframePresent"]) {
      if (details[key] === true || details[key] === false) summary.diagnostics[key] = details[key]
    }
  }

  return summary
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function counts(value, keys) {
  if (!value) return undefined

  // Unknown evidence is distinct from a witnessed zero.
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, count(value[key]) ?? null]),
  )
}

function metrics(value) {
  return counts(value, ["chars", "estimatedTokens"])
}

function payloadSummary(payload) {
  if (payload == null) return undefined

  if (Array.isArray(payload)) return { omittedByDefault: true, count: payload.length }

  // Text sizes belong in the validated metrics; never inspect arbitrary payload fields here.
  return "[omitted by default; set O1_CODE_PROXY_LOG_PAYLOADS=1 to include]"
}

function logKeep() {
  const configured = Number(process.env.O1_CODE_PROXY_LOG_KEEP)

  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_LOG_KEEP
}

// Best-effort retention: keep the most recent N generated run-JSON files, delete older ones.
async function pruneRunLogs(logDir) {
  const keep = logKeep()
  const entries = (await readdir(logDir)).filter((name) => RUN_LOG_PATTERN.test(name))

  if (entries.length <= keep) {
    return
  }

  entries.sort()
  const stale = entries.slice(0, entries.length - keep)

  await Promise.all(stale.map((name) => unlink(join(logDir, name)).catch(() => {})))
}
