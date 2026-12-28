import {
  serializeChatCompletionRequest,
  serializeIncompleteTaskContinuationRequest,
  serializeToolRecoveryRequest,
  serializableMessagesForRequest,
} from "./messageSerializer.mjs"
import { CM_TASK_COMPLETE_PROTOCOL } from "./protocol.mjs"
import {
  acquireThreadTurn,
  decideThreadMode,
  commitThread,
  resetThread,
  threadContinuityEnabled,
  threadContextUsage,
} from "./sessionThreads.mjs"
import { extensionBridge } from "./extensionBridge.mjs"
import { chooseAssistantResponse } from "./toolCallNormalizer.mjs"
import { StreamGate } from "./streamGate.mjs"
import {
  createChatCompletionResponse,
  openChatCompletionStream,
  writeChatCompletionBody,
  writeChatCompletionError,
  writeChatCompletionStream,
  streamChunkBase,
  writeContentBody,
  writeContentDelta,
  writeReasoningDelta,
  writeReasoningBody,
  writeToolCallChunks,
  finishChatCompletion,
} from "./streamAdapter.mjs"
import { writeRunLog } from "./logging.mjs"
import { redact } from "./policy.mjs"
import { collectImageInputs } from "./imageInputs.mjs"
import { buildContextMetrics, buildResponseMetrics } from "./contextMetrics.mjs"
import { estimateTokens } from "./tokenEstimate.mjs"
import { resolveUsage } from "./usage.mjs"
import { canonicalModelId, DEFAULT_MODEL_ID, MODEL_IDS, resolveRequestModelProfile } from "./modelProfiles.mjs"
// Must stay above O1_CODE_CONTEXT_LIMIT's usable window in chars plus serialization overhead (providerConfig.mjs).
const DEFAULT_MAX_PROMPT_CHARS = 850000
const STREAM_KEEP_ALIVE_MS = 10000

// Stable anchors from OpenCode's compaction prompt (both V1 and @opencode/core@2.2.5):
// - V1 uses "Output exactly the Markdown structure shown inside" + "Do not mention the summary process".
// - 2.2.5 uses "You MUST use this format for your response" / "Do not include the <template> tags" +
//   "Do not mention the summary process" (and forwards `tools` for prompt-cache reuse!).
// - 2.2.5 also sends a template-nudge retry if the first compaction summary missed the headings.
const COMPACTION_PROMPT_ANCHORS_V1 = [
  "Output exactly the Markdown structure shown inside",
  "Do not mention the summary process",
]
const COMPACTION_PROMPT_ANCHORS_V2_CORE = "Do not mention the summary process"
const COMPACTION_PROMPT_ANCHORS_V2_MARKERS = [
  "You MUST use this format for your response",
  "Do not include the <template> tags",
  "Do not continue the task or call tools.",
]
const COMPACTION_NUDGE_ANCHORS = [
  "The previous response did not fill in the required summary template",
  "Return the summary as text using the exact section headings from the template",
]
const SUMMARY_SYSTEM_ANCHOR = "Summarize what was done in this conversation. Write like a pull request description."

function maxPromptChars() {
  const configured = Number(process.env.O1_CODE_MAX_PROMPT_CHARS)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_PROMPT_CHARS
}

function promptTooLargeMessage(prompt) {
  return (
    `Serialized prompt is ${prompt.length} chars, over the ${maxPromptChars()} char cap ` +
    "(O1_CODE_MAX_PROMPT_CHARS). Reduce the conversation/context or raise the cap."
  )
}

// V2's model-request.ts shares cache affinity across children and forks. Only the actual
// session owns the WPP tab, transcript mirror and turn lock. Retain the legacy aliases for V1.
function sessionIdFromHeaders(headers = {}) {
  for (const name of ["x-opencode-session-id", "x-session-affinity", "x-opencode-session", "x-session-id"]) {
    const value = headers[name]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return ""
}

// Children use a shorter idle TTL. V2 sends both names, older clients only the second.
function hasParentSession(headers = {}) {
  return [headers["x-opencode-parent-session-id"], headers["x-parent-session-id"]].some(
    (value) => typeof value === "string" && value.trim().length > 0,
  )
}

// Image attachments come only from the latest user turn (see handleChatCompletions).
function latestUserMessages(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      return [messages[index]]
    }
  }

  return []
}

export function listModels() {
  return {
    object: "list",
    data: MODEL_IDS.map((id) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "cookiemonster",
    })),
  }
}

// On the final step Core keeps the tool definitions for prefix caching but forbids calling them.
// WPP has no tool_choice field, so constrain the envelope before computing thread continuity.
function constrainTools(body) {
  const choice = body.tool_choice
  if (choice === "none") return { ...body, tools: [] }
  if (!requiresCall(body)) return body
  const tools = Array.isArray(body.tools) ? body.tools : []
  const name = choice.function?.name
  const allowed = choice === "required" ? tools : tools.filter((tool) => name && (tool.function || tool).name === name)
  if (!allowed.length) {
    const error = new Error("No declared tool matches the required tool choice.")
    error.statusCode = 400
    error.type = "invalid_request_error"
    throw error
  }
  return {
    ...body,
    tools: allowed,
    messages: [...body.messages, { role: "system", content: "This response must call a listed tool." }],
  }
}

