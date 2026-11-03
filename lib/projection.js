/**
 * Pure helpers over DSH session events: lineage checks, the branch-owned event
 * slice, and a deterministic evidence projection.
 *
 * The merge packet must not depend on `session-reference` (lossy) and must not
 * invent event types. Everything here is a read-only projection of the branch's
 * full `SessionEvent[]`, as returned by `ctx.sessionController.inspect()`.
 *
 * @module dsh-fork-merge/projection
 */

/** Marker that distinguishes a fork seed from a compaction seed. */
const FORK_SEED_TYPE = 'session/end-seed'

/** Text block types that may carry user-visible prose. */
const TEXT_BLOCK = 'text'

/** Cap per-field evidence text so one huge tool result cannot dominate. */
export const EVIDENCE_TEXT_LIMIT = 1200

/** Cap the number of tool calls retained as structured evidence. */
export const EVIDENCE_TOOL_LIMIT = 80

/** Cap command/path lists so the packet stays readable. */
export const EVIDENCE_LIST_LIMIT = 40

/**
 * Render one content block to a bounded string, preserving tool-call identity
 * and dropping binary payloads. Reasoning blocks are intentionally omitted:
 * they are the branch's private scratchpad, not a deliverable.
 *
 * @param {unknown} block - a message content block.
 * @param {number} limit - maximum characters for this block.
 * @returns {string} the bounded rendering, or '' for a non-visible block.
 */
export function renderBlock(block, limit = EVIDENCE_TEXT_LIMIT) {
  if (typeof block !== 'object' || block === null) return ''
  const record = /** @type {Record<string, unknown>} */ (block)
  switch (record.type) {
    case TEXT_BLOCK:
      return clampText(typeof record.text === 'string' ? record.text : '', limit)
    case 'tool-call':
      return clampText(
        `[tool-call ${String(record.name ?? 'unknown')}] ${typeof record.arguments === 'string' ? record.arguments : ''}`,
        limit,
      )
    case 'tool-result':
      return renderContent(record.content, limit)
    case 'image':
      return '[image attachment omitted]'
    case 'file':
      return '[file attachment omitted]'
    case 'reasoning':
      return ''
    default:
      return ''
  }
}

/**
 * Clamp text to a character budget, keeping both ends because the tail of a
 * tool result often carries the decisive error line.
 *
 * @param {string} text - raw text.
 * @param {number} limit - maximum characters.
 * @returns {string} the clamped text.
 */
export function clampText(text, limit = EVIDENCE_TEXT_LIMIT) {
  if (text.length <= limit) return text
  const head = Math.max(1, Math.floor(limit * 0.7))
  const tail = Math.max(1, limit - head - 16)
  return `${text.slice(0, head)}\n…[truncated]…\n${text.slice(-tail)}`
}

/**
 * Render a message's content array to bounded text.
 *
 * @param {unknown} content - a content block array.
 * @param {number} limit - maximum characters for the whole message.
 * @returns {string} rendered text.
 */
export function renderContent(content, limit = EVIDENCE_TEXT_LIMIT) {
  if (!Array.isArray(content)) return ''
  const parts = content.map((block) => renderBlock(block, limit)).filter((part) => part !== '')
  return clampText(parts.join('\n'), limit)
}

/**
 * Read the fork boundary from a branch's event log.
 *
 * Fork seeds carry `data.inherited === true`; compaction and reload seeds carry
 * the same event type with `data: {}` and MUST NOT be mistaken for a fork.
 *
 * @param {readonly unknown[]} events - the branch's full event log.
 * @returns {{ seq: number, index: number } | undefined} fork marker location.
 */
export function findForkMarker(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (typeof event !== 'object' || event === null) continue
    const record = /** @type {Record<string, unknown>} */ (event)
    if (record.type !== FORK_SEED_TYPE) continue
    const data = record.data
    if (typeof data !== 'object' || data === null) continue
    if (/** @type {Record<string, unknown>} */ (data).inherited !== true) continue
    return { seq: Number(record.seq), index }
  }
  return undefined
}

/**
 * Validate that one session is a fork of another and return the branch's own
 * (non-inherited) events.
 *
 * `inspection.inheritedEventCount` is authoritative for the cut; the marker is
 * cross-checked so a compaction-only session is rejected rather than silently
 * projected as if it were a fork.
 *
 * @param {{ meta: { id: string, parentSession?: string }, inheritedEventCount: number, events: readonly unknown[] }} inspection - branch inspection.
 * @param {string} parentSessionId - the session issuing the merge.
 * @returns {{ parentSessionId: string, branchSessionId: string, inheritedEventCount: number, forkSeq: number, branchEvents: readonly unknown[], allEvents: readonly unknown[] }} validated lineage and slice.
 * @throws {Error} with a user-facing `code` when lineage is invalid.
 */
