/**
 * Merge-packet drafting.
 *
 * Default path is deterministic: no model call, no quota dependency. The packet
 * is assembled from the evidence projection alone (files, commands, tool calls,
 * errors, event counts).
 *
 * `--summary` opts into one stateless model call that only writes the semantic
 * fields (title/status/conclusions/decisions/unresolved/nextSteps/claims). If
 * that call fails, the deterministic body is used instead and the failure is
 * recorded as a warning; `/merge` never fails merely because the model is
 * unavailable.
 *
 * @module dsh-fork-merge/draft
 */

/** Title fallback used by the deterministic draft. */
const DETERMINISTIC_TITLE_LIMIT = 120

/** Default maximum output tokens for one draft. */
export const DRAFT_MAX_TOKENS = 4000

/** Maximum characters of evidence text sent to the model. */
export const PROMPT_EVIDENCE_LIMIT = 16000

/**
 * Generate a merge-packet body with the current parent route.
 *
 * @param {object} input - generation input.
 * @param {object} input.llm - `ctx.llm` service.
 * @param {{ provider: string, model: string, reasoningEffort?: string }} input.route - model route.
 * @param {object} input.packet - packet identity (title/path not needed).
 * @param {object} input.evidence - deterministic evidence projection.
 * @param {string[]} [input.parentContext] - recent parent conversation snippets for L2 conflict detection.
 * @param {AbortSignal} [input.signal] - cancellation.
 * @param {number} [input.maxTokens] - output cap.
 * @returns {Promise<object>} parsed model body.
 * @throws {Error & { code: string }} when the model is unavailable or returns invalid JSON.
 */
export async function generateDraft(input) {
  const { llm, route, packet, evidence, signal } = input
  const maxTokens = input.maxTokens ?? DRAFT_MAX_TOKENS
  const prompt = buildPrompt(packet, evidence, input.parentContext ?? [])
  let text = ''
  let failure
  const stream = llm.stream({
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
    maxTokens,
    signal,
    messages: [
      {
        id: `merge-draft-${packet.requestId}`,
        role: 'user',
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      },
    ],
  })
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && text === '') text = chunk.block.text
    else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
      failure = chunk.reason.failure
    } else if (chunk.type === 'finish' && chunk.reason?.kind === 'aborted') {
      failure = chunk.reason.failure
    }
  }
  if (signal?.aborted) throw draftError('draft/cancelled', 'Merge draft generation was cancelled.')
  if (failure !== undefined) {
    throw draftError('draft/model-failed', `Merge draft model call failed: ${failure.message}`)
  }
  if (text.trim() === '') throw draftError('draft/empty', 'The merge draft model returned no text.')
  return parseDraftJson(text)
}

/**
 * Build a deterministic packet body from evidence alone. No model is involved.
 *
 * This is the default `/merge` path: it always succeeds, never consumes model
 * quota, and never invents semantic claims. Decisions and next steps are
 * intentionally left for the human reviewer.
 *
 * @param {object} packet - packet identity.
 * @param {object} evidence - deterministic evidence projection.
 * @returns {object} packet body compatible with `applyDraft`.
 */
export function buildDeterministicDraft(packet, evidence) {
  const toolCallCount = evidence.toolCalls?.length ?? 0
  const files = evidence.files ?? []
  const commands = evidence.commands ?? []
  const errors = evidence.errors ?? []
  const conclusions = [
    `分支共记录 ${evidence.eventCount ?? 0} 个独立事件，${toolCallCount} 次工具调用。`,
    ...(files.length === 0 ? ['未从事件中提取到文件路径。'] : [`出现 ${files.length} 个文件路径（见“改动的文件”）。`]),
    ...(commands.length === 0 ? [] : [`记录到 ${commands.length} 条命令（见“跑过的命令”）。`]),
    ...(errors.length === 0 ? [] : [`记录到 ${errors.length} 条错误/未正常结束的回合。`]),
  ]
  const lastAssistant = (evidence.assistantTexts ?? []).at(-1) ?? ''
  if (lastAssistant !== '') {
    conclusions.push(`分支最后一条说明：${clampText(lastAssistant.replace(/\s+/gu, ' ').trim(), 280)}`)
  }
  const unresolved = [
    ...errors.map((error) => `未正常结束：${error}`),
    '未生成语义摘要；关键决策、未解决项与冲突检测需人工补充，或使用 `/merge --summary` 让模型整理。',
  ]
  return {
    title: deterministicTitle(packet, files),
    status: errors.length === 0 ? 'completed' : 'partial',
    conclusions,
    decisions: [],
    artifacts: files.map((path) => ({ path, note: '' })),
    unresolved,
    nextSteps: ['人工审阅证据与收束包，再决定是否 `/merge-confirm`。'],
    claims: [],
  }
}

/**
 * Derive a stable, human-readable title without a model.
 *
 * @param {object} packet - packet identity.
 * @param {string[]} files - observed files.
 * @returns {string} title.
 */
function deterministicTitle(packet, files) {
  const suffix = String(packet.branchSessionId).slice(-8)
  const firstFile = files[0]
  const title = firstFile === undefined
    ? `分支 ${suffix} 收束包`
    : `分支 ${suffix}：${firstFile}`
  return clampText(title, DETERMINISTIC_TITLE_LIMIT)
}