export async function handleChatCompletions(request, response, input, { bridge = extensionBridge, signal } = {}) {
  const id = `chatcmpl_${crypto.randomUUID().replace(/-/g, "")}`
  const created = Math.floor(Date.now() / 1000)
  const model = input.model || DEFAULT_MODEL_ID
  // A recorded session selection must match its runtime route. Only standalone diagnostic
  // requests may override the route or rely on the legacy unknown-model fallback.
  const session = hasParentSession(request.headers) || request.headers?.["x-opencode-session-id"]
  const selected = canonicalModelId(input.model)
  const override = canonicalModelId(input.o1_code_model)

  if (session && (!MODEL_IDS.includes(selected) || (override && override !== selected))) {
    const error = new Error(`Unknown or conflicting session model: ${input.model}`)
    error.statusCode = 400
    error.type = "invalid_model"
    throw error
  }

  const profile = resolveRequestModelProfile(session ? { ...input, o1_code_model: undefined } : input)
  const startedAt = new Date().toISOString()
  const target = input.o1_code_target || "coding-agent"

  response.setHeader("x-o1-code-proxy-run-id", id)

  if (isTitleGenerationRequest(input)) {
    const prompt = serializeChatCompletionRequest(input, { purpose: "title" })
    const message = {
      content: generateLocalTitle(input),
      tool_calls: undefined,
      finish_reason: "stop",
    }
    const usage = resolveUsage({
      promptTokens: estimateTokens(prompt),
      completionText: message.content,
    }).usage

    if (input.stream) {
      await writeChatCompletionStream(response, {
        id,
        model,
        created,
        content: message.content,
        tool_calls: undefined,
        finishReason: "stop",
        usage,
        includeUsage: shouldIncludeStreamUsage(input),
      })
      return
    }

    writeJson(
      response,
      200,
      createChatCompletionResponse({
        id,
        model,
        created,
        message,
        finishReason: "stop",
        usage,
      }),
    )
    return
  }

  const isCompaction = isCompactionRequest(input)
  const isSummary = !isCompaction && isSummaryRequest(input)
  const body = isCompaction || isSummary ? input : constrainTools(input)
  const hasTools = !isCompaction && !isSummary && Array.isArray(body.tools) && body.tools.length > 0
  const serializableMessages = serializableMessagesForRequest(body)

  // Route the model and effort to their validated WPP agent. An explicit o1_code_model still
  // overrides the mapping for diagnostics and custom deployments.
  const agentName = profile.agentName
  const commentaryPhase = profile.commentaryPhase === true
  // Pin client+runtime+session+agent to one WPP worker so its thread holds context across turns.
  // A separate backend or a mid-session model switch starts its own WPP conversation.
  // Compaction and background summary turns are one-shot summarizations: route them to an unpinned
  // worker (sessionKey "") so they never New-Chat and wipe the live thread, and serialize fresh.
  const sessionId = sessionIdFromHeaders(request.headers)
  const client = request.headers["x-opencode-client"]
  const runtimeId = request.headers["x-opencode-runtime-id"]
  // Never adopt another backend's WPP conversation when a saved session is resumed.
  // Older clients without an ownership identity replay fresh on an unpinned worker.
  const identified = typeof client === "string" && client.trim() && typeof runtimeId === "string" && runtimeId.trim()
  const sessionKey =
    isCompaction || isSummary || !sessionId || !identified
      ? ""
      : JSON.stringify([client.trim(), runtimeId.trim(), sessionId, agentName])
  const releaseThreadTurn = await acquireThreadTurn(sessionKey)
  try {
    // Sub-agent turns are still pinned (so the sub-agent keeps thread continuity across its own run)
    // but the pool reaps their tabs sooner — they never resume once the sub-agent returns.
    const subagent = Boolean(sessionKey) && hasParentSession(request.headers)
    const continuity = Boolean(sessionKey) && threadContinuityEnabled()
    // "continue" forwards only the new turn into the live thread; "fresh" replays the whole transcript
    // into a New Chat (first turn, prefix mismatch from a retry/edit/compaction, or a dead tab).
    const thread = continuity
      ? decideThreadMode(sessionKey, body, bridge.hasSession(sessionKey))
      : { mode: "fresh", sinceIndex: 0 }
    const continueThread = thread.mode === "continue"
    let retainedContext = continueThread ? threadContextUsage(sessionKey) : undefined
    // Background summaries travel as `compaction`: WPP_AGENT_SYSTEM_PROMPT.md defines only chat,
    // compaction, and title, and compaction already means "return only the summary, no tools".
    const purpose = isCompaction || isSummary ? "compaction" : "chat"
    let prompt = serializeChatCompletionRequest(body, { purpose, sinceIndex: thread.sinceIndex })
    // The full conversation is replayed, but images are only attached for the
    // latest user turn — earlier images remain text placeholders in the serialized history.
    const images = collectImageInputs(latestUserMessages(body))
    let context = buildContextMetrics(body, { prompt, serializableMessages, images })

    if (prompt.length > maxPromptChars()) {
      const logPath = await writeRunLog({
        id,
        startedAt,
        finishedAt: new Date().toISOString(),
        request: redact(body),
        prompt: `${prompt.slice(0, 2000)}…[truncated for log]`,
        context,
        images: imageLogSummary(images),
        error: {
          message: promptTooLargeMessage(prompt),
          type: "o1_code_prompt_too_large",
          statusCode: 413,
        },
      })

      if (logPath) {
        response.setHeader("x-o1-code-proxy-log", logPath)
      }

      writeJson(response, 413, {
        error: {
          message: promptTooLargeMessage(prompt),
          type: "o1_code_prompt_too_large",
          // OpenCode's standard overflow code makes V1 and V2 auto-compact and retry instead of surfacing the cap.
          code: "context_length_exceeded",
          promptChars: prompt.length,
          maxPromptChars: maxPromptChars(),
          estimatedTokens: context.input.estimatedTokens,
          log: logPath || undefined,
          run_id: id,
        },
      })
      return
    }

    const streamBase = streamChunkBase({ id, model, created })
    // Live streaming is gated off for compaction: its summary must be sanitized as a whole
    // (sanitizeCompactionSummary) before any text is emitted, so we never stream it incrementally.
    // Tool-bearing turns stream through a one-sentence quarantine. Completed safe sentences flow
    // live, while the current sentence remains reversible until the final response is checked for a
    // required tool call. Raw tool-call XML/JSON remains suppressed by StreamGate.
    let streamSession = body.stream && !isCompaction ? createStreamSession({ sentenceQuarantine: hasTools }) : null
    // Phase-capable GPT tool turns stay buffered until their final shape proves that a progress
    // preamble and tool call belong to the same assistant response. Preserve the established live
    // progress path for profiles that do not opt into commentary-phase recovery.
    let streamProgressEnabled = Boolean(streamSession) && (!hasTools || !commentaryPhase)
    let streamedReasoning = ""
    let retryReasoningPending = false
    let finalTurnContinued = continueThread

    const bridgeOptionsFor = (runContinueThread, attempt) => ({
      runId: id,
      timeoutMs: body.o1_code_timeout_ms,
      target,
      url: body.o1_code_url,
      model: agentName,
      sessionKey,
      subagent,
      continueThread: runContinueThread,
      images,
      signal,
      // React to live progress frames by streaming reasoning and prose deltas as they land. The
      // bridge owns the subscription lifecycle (subscribe on enqueue, unsubscribe when the job
      // settles), so a late frame can't interleave a stray delta after the turn is done.
      onProgress:
        streamSession && streamProgressEnabled
          ? (frame) => {
              if (typeof frame.finalThinking === "string" && frame.finalThinking) {
                const samePrefix = frame.finalThinking.startsWith(streamedReasoning)
                const growingPrefix = streamedReasoning.startsWith(frame.finalThinking)
                if (samePrefix && frame.finalThinking.length > streamedReasoning.length) {
                  const reasoningDelta = frame.finalThinking.slice(streamedReasoning.length)
                  // Reasoning-only frames never mark the attempt as streamed: no answer prose has reached
                  // the client yet, so a capture failure before the answer keeps its one fresh replay.
                  streamedReasoning = frame.finalThinking
                  retryReasoningPending = false
                  writeReasoningDelta(response, streamBase, reasoningDelta)
                } else if (retryReasoningPending && !samePrefix && !growingPrefix) {
                  // Fresh replay opened a new WPP thread whose thoughts diverged from the discarded
                  // attempt; separate cleanly instead of silently dropping attempt 2's reasoning.
                  streamedReasoning = frame.finalThinking
                  retryReasoningPending = false
                  writeReasoningDelta(response, streamBase, `\n\n${frame.finalThinking}`)
                }
              }
              const live = typeof frame.finalText === "string" ? splitThinking(frame.finalText) : undefined
              if (live?.pending) return
              const { delta } = streamSession.update(live?.content ?? frame.finalText)
              if (!delta) return
              attempt.streamed = true
              writeContentDelta(response, streamBase, delta)
            }
          : undefined,
    })
    const resolveRunUsage = (run, completionText = run.response?.finalText || "") =>
      resolveUsage({
        measurement: run.response?.usage
          ? {
              ...run.response.usage,
              ...(run.response.usageObservation ? { observation: run.response.usageObservation } : {}),
            }
          : undefined,
        promptTokens: context.input.estimatedTokens,
        completionText,
        retainedContextTokens: retainedContext?.totalTokens,
        continued: finalTurnContinued,
      })
    // Count each worker window once, even when the same capture is mirrored on response and extension.
    const attempts = {
      bridgeRuns: 0,
      // Sum only observed counts. Without any observation, even zero would be a guess.
      witnessedRequests: null,
      unwitnessedRuns: 0,
    }
    let retryCount = 0
    let toolRecoveryCount = 0
    let completionRecoveryCount = 0
    const attemptSummary = () => ({
      ...attempts,
      preSubmitRetries: retryCount,
      toolRecoveries: toolRecoveryCount,
      completionRecoveries: completionRecoveryCount,
    })
    const recordCapture = (capture, preSubmit = false) => {
      const count = capture?.cdpRequestCount
      if (Number.isSafeInteger(count) && count >= 0)
        attempts.witnessedRequests = (attempts.witnessedRequests ?? 0) + count
      else if (!preSubmit) attempts.unwitnessedRuns++
    }
    const runBridgeTurn = async (runPrompt, runContinueThread) => {
      // A fresh replay replaces the physical thread, including any intermediate recovery context.
      if (!runContinueThread) retainedContext = undefined
      const attempt = { streamed: false }
      attempts.bridgeRuns++
      try {
        const run = bridge.run(runPrompt, bridgeOptionsFor(runContinueThread, attempt))
        const result = await (body.stream ? waitForBridgeWithKeepAlive(run, response) : run)
        recordCapture(result.response?.capture ?? result.extension?.capture)
        finalTurnContinued = runContinueThread
        return result
      } catch (error) {
        recordCapture(error?.capture ?? error?.diagnostics?.capture, FRESH_REPLAY_RETRY_TYPES.has(error?.type))
        if (error && typeof error === "object" && error.attemptStreamed === undefined) {
          error.attemptStreamed = attempt.streamed
        }
        throw error
      }
    }
    const freshRetryPrompt = (toolRecovery = false) => {
      const value = toolRecovery
        ? serializeToolRecoveryRequest(body, { purpose })
        : serializeChatCompletionRequest(body, { purpose, sinceIndex: 0 })
      if (value.length <= maxPromptChars()) return value
      const error = new Error(promptTooLargeMessage(value))
      error.statusCode = 413
      error.type = "o1_code_prompt_too_large"
      error.code = "context_length_exceeded"
      throw error
    }
    let o1CodeRun
    const validationFailure = (run) => {
      if (purpose === "chat" && (body.tool_choice === "none" || requiresCall(body))) {
        const calls = bridgeMessage(run).tool_calls
        if (calls?.some((call) => !body.tools.some((tool) => (tool.function || tool).name === call.function.name))) {
          const error = new Error("The WPP agent returned a tool call prohibited by the request.")
          error.statusCode = 502
          error.type = "o1_code_tool_choice_violation"
          throw error
        }
        if (calls?.length || body.tool_choice === "none") return
      }
      if (shouldRecoverMissingRequiredToolCall(body, run, { isCompaction })) return requiredToolNotCalledError
      if (shouldRecoverIncompleteTask(body, run, { isCompaction })) return taskIncompleteError
    }
    const validateBridgeRun = async (run) => {
      const failure = validationFailure(run)
      if (!failure) return run
      // Both checks share one repair, including when a pre-submit failure forced a fresh replay.
      if (toolRecoveryCount || completionRecoveryCount) throw failure()
      const tool = failure === requiredToolNotCalledError
      const resume = !tool && continuity
      if (tool) {
        toolRecoveryCount = 1
        if (continuity) resetThread(sessionKey)
      } else {
        completionRecoveryCount = 1
        if (resume) retainedContext = resolveRunUsage(run).context
      }
      // The discarded answer owns the stream cursor. Finalize the repair separately.
      streamProgressEnabled = false
      retryReasoningPending = streamedReasoning.length > 0
      prompt = resume ? serializeIncompleteTaskContinuationRequest(body, { purpose }) : freshRetryPrompt(tool)
      context = buildContextMetrics(body, { prompt, serializableMessages, images })
      const recovered = await runBridgeTurn(prompt, resume)
      const invalid = validationFailure(recovered)
      if (invalid) throw invalid()
      return recovered
    }

    if (body.stream) {
      openChatCompletionStream(response, { id, model, created })

      try {
        o1CodeRun = await validateBridgeRun(await runBridgeTurn(prompt, continueThread))
      } catch (error) {
        let failure = error
        if (shouldRetryFreshReplay(error, { streamSession, isCompaction })) {
          if (continuity) resetThread(sessionKey)
          retryCount = 1
          prompt = freshRetryPrompt(toolRecoveryCount > 0)
          context = buildContextMetrics(body, { prompt, serializableMessages, images })
          streamSession = isCompaction ? null : createStreamSession({ sentenceQuarantine: hasTools })
          streamProgressEnabled = Boolean(streamSession) && (!hasTools || !commentaryPhase)
          // Keep streamedReasoning: reasoning already sent to the client cannot be recalled, so the
          // replay emits only past a matching prefix or appends after a separator if thoughts diverge.
          retryReasoningPending = streamedReasoning.length > 0
          try {
            o1CodeRun = await validateBridgeRun(await runBridgeTurn(prompt, false))
            failure = null
          } catch (retryError) {
            failure = retryError
          }
        }
        if (failure) {
          // The thread may be in an unknown state (incl. content.js's o1_code_thread_desync) — drop the
          // watermark so the next turn replays fresh rather than extending a delta we can't trust.
          if (continuity) resetThread(sessionKey)
          if (failure?.type === "o1_code_client_aborted") return
          // Retry exhausted: if the live WPP session is actually logged out, surface that (and pop SSO)
          // instead of a bare capture/recorder error.
          failure = await loginRequiredFailure(bridge, failure)
          await writeRunLog({
            id,
            startedAt,
            finishedAt: new Date().toISOString(),
            request: redact(body),
            prompt,
            context,
            images: imageLogSummary(images),
            error: {
              message: failure.message,
              type: failure.type || "o1_code_proxy_error",
              statusCode: failure.statusCode || 500,
              kind: failure.kind || undefined,
              capture: failure.capture || failure.diagnostics?.capture || undefined,
              diagnostics: agentChatTimeoutDiagnostics(failure),
              retryCount,
            },
            attempts: attemptSummary(),
            worker: failure.worker,
            bridgeResult: failure.bridgeResult ? redact(failure.bridgeResult) : undefined,
          }).catch(() => null)

          // A bridge failure is not a successful assistant turn. Preserve the stream protocol but
          // emit its error envelope so OpenCode surfaces a provider failure instead of persisting the
          // diagnostic as text and terminating on finish_reason=stop.
          writeChatCompletionError(response, failure)
          return
        }
      }
    } else {
      try {
        o1CodeRun = await validateBridgeRun(await runBridgeTurn(prompt, continueThread))
      } catch (error) {
        let failure = error
        if (shouldRetryFreshReplay(error, { streamSession, isCompaction })) {
          if (continuity) resetThread(sessionKey)
          retryCount = 1
          prompt = freshRetryPrompt(toolRecoveryCount > 0)
          context = buildContextMetrics(body, { prompt, serializableMessages, images })
          try {
            o1CodeRun = await validateBridgeRun(await runBridgeTurn(prompt, false))
            failure = null
          } catch (retryError) {
            failure = retryError
          }
        }
        if (failure) {
          if (continuity) resetThread(sessionKey)
          if (failure?.type === "o1_code_client_aborted") return
          // Retry exhausted: if the live WPP session is actually logged out, surface that (and pop SSO)
          // instead of a bare capture/recorder error.
          failure = await loginRequiredFailure(bridge, failure)
          const logPath = await writeRunLog({
            id,
            startedAt,
            finishedAt: new Date().toISOString(),
            request: redact(body),
            prompt,
            context,
            images: imageLogSummary(images),
            error: {
              message: failure.message,
              type: failure.type || "o1_code_proxy_error",
              statusCode: failure.statusCode || 500,
              kind: failure.kind || undefined,
              capture: failure.capture || failure.diagnostics?.capture || undefined,
              diagnostics: agentChatTimeoutDiagnostics(failure),
              retryCount,
            },
            attempts: attemptSummary(),
            worker: failure.worker,
            bridgeResult: failure.bridgeResult ? redact(failure.bridgeResult) : undefined,
          })

          if (logPath) {
            response.setHeader("x-o1-code-proxy-log", logPath)
          }

          if (
            failure.type === "o1_code_required_tool_not_called" ||
            failure.type === "o1_code_tool_choice_violation" ||
            failure.type === "o1_code_task_incomplete" ||
            failure.type === "o1_code_capture_failure" ||
            failure.type === "o1_code_submission_unverified" ||
            failure.type === "o1_code_incomplete_tool_call" ||
            failure.type === "o1_code_extension_timeout" ||
            failure.type === "o1_code_wrong_agent" ||
            failure.type === "o1_code_wrong_project" ||
            FRESH_REPLAY_RETRY_TYPES.has(failure.type)
          )
            response.setHeader("x-should-retry", "false")
          writeJson(response, failure.statusCode || 500, {
            error: {
              message: failure.message,
              type: failure.type || "o1_code_proxy_error",
              code: failure.code || undefined,
              kind: failure.kind || undefined,
              capture: failure.capture || failure.diagnostics?.capture || undefined,
              retryCount,
              log: logPath || undefined,
              run_id: id,
            },
          })
          return
        }
      }
    }
    const finalText = o1CodeRun.response.finalText
    const finalThinking = o1CodeRun.response.finalThinking || ""
    // Compaction summaries must be returned as clean content (no tool_calls) so OpenCode
    // renders them as an invisible summary instead of a visible assistant/tool-calling turn.
    const rawNormalized = isCompaction
      ? {
          content: sanitizeCompactionSummary(finalText),
          tool_calls: undefined,
          finish_reason: "stop",
        }
      : stripTaskCompleteMarker(bridgeMessage(o1CodeRun))
    const normalized = isCompaction ? rawNormalized : extractReasoningFromMessage(rawNormalized, finalThinking)
    if (!isCompaction) {
      normalizeToolCallArguments(normalized.tool_calls, body.tools)
    }
    const finishReason = normalized.finish_reason || o1CodeRun.request?.finishReason || "stop"
    const responseMetrics = buildResponseMetrics({
      finalText,
      normalizedContent: normalized.content || "",
      toolCalls: normalized.tool_calls || [],
    })
    const resolvedUsage = resolveRunUsage(o1CodeRun, assistantOutputForUsage(normalized))
    const usage = resolvedUsage.usage

    // Commit transcript and usage only after the provider turn and every recovery path succeeded.
    // Failed attempts reset the mirror and can never add to the next turn's retained context.
    // A tab retired (pruned, discarded, pool destroyed) while this turn ran must not get its mirror back.
    if (continuity && bridge.hasSession(sessionKey)) commitThread(sessionKey, body, normalized, resolvedUsage.context)
    else if (continuity) resetThread(sessionKey)

    // Per-turn capture path: "network" = byte-exact recorder, "dom" = innerText DOM fallback, which is
    // whitespace-lossy and thus unreliable for byte-sensitive tool-call output. Promoted to a top-level
    // log field (instead of being buried in o1Code) so a failing turn can be attributed at a glance.
    const responseSource = o1CodeRun.response?.source || null
    const capture = o1CodeRun.response?.capture || o1CodeRun.extension?.capture || null
    const lowFidelity = responseSource === "dom" || capture?.lowFidelity === true

    const logRecord = {
      id,
      startedAt,
      finishedAt: new Date().toISOString(),
      attempts: attemptSummary(),
      worker: o1CodeRun.worker || null,
      request: redact(body),
      prompt,
      context,
      responseSource,
      lowFidelity,
      capture: capture ? { ...capture, retryCount, toolRecoveryCount, completionRecoveryCount } : null,
      toolRecoveryCount,
      responseMetrics,
      images: imageLogSummary(images),
      o1Code: o1CodeRun,
      completionRecoveryCount,
      response: {
        content: normalized.content,
        tool_calls: normalized.tool_calls,
        finishReason,
        usage,
        usageEvidence: resolvedUsage.evidence,
      },
    }
    const logPath = body.stream ? await writeRunLog(logRecord).catch(() => null) : await writeRunLog(logRecord)

    // Streaming already flushed its head, so headers can only be attached on the non-stream path; the
    // run log still records responseSource for streaming turns either way.
    if (!body.stream) {
      if (responseSource) response.setHeader("x-o1-code-response-source", responseSource)
      if (logPath) response.setHeader("x-o1-code-proxy-log", logPath)
    }

    if (body.stream) {
      if (streamSession) {
        finalizeStreamedCompletion(response, streamBase, {
          streamSession,
          streamedReasoning,
          retryReasoningPending,
          normalized,
          finishReason,
          usage,
          recoveryReplay: toolRecoveryCount > 0 || completionRecoveryCount > 0,
          includeUsage: shouldIncludeStreamUsage(body),
        })
        return
      }

      // No live session (compaction): emit the sanitized content as a whole body.
      writeChatCompletionBody(response, {
        id,
        model,
        created,
        content: normalized.content || "",
        reasoning_content: normalized.reasoning_content,
        tool_calls: normalized.tool_calls,
        finishReason,
        usage,
        includeUsage: shouldIncludeStreamUsage(body),
      })
      return
    }

    writeJson(
      response,
      200,
      createChatCompletionResponse({
        id,
        model,
        created,
        message: normalized,
        finishReason,
        usage,
      }),
    )
  } finally {
    releaseThreadTurn()
  }
}