export function selectBranchSlice(inspection, parentSessionId) {
  const meta = inspection?.meta
  const events = Array.isArray(inspection?.events) ? inspection.events : []
  if (meta === undefined || typeof meta.id !== 'string') {
    throw mergeError('branch/invalid', 'The branch session could not be inspected.')
  }
  if (meta.parentSession !== parentSessionId) {
    throw mergeError(
      'branch/not-child',
      `Session "${meta.id}" is not a fork of this session, so it cannot be merged into it.`,
    )
  }
  const marker = findForkMarker(events)
  if (marker === undefined) {
    throw mergeError(
      'branch/no-fork-marker',
      `Session "${meta.id}" has no inherited fork marker; refusing to treat compaction history as a fork.`,
    )
  }
  const inheritedEventCount = Number(inspection.inheritedEventCount)
  if (!Number.isSafeInteger(inheritedEventCount) || inheritedEventCount < 0 || inheritedEventCount > events.length) {
    throw mergeError(
      'branch/invalid-cut',
      `Session "${meta.id}" reports an invalid inherited event count (${String(inspection.inheritedEventCount)}).`,
    )
  }
  // Real fork seeds: copied prefix 0..boundary, marker at index boundary+1, and
  // `inheritedEventCount` counts only the copied prefix, so the marker sits AT
  // that index. Synthetic closers follow the marker; real branch work begins at
  // the first `turn/start` after it.
  if (marker.index !== inheritedEventCount) {
    throw mergeError(
      'branch/inconsistent-cut',
      `Session "${meta.id}" fork marker is at event index ${marker.index} but the inherited prefix length is ${inheritedEventCount}.`,
    )
  }
  if (meta.origin === 'subagent') {
    throw mergeError(
      'branch/subagent',
      `Session "${meta.id}" is a subagent session; merge only supports ordinary fork sessions.`,
    )
  }
  const afterMarker = events.slice(marker.index + 1)
  const firstTurn = afterMarker.findIndex((event) => isTurnStart(event))
  const branchEvents = firstTurn === -1 ? [] : afterMarker.slice(firstTurn)
  return {
    parentSessionId,
    branchSessionId: meta.id,
    inheritedEventCount,
    forkSeq: marker.seq,
    branchEvents,
    allEvents: events,
  }
}

/** Event type test for a real branch turn boundary. */
function isTurnStart(event) {
  return typeof event === 'object' && event !== null && /** @type {Record<string, unknown>} */ (event).type === 'turn/start'
}

/**
 * Build a deterministic evidence projection for one branch slice.
 *
 * This is the "what actually happened" layer: it is computed from full events,
 * never from the lossy `session-reference` projection, and it is what makes the
 * packet's file and command claims checkable.
 *
 * @param {readonly unknown[]} branchEvents - events owned by the branch.
 * @param {readonly unknown[]} allEvents - full branch log (for tool-call context).
 * @returns {{ toolCalls: Array<object>, files: string[], filesWritten: string[], commands: string[], assistantTexts: string[], userTexts: string[], errors: string[], eventCount: number, lastSeq: number }} evidence.
 */