/**
 * Build the fixed drafting prompt.
 *
 * @param {object} packet - packet identity.
 * @param {object} evidence - deterministic evidence.
 * @param {string[]} [parentContext] - recent parent messages for conflict detection.
 * @returns {string} prompt text.
 */
export function buildPrompt(packet, evidence, parentContext = []) {
  const material = {
    branchSessionId: packet.branchSessionId,
    forkSeq: packet.forkSeq,
    branchEventCount: evidence.eventCount,
    filesObserved: evidence.files,
    commandsObserved: evidence.commands,
    toolCalls: evidence.toolCalls.map((call) => ({
      name: call.name,
      arguments: call.arguments,
      result: call.result?.text ?? '',
      isError: call.result?.isError === true,
    })),
    assistantTexts: evidence.assistantTexts.slice(-8),
    userTexts: evidence.userTexts.slice(-5),
    errors: evidence.errors,
    parentRecentContext: parentContext.slice(-10),
  }
  const materialText = clampText(JSON.stringify(material, null, 2), PROMPT_EVIDENCE_LIMIT)
  return [
    'You are writing one merge packet that returns a forked branch\'s work to its parent session.',
    'Use ONLY the evidence below. Never invent a file, command, result, decision, or outcome.',
    'If the branch did not finish something, say so in "unresolved"; do not guess.',
    'The packet will be shown to a human for approval before it reaches the parent conversation.',
    '',
    'Return exactly one JSON object, no Markdown fences, with this shape:',
    '{',
    '  "title": "short Chinese title (<= 60 chars)",',
    '  "status": "completed" | "partial" | "failed",',
    '  "conclusions": ["3-5 one-sentence Chinese conclusions"],',
    '  "decisions": [{"decision": "...", "reason": "...", "alternatives": "..."}],',
    '  "artifacts": [{"path": "...", "note": "..."}],',
    '  "unresolved": ["genuine open questions or disagreements"],',
    '  "nextSteps": ["concrete next actions"],',
    '  "claims": [{"key": "stable fact key", "parentValue": "value the parent currently asserts, or empty", "branchValue": "value asserted by the branch", "conflict": false, "evidenceSeq": 0}]',
    '}',
    '',
    'Rules:',
    '- conclusions, decisions, unresolved, nextSteps: use Chinese; be concrete and short.',
    '- "filesObserved" and "commandsObserved" are authoritative; include every observed path/command in the packet at least once (artifacts or conclusions), unless clearly irrelevant.',
    '- claims: only stable, checkable factual assertions (versions, chosen paths, config values, API shapes). No opinions.',
    '- Compare each claim with parentRecentContext. Set conflict=true ONLY when the parent clearly asserts a different value for the same stable key; otherwise false and parentValue may be empty.',
    '- Never resolve a conflict yourself. Leave both values intact so the human can arbitrate.',
    '- status "completed" only when the branch clearly finished its goal; otherwise "partial" or "failed".',
    '',
    'EVIDENCE:',
    materialText,
  ].join('\n')
}

/**
 * Parse one JSON object from model output, tolerating fences and prose around it.
 *
 * @param {string} text - raw model text.
 * @returns {object} parsed body.
 * @throws {Error & { code: string }} when no JSON object can be parsed.
 */
export function parseDraftJson(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/iu)
  const candidates = []
  if (fenced?.[1] !== undefined) candidates.push(fenced[1])
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed
    } catch {
      // try the next candidate
    }
  }
  throw draftError('draft/invalid-json', 'The merge draft model did not return a valid JSON object. Retry `/merge`.')
}

/**
 * Resolve the route used for drafting from the parent session.
 *
 * @param {object} agent - the invoking agent.
 * @param {object} ctx - Host context.
 * @returns {{ provider: string, model: string, reasoningEffort?: string }} route.
 */
export function routeFor(agent, ctx) {
  const header = agent?.session?.requestHeader?.()
  if (header?.config?.provider && header.config.model) {
    return {
      provider: header.config.provider,
      model: header.config.model,
      ...(header.config.reasoningEffort === undefined ? {} : { reasoningEffort: header.config.reasoningEffort }),
    }
  }
  const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (selection?.provider && selection.model) {
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
  }
  throw draftError('draft/no-route', 'No model route is available to draft the merge packet.')
}

/**
 * Clamp text with both ends preserved.
 *
 * @param {string} text - text.
 * @param {number} limit - limit.
 * @returns {string} clamped.
 */
function clampText(text, limit) {
  if (text.length <= limit) return text
  const head = Math.floor(limit * 0.75)
  const tail = limit - head - 32
  return `${text.slice(0, head)}\n…[truncated]…\n${text.slice(-Math.max(1, tail))}`
}

/**
 * Build a draft error with a stable code.
 *
 * @param {string} code - code.
 * @param {string} message - message.
 * @returns {Error & { code: string }} error.
 */
function draftError(code, message) {
  const error = new Error(message)
  error.name = 'MergeDraftError'
  error.code = code
  return error
}