export async function waitForBridgeWithKeepAlive(bridgePromise, response, intervalMs = STREAM_KEEP_ALIVE_MS) {
  const timer = setInterval(() => {
    response.write(": keep-alive\n\n")
  }, intervalMs)

  timer.unref?.()

  try {
    return await bridgePromise
  } finally {
    clearInterval(timer)
  }
}

// Retry only failures raised before the user prompt was submitted. A missing captured response
// does not prove the model request was rejected, so capture failures cannot authorize a replay.
// Protocol incompatibility follows the internal capability probe, before the user prompt.
// The retry path resets thread continuity and replays the full transcript into a fresh worker.
const FRESH_REPLAY_RETRY_TYPES = new Set([
  "o1_code_agent_chat_timeout",
  // Raised while a fresh worker opens the Assistant panel, before any prompt is pasted.
  "o1_code_assistant_popover_timeout",
  "o1_code_greeting_not_settled",
  "o1_code_fresh_chat_failed",
  "o1_code_recorder_not_armed",
  "o1_code_thread_desync",
  "o1_code_image_attachment_desync",
  "o1_code_protocol_incompatible",
])

export function shouldRetryFreshReplay(error, { streamSession, isCompaction }) {
  if (!FRESH_REPLAY_RETRY_TYPES.has(error?.type) || isCompaction) return false
  // A missing Assistant button is page or permission state that a fresh worker meets again, so a
  // replay would only double the wait before the user sees the error.
  if (error?.type === "o1_code_assistant_popover_timeout" && error?.diagnostics?.buttonFound === false) return false
  if (error?.attemptStreamed === false) return true
  if (error?.attemptStreamed === true) return false
  return !(streamSession && streamSession.hasStreamed())
}