export function projectEvidence(branchEvents, allEvents = branchEvents) {
  const files = new Set()
  const filesWritten = new Set()
  const commands = new Set()
  const assistantTexts = []
  const userTexts = []
  const errors = []
  const toolCalls = []
  /** @type {Map<string, { name: string, arguments: string, seq: number }>} */
  const callsById = new Map()

  for (const event of branchEvents) {
    if (typeof event !== 'object' || event === null) continue
    const record = /** @type {Record<string, unknown>} */ (event)
    const type = record.type
    const data = record.data
    if (typeof data !== 'object' || data === null) continue
    const payload = /** @type {Record<string, unknown>} */ (data)

    if (type === 'assistant/message') {
      const message = payload.message
      if (typeof message !== 'object' || message === null) continue
      const messageRecord = /** @type {Record<string, unknown>} */ (message)
      const text = renderContent(messageRecord.content, EVIDENCE_TEXT_LIMIT)
      if (text !== '') {
        assistantTexts.push(text)
        // Deliberately no collectPaths(prose): paths discussed in prose are not
        // evidence of files the branch worked on.
      }
      if (Array.isArray(messageRecord.content)) {
        for (const block of messageRecord.content) {
          if (typeof block !== 'object' || block === null) continue
          const blockRecord = /** @type {Record<string, unknown>} */ (block)
          if (blockRecord.type !== 'tool-call') continue
          const callId = String(blockRecord.id ?? '')
          if (callId === '') continue
          const entry = {
            name: String(blockRecord.name ?? 'unknown'),
            arguments: typeof blockRecord.arguments === 'string' ? clampText(blockRecord.arguments, 600) : '',
            seq: Number(record.seq),
          }
          callsById.set(callId, entry)
          if (toolCalls.length < EVIDENCE_TOOL_LIMIT) toolCalls.push({ ...entry, callId, result: undefined })
          const writeLike = WRITE_TOOL.test(entry.name)
          collectPaths(entry.arguments, writeLike ? filesWritten : files, writeLike ? 'write' : 'read')
          collectCommand(entry.name, entry.arguments, commands, filesWritten)
        }
      }
      continue
    }

    if (type === 'tool/call') {
      const callId = String(payload.callId ?? '')
      const entry = {
        name: String(payload.name ?? 'unknown'),
        arguments: typeof payload.arguments === 'string' ? clampText(payload.arguments, 600) : '',
        seq: Number(record.seq),
      }
      if (callId !== '') callsById.set(callId, entry)
      if (!toolCalls.some((call) => call.callId === callId)) {
        if (toolCalls.length < EVIDENCE_TOOL_LIMIT) toolCalls.push({ ...entry, callId, result: undefined })
      }
      {
        const writeLike = WRITE_TOOL.test(entry.name)
        collectPaths(entry.arguments, writeLike ? filesWritten : files, writeLike ? 'write' : 'read')
      }
      collectCommand(entry.name, entry.arguments, commands, filesWritten)
      continue
    }

    if (type === 'tool/result') {
      const message = payload.message
      if (typeof message !== 'object' || message === null) continue
      const messageRecord = /** @type {Record<string, unknown>} */ (message)
      const callId = String(messageRecord.toolCallId ?? '')
      const text = renderContent(messageRecord.content, EVIDENCE_TEXT_LIMIT)
      const isError = messageRecord.isError === true || payload.error !== undefined
      const call = callsById.get(callId)
      const target = toolCalls.find((entry) => entry.callId === callId)
      if (target !== undefined) {
        target.result = {
          text,
          isError,
          ...(isError ? { error: errorText(payload.error) } : {}),
        }
      }
      if (isError) errors.push(`${call?.name ?? 'tool'}: ${errorText(payload.error) || text || 'failed'}`)
      collectPaths(text, files, 'result')
      continue
    }

    if (type === 'user/message') {
      const source = payload.source
      if (typeof source !== 'object' || source === null) continue
      const kind = /** @type {Record<string, unknown>} */ (source).kind
      if (kind !== 'user') continue
      const text = renderContent(payload.content, EVIDENCE_TEXT_LIMIT)
      if (text !== '') {
        userTexts.push(text)
        // No prose path extraction; see collectPaths() doc.
      }
      continue
    }

    if (type === 'turn/end') {
      const reason = payload.reason
      if (typeof reason !== 'object' || reason === null) continue
      const kind = /** @type {Record<string, unknown>} */ (reason).kind
      if (kind === 'error' || kind === 'aborted' || kind === 'blocked' || kind === 'max-tokens') {
        errors.push(`turn ended: ${String(kind)}`)
      }
    }
  }

  const last = branchEvents.at(-1)
  // A write target is also an observed file; dedupe so inline lists don't repeat.
  for (const file of filesWritten) files.add(file)
  const allFiles = dedupePaths(files)
  const dedupedWritten = dedupePaths(filesWritten)
  // Prefer the absolute spelling of a written file when the same target was
  // also observed absolutely (shell redirection is usually relative).
  const written = dedupedWritten.map((path) => {
    if (path.startsWith('/')) return path
    const absolute = allFiles.find((candidate) => candidate.startsWith('/') && candidate.endsWith(path))
    return absolute ?? path
  })
  return {
    toolCalls,
    files: allFiles.slice(0, EVIDENCE_LIST_LIMIT),
    filesWritten: written.slice(0, EVIDENCE_LIST_LIMIT),
    commands: [...commands].slice(0, EVIDENCE_LIST_LIMIT),
    assistantTexts,
    userTexts,
    errors,
    eventCount: branchEvents.length,
    lastSeq: typeof last === 'object' && last !== null ? Number(/** @type {Record<string, unknown>} */ (last).seq) : -1,
  }
}