// Match a directive and its object together. A later mention of tools can be a prohibition
// ("using the findings, no more tools") or refer to output already in the conversation.
const TOOL_DIRECTIVE =
  /(?:^\s*[-*+]?|:|\b(?:and|please|must|should|always|first|now|also)|\b(?:can|could|would|will)\s+you|\b(?:you\s+need|(?:want|need|ask)\s+you)\s+to)\s*(?:use|call|invoke|run)\s+|\b(?:with|via|using)\s+/gi
const TOOL_OBJECT =
  /^(?:(?:the|a|an|your|any|our|all|only|available|provided|local|repository|workspace|built-in|appropriate|relevant|necessary|requisite|external|code|search|read|grep|glob|edit|write|shell|web|file|browser|bash|`[\w.-]+`|and)\s+){0,6}tools?\b(?!\s+(?:results?|outputs?|history|logs?|transcripts?|responses?|evidence|calls?\s+(?:already|made|from|above|so far))\b)/i
// "What you found with tools" and "evidence collected using tools" refer to earlier work.
const PRIOR_TOOL_WORK = /\b(?:found|gathered|collected|obtained|discovered|verified|observed|done|results? of)\s*$/i
const MULTI_TOOL_DIRECTIVE =
  /\b(?:keep\s+working|continue|work)\s+(?:working\s+)?across\s+(?:(?:multiple|several|many)\s+)?tool calls?\b/i

function messageText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => {
      if (typeof part === "string") return part
      if (part?.type === "text") return part.text || ""
      return ""
    })
    .join("\n")
}

function latestUserMessageIndex(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages.findLastIndex((message) => message?.role === "user")
}

function activeTurnHasToolProgress(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const latestUserIndex = latestUserMessageIndex(body)
  if (latestUserIndex < 0) return false
  return messages
    .slice(latestUserIndex + 1)
    .some(
      (message) =>
        message?.role === "tool" ||
        (message?.role === "assistant" && Array.isArray(message.tool_calls) && message.tool_calls.length > 0),
    )
}

function requiresCall(body) {
  return body?.tool_choice === "required" || body?.tool_choice?.type === "function"
}

function explicitlyRequiresToolUse(body) {
  if (body?.tool_choice === "none") return false
  if (requiresCall(body)) return true
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const latestUserIndex = latestUserMessageIndex(body)
  if (latestUserIndex < 0) return false
  const text = messageText(messages[latestUserIndex]?.content).replace(
    /```[\s\S]*?```|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|(?:^|\s)'[^'\n]*'|^>.*$/gm,
    (quote) => (/^`[\w.-]+`$/.test(quote) ? quote : " "),
  )
  return text.split(/[.!?;,\n]|\b(?:but|instead|then|and\s+(?=please\b|you must\b))\b/i).some((clause) => {
    const negative = clause.search(/\b(?:no|not|never|avoid|without|don['’]t|stop|explain|describe|how|why|example)\b/i)
    const affirmative = negative === -1 ? clause : clause.slice(0, negative)
    if (MULTI_TOOL_DIRECTIVE.test(affirmative)) return true
    for (const match of affirmative.matchAll(TOOL_DIRECTIVE)) {
      if (/^(?:with|via|using)\b/i.test(match[0]) && PRIOR_TOOL_WORK.test(affirmative.slice(0, match.index))) continue
      if (TOOL_OBJECT.test(affirmative.slice(match.index + match[0].length))) return true
    }
    return false
  })
}

function alternateAssistantTexts(run) {
  const value = run?.response?.alternateAssistantTexts || run?.alternateAssistantTexts || []
  if (Array.isArray(value)) return value
  if (value && typeof value === "object") return Object.values(value)
  return []
}

function bridgeMessage(run) {
  const finalText = run?.response?.finalText || run?.finalText || ""
  const toolCallParts = run?.response?.toolCallParts || run?.toolCallParts || {}
  return chooseAssistantResponse(finalText, toolCallParts, alternateAssistantTexts(run))
}

// Prior progress can satisfy a user directive, but a structured choice applies to this request.
export function shouldRecoverMissingRequiredToolCall(body, run, { isCompaction = false } = {}) {
  if (isCompaction || !Array.isArray(body?.tools) || body.tools.length === 0) return false
  if (!explicitlyRequiresToolUse(body)) return false

  const normalized = bridgeMessage(run)
  if (normalized?.tool_calls?.length) return false
  if (requiresCall(body) || !activeTurnHasToolProgress(body)) return true
  if (!commentaryPhaseEnabled(body)) return false
  return hasExplicitIncompleteTaskClaim(normalized?.content, { forwardLooking: true })
}

function requiredToolNotCalledError() {
  const error = new Error("The WPP agent returned two terminal responses without the tool call required by this turn.")

  error.statusCode = 502
  error.type = "o1_code_required_tool_not_called"
  return error
}

export function shouldRecoverIncompleteTask(body, run, { isCompaction = false } = {}) {
  if (isCompaction || !Array.isArray(body?.tools) || body.tools.length === 0) return false
  const normalized = bridgeMessage(run)
  if (normalized?.tool_calls?.length) return false
  const content = normalized?.content || ""
  return (
    !hasTaskCompleteMarker(content) ||
    hasExplicitIncompleteTaskClaim(content, { forwardLooking: commentaryPhaseEnabled(body) })
  )
}

// Treat the completion marker as a claim, not proof. Sol can occasionally append it to a response
// that explicitly says the requested work did not finish. Keep this deliberately narrow so a valid
// review finding such as "the implementation is incomplete" does not reopen the agent turn.
function hasExplicitIncompleteTaskClaim(content, { forwardLooking = false } = {}) {
  const text = String(content || "")
  const patterns = [
    /\bI(?:'m| am| was)?\s+(?:sorry,?\s+but\s+)?(?:unable|not able)\s+to\s+(?:complete|finish|fully inspect|fully review|continue)\b/i,
    /\bI\s+(?:could not|couldn't|cannot|can't|wasn't able to|was not able to)\s+(?:complete|finish|fully inspect|fully review|continue)\b/i,
    /\b(?:the\s+)?(?:requested\s+)?(?:review|analysis|inspection|investigation|request|task)\s+(?:is|remains)\s+(?:incomplete|unfinished)\b/i,
    /\b(?:a\s+)?complete\s+(?:review|analysis|inspection|investigation)\s+(?:still\s+)?requires?\s+(?:further|more|additional)\b/i,
    /\b(?:before I could|prevented me from)\s+(?:inspect|analy[sz]e|review|run|complete|finish|continue)\b/i,
  ]
  if (forwardLooking) {
    patterns.unshift(
      /\b(?:I(?:['’]ll| will)|let me|I(?:['’]m| am) going to)\s+(?:(?:first|now|next|then)\s+)?(?:inspect|read|run|test|edit|apply|fix|continue|create|build|write|check|verify|review|analy[sz]e|investigate|implement|update|change|open|search|look|examine)\b/i,
    )
  }
  return patterns.some((pattern) => pattern.test(text))
}

function commentaryPhaseEnabled(body) {
  return resolveRequestModelProfile(body).commentaryPhase === true
}

function hasTaskCompleteMarker(content) {
  return new RegExp(`(?:^|\\r?\\n)${CM_TASK_COMPLETE_PROTOCOL}\\s*$`).test(String(content || ""))
}

function stripTaskCompleteMarker(message) {
  if (!message || typeof message.content !== "string") return message
  return {
    ...message,
    content: message.content.replace(new RegExp(`(?:\\r?\\n)?${CM_TASK_COMPLETE_PROTOCOL}\\s*$`), "").trimEnd(),
  }
}

function taskIncompleteError() {
  const error = new Error(`The WPP agent returned two terminal responses without ${CM_TASK_COMPLETE_PROTOCOL}.`)
  error.statusCode = 502
  error.type = "o1_code_task_incomplete"
  return error
}

function agentChatTimeoutDiagnostics(failure) {
  if (failure?.type === "o1_code_assistant_popover_timeout") {
    const diagnostics = failure.diagnostics
    return {
      phase: diagnostics?.phase === "assistant-popover" ? diagnostics.phase : undefined,
      clickCount:
        Number.isSafeInteger(diagnostics?.clickCount) && diagnostics.clickCount >= 0
          ? diagnostics.clickCount
          : undefined,
      buttonFound: typeof diagnostics?.buttonFound === "boolean" ? diagnostics.buttonFound : undefined,
      expanded: typeof diagnostics?.expanded === "boolean" ? diagnostics.expanded : undefined,
      disabled: typeof diagnostics?.disabled === "boolean" ? diagnostics.disabled : undefined,
      unobscured: typeof diagnostics?.unobscured === "boolean" ? diagnostics.unobscured : undefined,
      iframePresent: typeof diagnostics?.iframePresent === "boolean" ? diagnostics.iframePresent : undefined,
    }
  }
  if (failure?.type !== "o1_code_agent_chat_timeout") return undefined
  const diagnostics = failure.diagnostics
  // Diagnostic objects can contain page payloads. Persist only bounded startup evidence.
  return {
    phase: ["waiting-roster", "roster-loading", "roster-ui", "chat-navigation", "verifying-agent"].includes(
      diagnostics?.phase,
    )
      ? diagnostics.phase
      : undefined,
    chatClicks:
      Number.isSafeInteger(diagnostics?.chatClicks) && diagnostics.chatClicks >= 0 ? diagnostics.chatClicks : undefined,
  }
}

// After a turn (and its one fresh replay) has failed, probe whether the real cause is a logged-out
// WPP session. When it is, mark auth-required (pops the SSO window via the bridge's fire-once edge)
// and return a typed wpp_auth_required error so the operator is told to log in instead of seeing a
// bare capture/recorder failure. Returns the original failure unchanged when already auth-typed, the
// session looks logged in, or the bridge can't probe (e.g. test doubles without checkAuthState).
// Pre-submit attach / cold-load failures are not "please log in" — probing auth after them false-popped SSO.
const AUTH_RECLASSIFY_SKIP_TYPES = new Set([
  "wpp_auth_required",
  "o1_code_task_incomplete",
  "o1_code_required_tool_not_called",
  "o1_code_tool_choice_violation",
  "o1_code_image_attachment_desync",
  "o1_code_project_load_timeout",
])

export async function loginRequiredFailure(bridge, failure) {
  if (AUTH_RECLASSIFY_SKIP_TYPES.has(failure?.type)) return failure

  const probe = bridge.checkAuthState?.()
  const reason = probe ? await probe.catch(() => null) : null
  if (!reason) return failure

  bridge.markAuthRequired?.(reason)
  const error = new Error(`WPP login required: ${reason}. Original failure: ${failure.message}`)
  error.statusCode = 401
  error.type = "wpp_auth_required"
  error.diagnostics = failure.diagnostics || undefined
  error.worker = failure.worker
  return error
}

// Wrap a StreamGate with the small amount of session state the SSE handler needs: a `streamed`
// flag (did we ever emit a live prose delta?) and the trailing diff at finalize (the authoritative
// content past what we've already sent). The gate itself owns the prose-vs-tool-call decision, the
// incremental slicing, and the emitted-char cursor.
function createStreamSession({ sentenceQuarantine = false } = {}) {
  const gate = new StreamGate({ sentenceQuarantine })
  let streamed = false

  return {
    // Feed the latest cumulative text-so-far; returns the incremental prose delta to emit (empty
    // while undecided/suppressed). Records that we've streamed once any delta is produced.
    update(cumulativeText) {
      const result = gate.update(cumulativeText)
      if (result.delta) {
        streamed = true
      }
      return result
    },
    // True once at least one live prose delta has been written to the client.
    hasStreamed() {
      return streamed
    },
    emittedIsPrefixOf(content) {
      return gate.emittedIsPrefixOf(content)
    },
    withheldWhitespace() {
      return gate.withheldWhitespace()
    },
    // Given the authoritative normalized content, return the part not yet emitted live — the
    // trailing diff to flush at finalize. The emitted-char cursor stays inside the gate.
    trailingDiff(finalContent) {
      return gate.trailingDiff(finalContent)
    },
  }
}

// Close out a streamed completion using the authoritative normalized result. Three shapes:
//  1. tool_calls → finish the preamble, then emit structured tool-call chunks.
//  2. prose already streamed live → emit only the trailing diff (normalized content past what we
//     already sent), so the client isn't sent duplicate text.
//  3. nothing streamed yet (short/undecided prose, or a leading-brace turn the normalizer decided
//     was content after all) → emit the whole content body.
// Always terminates the stream via finishChatCompletion. The caller must unsubscribe from progress
// BEFORE calling this so a late frame can't interleave a delta after finish_reason.
function finalizeStreamedCompletion(
  response,
  streamBase,
  {
    streamSession,
    streamedReasoning = "",
    retryReasoningPending = false,
    normalized,
    finishReason,
    usage,
    recoveryReplay = false,
    includeUsage,
  },
) {
  const tool_calls = normalized.tool_calls
  const content = normalized.content || ""
  const reasoning = typeof normalized.reasoning_content === "string" ? normalized.reasoning_content : ""

  if (reasoning) {
    if (!streamedReasoning) {
      writeReasoningBody(response, streamBase, reasoning)
    } else if (reasoning.startsWith(streamedReasoning) && reasoning.length > streamedReasoning.length) {
      writeReasoningDelta(response, streamBase, reasoning.slice(streamedReasoning.length))
    } else if (retryReasoningPending && !streamedReasoning.startsWith(reasoning)) {
      writeReasoningDelta(response, streamBase, `\n\n${reasoning}`)
    }
  }

  if (Array.isArray(tool_calls) && tool_calls.length > 0) {
    const streamedPreamble = !recoveryReplay && streamSession.hasStreamed()
    if (streamedPreamble && streamSession.emittedIsPrefixOf(content)) {
      writeContentDelta(response, streamBase, streamSession.trailingDiff(content))
    } else if (content) {
      if (streamedPreamble) writeContentDelta(response, streamBase, streamSession.withheldWhitespace())
      writeContentBody(response, streamBase, content)
    }
    writeToolCallChunks(response, streamBase, tool_calls)
  } else if (recoveryReplay) {
    // The recovery response is a new cumulative text origin. Append it in full after any benign
    // commentary already emitted from the discarded answer instead of diffing unrelated strings.
    writeContentBody(response, streamBase, content)
  } else if (streamSession.hasStreamed()) {
    // Emit the authoritative content past what we've already streamed live.
    const trailing = streamSession.trailingDiff(content)
    if (trailing) {
      writeContentDelta(response, streamBase, trailing)
    }
  } else {
    writeContentBody(response, streamBase, content)
  }

  finishChatCompletion(response, streamBase, {
    finishReason,
    usage,
    includeUsage,
    content,
    tool_calls,
  })
}

function assistantOutputForUsage(message = {}) {
  const parts = []

  if (message.content) {
    parts.push(message.content)
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    parts.push(JSON.stringify(message.tool_calls))
  }

  return parts.join("\n")
}

function shouldIncludeStreamUsage(body) {
  return body?.stream_options?.include_usage === true
}

function imageLogSummary(images) {
  return images.map((image) => ({
    id: image.id,
    name: image.name,
    mimeType: image.mimeType,
    sizeBytes: image.sizeBytes,
  }))
}

export function normalizeToolCallArguments(toolCalls, tools = []) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
    return
  }

  const toolSchema = new Map(
    tools.map((tool) => {
      const fn = tool?.function || tool
      return [fn?.name, fn?.parameters?.properties || {}]
    }),
  )

  for (const call of toolCalls) {
    const name = call?.function?.name
    const properties = toolSchema.get(name) || {}
    let args

    try {
      args = JSON.parse(call.function.arguments || "{}")
    } catch {
      continue
    }

    if (properties.filePath && args.path && !args.filePath) {
      args.filePath = args.path
      delete args.path
    }

    if (properties.oldString && args.old && !args.oldString) {
      args.oldString = args.old
      delete args.old
    }

    if (properties.newString && args.new && !args.newString) {
      args.newString = args.new
      delete args.new
    }

    if (name === "bash" && properties.description && args.command && !args.description) {
      args.description = describeShellCommand(args.command)
    }

    call.function.arguments = JSON.stringify(args)
  }
}

export function isCompactionRequest(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  let lastUserContent = null

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") {
      lastUserContent = stringContent(messages[index].content)
      break
    }
  }

  if (!lastUserContent) {
    return false
  }

  const matched =
    COMPACTION_PROMPT_ANCHORS_V1.every((anchor) => lastUserContent.includes(anchor)) ||
    (lastUserContent.includes(COMPACTION_PROMPT_ANCHORS_V2_CORE) &&
      COMPACTION_PROMPT_ANCHORS_V2_MARKERS.some((anchor) => lastUserContent.includes(anchor))) ||
    // OpenCode 2.2.5's second compaction attempt when the model missed template section headings.
    COMPACTION_NUDGE_ANCHORS.every((anchor) => lastUserContent.includes(anchor))
  if (!matched) return false

  // Tool-less requests keep the original compaction contract.
  if (!Array.isArray(body?.tools) || body.tools.length === 0) return true

  // OpenCode 2.2.5 forwards `tools` on compaction for upstream prompt-cache reuse. A chat turn that
  // merely quotes the prompt must not be hijacked, so with tools present the last user message must
  // be the generated compaction prompt itself.
  const text = lastUserContent.trimStart()
  return COMPACTION_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix))
}