/**
 * Paths that are almost never the subject of a merge packet.
 * These appear in tool output constantly (temp files, package paths, build dirs)
 * and would otherwise crowd the inline budget.
 */
const PATH_NOISE = [
  /^\/var\/folders\//u,
  /^\/private\/var\/folders\//u,
  /(?:^|\/)node_modules(?:\/|$)/u,
  /^\/opt\//u,
  /^\/Applications\//u,
  /^\/System\//u,
  /^\/Library\//u,
  /^\/usr\//u,
  /^\/bin\//u,
  /^\/sbin\//u,
  /^\/etc\//u,
  /^\/dev\//u,
  /\/dsh-subprocess-[^/]*\.log$/u,
  /\/dsh-spill-[^/]*\//u,
  /\.(?:tmp|lock|swp|pid)$/u,
]

/** Package-spec shapes such as `@scope/pkg` or `pkg@1.2.3`. */
const PACKAGE_SPEC = /^@?[\w.-]+(?:\/[\w.-]+)?@[\w.^-]+$/u

/** Tool names whose arguments point at a file the branch actually wrote. */
const WRITE_TOOL = /(?:^|[^a-z])(?:write|edit|patch|create|delete|remove|rename|move|copy|append|touch)(?:[^a-z]|$)/iu

/**
 * Extract write targets from a shell command: `> path`, `>> path`, `tee path`.
 * A redirection is real evidence that the branch wrote that file, which is
 * stronger than a path merely appearing in output.
 *
 * @param {string} command - shell command line.
 * @param {Set<string>} into - accumulator.
 * @returns {void}
 */