// Opening lines of generated compaction prompts: core's buildPrompt, OpenCode 2.2.5's first and
// repeat (checkpoint update) summary requests, and its template-nudge retry.
const COMPACTION_PROMPT_PREFIXES = [
  "Here is the conversation so far:",
  "You MUST summarize the conversation",
  "Update the existing checkpoint in the conversation above",
  COMPACTION_NUDGE_ANCHORS[0],
]

export function isSummaryRequest(body) {
  if (Array.isArray(body?.tools) && body.tools.length > 0) {
    return false
  }
  return (
    Array.isArray(body?.messages) &&
    body.messages.some(
      (message) => message?.role === "system" && stringContent(message.content).includes(SUMMARY_SYSTEM_ANCHOR),
    )
  )
}

// Only a leading thought belongs to reasoning. Everything after the first prose is literal.
function splitThinking(text) {
  const thoughts = []
  let rest = text
  while (true) {
    const leading = rest.trimStart()
    const opening = /^<(think|thinking)>/i.exec(leading)
    if (!opening) {
      const pending =
        !leading ||
        (leading.length < "<thinking>".length &&
          ["<think>", "<thinking>"].some((tag) => tag.startsWith(leading.toLowerCase())))
      const content = thoughts.length ? rest.replace(/^(?:[^\S\r\n]*(?:\r\n?|\n))+/, "") : text
      return { content, thoughts, pending }
    }

    const body = leading.slice(opening[0].length)
    const close = new RegExp("</" + opening[1] + ">", "i").exec(body)
    if (!close) {
      const prefix = thoughts.length ? "" : text.slice(0, text.length - leading.length)
      return { content: prefix + body, thoughts, pending: true }
    }

    thoughts.push(body.slice(0, close.index))
    rest = body.slice(close.index + close[0].length)
  }
}

export function extractReasoningFromMessage(message, wireThinking = "") {
  const blocks = []
  // Keep the wire thought untrimmed so it still extends the reasoning already streamed live.
  if (typeof wireThinking === "string" && wireThinking.trim()) blocks.push(wireThinking)

  const split = typeof message?.content === "string" ? splitThinking(message.content) : undefined
  const content = split ? split.content : (message?.content ?? null)
  const thoughts = (split?.thoughts ?? []).map((thought) => thought.trim()).filter(Boolean)
  for (const thought of thoughts) {
    if (!blocks.some((existing) => existing === thought || existing.includes(thought))) blocks.push(thought)
  }

  const reasoning_content = blocks.join("\n\n")
  if (!reasoning_content.trim()) return split ? { ...message, content } : message
  return {
    ...message,
    content,
    reasoning_content,
  }
}

// Compaction summaries must come back as clean Markdown so OpenCode renders them as an
// invisible summary. CookieMonster coding agents may emit tool-call XML/JSON, thinking tags,
// completion markers, <template> wrappers, or outer markdown fences; strip them so OpenCode's
// section-heading validation always succeeds.
export function sanitizeCompactionSummary(finalText) {
  let text = typeof finalText === "string" ? finalText : ""

  text = splitThinking(text).content
  // Drop fenced blocks that wrap tool-call XML (so no empty code fence remains).
  text = text.replace(/\x60{3}[a-zA-Z]*\s*<function_calls>[\s\S]*?<\/function_calls>\s*\x60{3}/gi, "")
  // Drop complete Anthropic-style tool-call XML blocks.
  text = text.replace(/<function_calls>[\s\S]*?<\/function_calls>/gi, "")
  // Drop a stray unterminated tool-call XML trailer.
  text = text.replace(/<function_calls>[\s\S]*$/i, "")
  // Drop trailing tool-call JSON objects (e.g. {"type":"tool_call","tool":"..."}).
  text = text.replace(/\{[^{}]*"type"\s*:\s*"tool_call"[\s\S]*?\}\s*$/g, "")
  // Drop trailing completion protocol marker if the agent echoed it.
  text = text.replace(new RegExp(`(?:\\r?\\n)?${CM_TASK_COMPLETE_PROTOCOL}\\s*$`), "")
  // Drop <template>...</template> wrapper tags that OpenCode explicitly asks to omit.
  text = text.replace(/<\/?template>/gi, "")

  text = text.trim()

  // Unwrap an outer markdown code fence (```markdown ... ```) so "## Objective" starts at line 0.
  const fenced = text.match(/^\x60{3}(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n\x60{3}$/i)
  if (fenced?.[1]) {
    text = fenced[1].trim()
  }

  return text
}

export function isTitleGenerationRequest(body) {
  return (
    Array.isArray(body?.messages) &&
    body.messages.some(
      (message) =>
        message?.role === "system" &&
        /(?:You are a title generator\.|You name conversations so the user can find them later)/i.test(
          stringContent(message.content),
        ),
    )
  )
}

export function generateLocalTitle(body) {
  const latestUserText = Array.isArray(body?.messages)
    ? body.messages
        .filter((message) => message?.role === "user")
        .map((message) => stringContent(message.content).trim())
        .filter(Boolean)
        .at(-1)
    : ""
  const extracted = extractTitleSourceText(latestUserText || "")
  const title = summarizeTitleText(extracted || "Conversation")

  return title || "Conversation"
}

function extractTitleSourceText(raw) {
  const text = String(raw || "").trim()
  if (!text) return ""

  // OpenCode 2.2.5 wraps the first user message in <message>...</message>.
  const messageMatch = text.match(/<message>\s*([\s\S]*?)\s*<\/message>/i)
  if (messageMatch?.[1]?.trim()) {
    return messageMatch[1].trim()
  }

  // OpenCode 2.2.5 also supports <conversation>\nOriginal request:\n...\n</conversation>.
  const conversationMatch = text.match(/<conversation>\s*([\s\S]*?)\s*<\/conversation>/i)
  if (conversationMatch?.[1]?.trim()) {
    const inner = conversationMatch[1].trim()
    const originalMatch = inner.match(/Original request:\s*([\s\S]*?)(?:\n\s*\n|Latest (?:assistant|user)|$)/i)
    if (originalMatch?.[1]?.trim()) {
      return originalMatch[1].trim()
    }
    return inner
  }

  return text
    .replace(/^Here is the first message of the conversation:\s*/i, "")
    .replace(/\s*Reply with only the title\.?\s*$/i, "")
    .trim()
}

function summarizeTitleText(text) {
  const normalized = String(text || "")
    .replace(/\s+/g, " ")
    .replace(/^generate a title for this conversation:\s*/i, "")
    .trim()

  if (!normalized) {
    return "Conversation"
  }

  if (/^(hi|hello|hey|yo|howdy|what'?s up)[.!?]*$/i.test(normalized)) {
    return "Greeting"
  }

  const words = normalized
    .replace(/[^A-Za-z0-9\s._:/-]/g, "")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6)

  if (words.length === 0) {
    return "Conversation"
  }

  const title = words.join(" ")

  return title.length > 60 ? `${title.slice(0, 57).trim()}...` : title
}

function stringContent(content) {
  if (typeof content === "string") {
    return content
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") {
          return part
        }

        if (part?.type === "text") {
          return part.text || ""
        }

        return ""
      })
      .join("\n")
  }

  if (content == null) {
    return ""
  }

  return String(content)
}

function describeShellCommand(command) {
  const text = String(command).trim()

  if (text === "pwd") {
    return "Print the current working directory"
  }

  if (text.startsWith("ls")) {
    return "List files"
  }

  if (text.startsWith("rg ")) {
    return "Search repository contents"
  }

  if (text.startsWith("cat ")) {
    return "Print file contents"
  }

  return text.length > 80 ? `Run shell command: ${text.slice(0, 77)}...` : `Run shell command: ${text}`
}

export function writeJson(response, statusCode, payload) {
  response.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" })
  response.end(`${JSON.stringify(payload, null, 2)}\n`)
}