export function collectShellWriteTargets(command, into) {
  if (command === '') return
  const patterns = [
    /(?:^|[^>])>>?\s*["']?([^\s"'|;&]+\.[A-Za-z0-9][\w.-]*)/gu,
    /\btee\s+(?:-a\s+|-i\s+)*["']?([^\s"'|;&]+\.[A-Za-z0-9][\w.-]*)/gu,
  ]
  for (const pattern of patterns) {
    for (const match of command.matchAll(pattern)) {
      const candidate = match[1]
      if (candidate === undefined) continue
      if (candidate.startsWith('/dev/')) continue
      if (isPathNoise(candidate)) continue
      into.add(candidate)
      if (into.size >= EVIDENCE_LIST_LIMIT) return
    }
  }
}

/**
 * Extract likely source files from ONE explicitly classified text source.
 *
 * Sources are classified by the caller: `write` (a mutating tool's arguments),
 * `read` (a read tool's arguments), `result` (tool output), `prose` (human or
 * assistant natural language). Prose is deliberately NOT collected: it is the
 * dominant noise source, and a path mentioned in prose is not evidence of work.
 *
 * @param {string} text - text to scan.
 * @param {Set<string>} into - accumulator.
 * @param {'write' | 'read' | 'result'} source - classified source kind.
 * @returns {void}
 */
function collectPaths(text, into, source) {
  if (text === '') return
  const matches = text.matchAll(/(?:^|[\s"'(=])((?:\.{1,2}\/|\/)?[\w@+-]+(?:\/[\w@+-]+)+\.[A-Za-z0-9][\w.-]*)/gu)
  for (const match of matches) {
    const candidate = match[1]
    if (candidate === undefined) continue
    if (candidate.length > 300) continue
    if (isPathNoise(candidate)) continue
    if (candidate.endsWith('.')) continue
    // A tool result can mention any path; a write/read argument is stronger
    // evidence, but both must survive the noise filter.
    if (source === 'result' && candidate.split('/').length < 2) continue
    into.add(candidate)
    if (into.size >= EVIDENCE_LIST_LIMIT) return
  }
}

/**
 * Collapse duplicate spellings of the same file.
 *
 * A branch often reports both `/tmp/work/parser.js` (tool result) and
 * `parser.js` (shell redirection). Both are the same target; keeping one keeps
 * the inline list readable.
 *
 * @param {Iterable<string>} paths - raw paths.
 * @returns {string[]} deduped paths, preferring absolute spellings.
 */
export function dedupePaths(paths) {
  const bySuffix = new Map()
  for (const path of paths) {
    if (path === '') continue
    const normalized = path.replace(/^\.\//u, '')
    // Prefer the longest (most absolute) spelling for each basename suffix.
    let matchedKey
    for (const key of bySuffix.keys()) {
      if (normalized.endsWith(key) || key.endsWith(normalized)) {
        matchedKey = key
        break
      }
    }
    if (matchedKey === undefined) {
      bySuffix.set(normalized, normalized)
      continue
    }
    const existing = bySuffix.get(matchedKey)
    if (normalized.length > existing.length) {
      bySuffix.delete(matchedKey)
      bySuffix.set(normalized, normalized)
    }
  }
  return [...bySuffix.values()]
}

/**
 * Whether a candidate path is known noise.
 *
 * @param {string} candidate - path candidate.
 * @returns {boolean} true when it should be dropped.
 */
function isPathNoise(candidate) {
  if (PACKAGE_SPEC.test(candidate)) return true
  return PATH_NOISE.some((pattern) => pattern.test(candidate))
}

/**
 * Recognize shell-like tool invocations and keep the command line.
 *
 * @param {string} name - tool name.
 * @param {string} args - raw tool arguments.
 * @param {Set<string>} into - accumulator.
 */
function collectCommand(name, args, into, writtenFiles) {
  const normalized = name.toLowerCase()
  const looksLikeShell = normalized.includes('bash') || normalized.includes('shell') || normalized.includes('terminal') || normalized.includes('exec')
  if (!looksLikeShell || args === '') return
  let command = ''
  try {
    const parsed = JSON.parse(args)
    if (typeof parsed === 'object' && parsed !== null) {
      const record = /** @type {Record<string, unknown>} */ (parsed)
      command = String(record.command ?? record.cmd ?? record.script ?? record.input ?? '')
    }
  } catch {
    command = args
  }
  command = command.trim()
  if (command === '') return
  into.add(clampText(command, 300))
  if (writtenFiles !== undefined) collectShellWriteTargets(command, writtenFiles)
}

/**
 * Render one error value to a short line.
 *
 * @param {unknown} error - error payload.
 * @returns {string} rendered error.
 */
function errorText(error) {
  if (typeof error === 'string') return error
  if (typeof error !== 'object' || error === null) return ''
  const record = /** @type {Record<string, unknown>} */ (error)
  return [record.name, record.code, record.reason].filter((part) => typeof part === 'string' && part !== '').join(': ')
}

/**
 * Extract recent parent-session conversation snippets for conflict detection.
 * Injected merge/revocation notices and non-user context are skipped.
 *
 * @param {readonly unknown[]} events - parent session events.
 * @param {number} [limit] - maximum snippets.
 * @returns {string[]} recent parent text snippets, oldest first.
 */
export function recentParentContext(events, limit = 12) {
  const out = []
  for (const event of events) {
    if (typeof event !== 'object' || event === null) continue
    const record = /** @type {Record<string, unknown>} */ (event)
    if (record.type !== 'user/message' && record.type !== 'assistant/message') continue
    const data = record.data
    if (typeof data !== 'object' || data === null) continue
    const payload = /** @type {Record<string, unknown>} */ (data)
    if (record.type === 'user/message') {
      const source = payload.source
      if (typeof source !== 'object' || source === null) continue
      const kind = /** @type {Record<string, unknown>} */ (source).kind
      if (kind !== 'user') continue
      const text = renderContent(payload.content, 600)
      if (text !== '') out.push(`[parent user] ${text}`)
    } else {
      const message = payload.message
      if (typeof message !== 'object' || message === null) continue
      const text = renderContent(/** @type {Record<string, unknown>} */ (message).content, 600)
      if (text !== '') out.push(`[parent assistant] ${text}`)
    }
  }
  return out.slice(-limit)
}

/**
 * Build a user-facing merge error carrying a stable code.
 *
 * @param {string} code - stable failure code.
 * @param {string} message - human-readable explanation.
 * @returns {Error & { code: string }} the error.
 */
export function mergeError(code, message) {
  const error = new Error(message)
  error.name = 'ForkMergeError'
  error.code = code
  return error
}

/**
 * Extract a plain text prompt body from an assistant-message-like object.
 *
 * @param {unknown} message - message value.
 * @returns {string} text content.
 */
export function textOfMessage(message) {
  if (typeof message !== 'object' || message === null) return ''
  return renderContent(/** @type {Record<string, unknown>} */ (message).content, Number.MAX_SAFE_INTEGER)
}
