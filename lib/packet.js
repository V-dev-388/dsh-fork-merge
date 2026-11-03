/**
 * Merge packet schema, validation, normalization, and Markdown rendering.
 *
 * The packet has two faces over one source of truth: a machine-readable JSON
 * document (idempotency, staleness, later L2 conflict detection) and a compact
 * Markdown body that is what actually reaches the parent model. The Markdown
 * body is budgeted; the JSON keeps the full detail behind a `read:` pointer.
 *
 * @module dsh-fork-merge/packet
 */

/** Version of the packet JSON contract. */
export const PACKET_SCHEMA_VERSION = 1

/** Maximum characters of packet body injected inline. */
export const INLINE_BODY_LIMIT = 1800

/** Maximum length of a packet title. */
const TITLE_LIMIT = 120

/** Allowed overall outcomes. */
export const STATUSES = /** @type {const} */ (['completed', 'partial', 'failed'])

/**
 * Build a packet skeleton with a stable identity.
 *
 * @param {object} input - packet identity and evidence.
 * @param {string} input.requestId - stable merge request id.
 * @param {string} input.draftSessionId - session where the draft was requested.
 * @param {string} input.parentSessionId - target session.
 * @param {string} input.branchSessionId - source branch session.
 * @param {number} input.forkSeq - seq of the inherited marker in the branch.
 * @param {number} input.inheritedEventCount - inherited prefix length.
 * @param {number} input.sourceThroughSeq - branch log end at draft time.
 * @param {number} input.targetThroughSeq - parent log end at draft time.
 * @param {string} input.createdAt - ISO timestamp.
 * @param {object} input.evidence - deterministic projection.
 * @returns {object} packet.
 */
export function createPacket(input) {
  return {
    schemaVersion: PACKET_SCHEMA_VERSION,
    requestId: input.requestId,
    draftSessionId: input.draftSessionId,
    parentSessionId: input.parentSessionId,
    branchSessionId: input.branchSessionId,
    forkSeq: input.forkSeq,
    inheritedEventCount: input.inheritedEventCount,
    sourceThroughSeq: input.sourceThroughSeq,
    targetThroughSeq: input.targetThroughSeq,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    draftRevision: 1,
    status: 'partial',
    title: '',
    conclusions: [],
    decisions: [],
    artifacts: [],
    files: input.evidence.files,
    filesWritten: input.evidence.filesWritten ?? input.evidence.files,
    commands: input.evidence.commands,
    unresolved: [],
    nextSteps: [],
    evidence: {
      eventCount: input.evidence.eventCount,
      lastSeq: input.evidence.lastSeq,
      toolCallCount: input.evidence.toolCalls.length,
      errorCount: input.evidence.errors.length,
      toolCalls: input.evidence.toolCalls,
      errors: input.evidence.errors,
    },
    delivery: {
      state: 'draft',
      attempts: 0,
    },
  }
}

/**
 * Validate and normalize one packet. Unknown fields are dropped; malformed
 * required fields throw so a corrupted draft cannot reach delivery.
 *
 * @param {unknown} value - candidate packet.
 * @returns {object} normalized packet.
 * @throws {Error} when the packet is not a valid merge packet.
 */
export function normalizePacket(value) {
  if (typeof value !== 'object' || value === null) throw packetError('packet is not an object')
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.schemaVersion !== PACKET_SCHEMA_VERSION) throw packetError(`unsupported schemaVersion ${String(record.schemaVersion)}`)
  const requestId = requireString(record.requestId, 'requestId')
  const parentSessionId = requireString(record.parentSessionId, 'parentSessionId')
  const branchSessionId = requireString(record.branchSessionId, 'branchSessionId')
  const status = STATUSES.includes(/** @type {any} */ (record.status)) ? record.status : 'partial'
  const delivery = typeof record.delivery === 'object' && record.delivery !== null ? /** @type {Record<string, unknown>} */ (record.delivery) : {}
  return {
    schemaVersion: PACKET_SCHEMA_VERSION,
    requestId,
    draftSessionId: typeof record.draftSessionId === 'string' ? record.draftSessionId : parentSessionId,
    parentSessionId,
    branchSessionId,
    forkSeq: requireNumber(record.forkSeq, 'forkSeq'),
    inheritedEventCount: requireNumber(record.inheritedEventCount, 'inheritedEventCount'),
    sourceThroughSeq: requireNumber(record.sourceThroughSeq, 'sourceThroughSeq'),
    targetThroughSeq: requireCursor(record.targetThroughSeq, 'targetThroughSeq'),
    createdAt: requireString(record.createdAt, 'createdAt'),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : requireString(record.createdAt, 'createdAt'),
    draftRevision: Math.max(1, Number(record.draftRevision) || 1),
    ...(record.draftMode === 'model' || record.draftMode === 'deterministic' ? { draftMode: record.draftMode } : {}),
    status,
    title: clampText(requireString(record.title, 'title'), TITLE_LIMIT),
    conclusions: stringList(record.conclusions),
    decisions: decisionList(record.decisions),
    artifacts: artifactList(record.artifacts),
    files: stringList(record.files),
    filesWritten: stringList(record.filesWritten),
    commands: stringList(record.commands),
    unresolved: stringList(record.unresolved),
    nextSteps: stringList(record.nextSteps),
    claims: claimList(record.claims),
    evidence: evidenceValue(record.evidence),
    delivery: {
      state:
        delivery.state === 'delivered'
          ? 'delivered'
          : delivery.state === 'revoked'
            ? 'revoked'
            : delivery.state === 'cancelled'
              ? 'cancelled'
              : 'draft',
      attempts: Math.max(0, Number(delivery.attempts) || 0),
      ...(typeof delivery.messageId === 'string' ? { messageId: delivery.messageId } : {}),
      ...(typeof delivery.deliveredAt === 'string' ? { deliveredAt: delivery.deliveredAt } : {}),
      ...(typeof delivery.replacementSeq === 'number' ? { replacementSeq: delivery.replacementSeq } : {}),
      ...(typeof delivery.surfaceRange === 'object' && delivery.surfaceRange !== null
        ? { surfaceRange: delivery.surfaceRange }
        : {}),
      ...(typeof delivery.lastError === 'string' ? { lastError: delivery.lastError } : {}),
    },
  }
}

/**
 * Apply a model-generated body to an existing packet, preserving identity and
 * evidence. Invalid or missing semantic fields degrade to empty lists.
 *
 * @param {object} packet - base packet.
 * @param {unknown} body - parsed model JSON.
 * @param {string} updatedAt - ISO timestamp.
 * @returns {object} the merged packet.
 */
export function applyDraft(packet, body, updatedAt) {
  const record = typeof body === 'object' && body !== null ? /** @type {Record<string, unknown>} */ (body) : {}
  return {
    ...packet,
    updatedAt,
    status: STATUSES.includes(/** @type {any} */ (record.status)) ? record.status : 'partial',
    title: clampText(typeof record.title === 'string' && record.title.trim() !== '' ? record.title.trim() : defaultTitle(packet), TITLE_LIMIT),
    conclusions: stringList(record.conclusions),
    decisions: decisionList(record.decisions),
    artifacts: artifactList(record.artifacts),
    unresolved: stringList(record.unresolved),
    nextSteps: stringList(record.nextSteps),
    claims: claimList(record.claims),
    delivery: { ...packet.delivery, state: 'draft', lastError: undefined },
  }
}

/**
 * Render the packet's compact model-facing body. This text is what is injected;
 * it deliberately carries a `read:` pointer for the full evidence.
 *
 * @param {object} packet - normalized packet.
 * @param {object} options - rendering options.
 * @param {string} [options.packetPath] - host path of the JSON packet.
 * @param {string} [options.evidencePath] - host path of the evidence file.
 * @param {number} [options.limit] - inline character budget.
 * @returns {string} Markdown body.
 */
export function renderPacket(packet, options = {}) {
  const limit = options.limit ?? INLINE_BODY_LIMIT
  const statusLabel = packet.status === 'completed' ? '✅ 完成' : packet.status === 'failed' ? '❌ 失败' : '⚠️ 部分完成'
  const header = [
    `## 分支收束：${packet.title}`,
    '',
    `**来源**：${packet.branchSessionId}（分叉自本会话 seq ${packet.forkSeq}）`,
    `**状态**：${statusLabel}`,
    `**收束 ID**：\`${packet.requestId}\``,
    '',
  ]
  const files = packet.filesWritten.length > 0 ? packet.filesWritten : packet.files
  // Artifacts and files are the same information: merge them into one section.
  // A note attached to an artifact becomes a suffix on that file line; notes
  // without a matching file are listed as standalone artifacts.
  const notesByPath = new Map()
  for (const artifact of packet.artifacts) {
    if (artifact.note !== '') notesByPath.set(artifact.path, artifact.note)
  }
  const fileEntries = files.map((file) => (notesByPath.has(file) ? `${file}：${notesByPath.get(file)}` : file))
  const seen = new Set(files)
  for (const artifact of packet.artifacts) {
    if (seen.has(artifact.path)) continue
    seen.add(artifact.path)
    fileEntries.push(artifact.note === '' ? artifact.path : `${artifact.path}：${artifact.note}`)
  }
  const sections = [
    { title: '### 结论', items: packet.conclusions, empty: '（模型未给出结论，见证据）', priority: 1 },
    { title: '### 关键决策', items: packet.decisions.map(decisionLine), empty: '（未记录关键决策）', priority: 3 },
    { title: '### 改动的文件 / 产物', items: fileEntries, empty: '（未记录到文件或产物）', priority: 1, pathLike: true },
    { title: '### 跑过的命令', items: packet.commands.map((command) => clampText(command, 160)), empty: '（未记录到命令）', priority: 2 },
    { title: '### 未解决 / 有分歧', items: packet.unresolved, empty: '（无）', priority: 4 },
    { title: '### 若要继续', items: packet.nextSteps, empty: '（无）', priority: 5 },
  ]

  const pointerLines = []
  if (options.packetPath !== undefined) pointerLines.push(`- 完整收束包：read:${options.packetPath}`)
  if (options.evidencePath !== undefined) pointerLines.push(`- 原始证据：read:${options.evidencePath}`)
  const pointerText = pointerLines.length === 0 ? '' : `\n### 完整材料\n${pointerLines.join('\n')}\n`
  const conflictText = renderConflicts(packet.claims)
  const tail = `${conflictText}${pointerText}`

  // Section-aware rendering: keep the header, then fit sections by priority.
  // A list that does not fit is compressed (count + first few + pointer), never
  // cut mid-path.
  const headerText = header.join('\n')
  let remaining = limit - headerText.length - tail.length - 2
  if (remaining < 0) {
    // Even the header plus pointers exceed the budget; keep them intact and
    // truncate only the header text itself.
    return `${clampText(headerText, Math.max(1, limit - tail.length))}${tail}`.trimEnd()
  }

  const rendered = []
  const deferred = []
  for (const section of [...sections].sort((a, b) => a.priority - b.priority)) {
    const full = renderSection(section, section.items.length)
    const cost = full.join('\n').length + 1
    if (cost <= remaining) {
      rendered.push({ section, lines: full, order: sections.indexOf(section) })
      remaining -= cost
      continue
    }
    deferred.push({ section, order: sections.indexOf(section) })
  }

  // Second pass: compress deferred lists to a count + a few examples.
  for (const { section, order } of deferred) {
    if (remaining <= 0) continue
    const compressed = renderSection(section, fittingCount(section, remaining))
    rendered.push({ section, lines: compressed, order })
    remaining -= compressed.join('\n').length + 1
  }

  const body = [
    headerText,
    ...rendered.sort((a, b) => a.order - b.order).flatMap((entry) => [...entry.lines, '']),
  ].join('\n')
  return `${body}${tail}`.trimEnd()
}

/**
 * Render one section, with `shown` list entries.
 *
 * @param {object} section - section definition.
 * @param {number} shown - how many entries to include.
 * @returns {string[]} lines.
 */
function renderSection(section, shown) {
  const lines = [section.title]
  const items = section.items
  if (items.length === 0) {
    lines.push(`- ${section.empty}`)
    return lines
  }
  const visible = items.slice(0, Math.max(0, shown))
  for (const item of visible) {
    if (section.pathLike !== true) {
      lines.push(`- ${item}`)
    } else if (item.includes('：')) {
      const [path, ...rest] = item.split('：')
      lines.push(`- \`${path}\`：${rest.join('：')}`)
    } else {
      lines.push(`- \`${item}\``)
    }
  }
  if (shown < items.length) {
    lines.push(`- …共 ${items.length} 个，此处显示前 ${visible.length} 个；完整列表见 packet.json / evidence.jsonl`)
  }
  return lines
}

/**
 * Estimate how many entries fit in a remaining budget for one section.
 *
 * @param {object} section - section definition.
 * @param {number} remaining - remaining characters.
 * @returns {number} entry count to show.
 */
function fittingCount(section, remaining) {
  const overhead = section.title.length + 80
  let used = overhead
  let count = 0
  for (const item of section.items) {
    const cost = (section.pathLike === true ? item.length + 5 : item.length + 3) + 1
    if (used + cost > remaining) break
    used += cost
    count += 1
  }
  return count
}

/**
 * Render one decision line.
 *
 * @param {object} item - decision.
 * @returns {string} line.
 */
function decisionLine(item) {
  const reason = item.reason === '' ? '未说明理由' : item.reason
  const alternatives = item.alternatives === '' ? '' : `；未选：${item.alternatives}`
  return `**${item.decision}**：${reason}${alternatives}`
}

/**
 * Render one artifact line.
 *
 * @param {object} item - artifact.
 * @returns {string} line.
 */
function artifactLine(item) {
  return item.note === '' ? `\`${item.path}\`` : `\`${item.path}\`：${item.note}`
}

/**
 * Render structured claim conflicts as an explicit user-decision block.
 *
 * Two states are rendered differently, because they mean different things to
 * the model: an arbitrated claim is authoritative ("use this value"), while a
 * pending one must not be silently chosen. Rendering both as "pending" loses
 * the entire point of the L2 arbitration step.
 *
 * @param {Array<object>} claims - normalized claims.
 * @returns {string} Markdown section, or '' when there is no conflict.
 */
export function renderConflicts(claims) {
  const conflicts = (claims ?? []).filter((claim) => claim.conflict === true)
  if (conflicts.length === 0) return ''
  const isResolved = (claim) => typeof claim.resolvedValue === 'string' && claim.resolvedValue !== ''
  const resolved = conflicts.filter(isResolved)
  const pending = conflicts.filter((claim) => !isResolved(claim))
  const lines = []
  if (resolved.length > 0) {
    lines.push('', '### ✅ 已裁决冲突（以此为准）', '')
    for (const claim of resolved) {
      lines.push(`- **${claim.key}**：采用「${claim.resolvedValue}」（来源：${resolutionLabel(claim.resolution)}）`)
    }
  }
  if (pending.length > 0) {
    lines.push('', '### ⚠️ 可检测冲突（需人工裁决）', '')
    for (const claim of pending) {
      lines.push(`- **${claim.key}**：主会话「${claim.parentValue}」｜分支「${claim.branchValue}」`)
    }
    lines.push('', '> 未裁决前不要自行采用任一值；请运行 `/merge-resolve` 选择。')
  }
  return lines.join('\n')
}

/**
 * Human-readable label for a recorded arbitration choice.
 *
 * @param {string} [resolution] - one of `RESOLUTIONS`.
 * @returns {string} label.
 */
function resolutionLabel(resolution) {
  switch (resolution) {
    case 'parent':
      return '主会话'
    case 'branch':
      return '分支'
    case 'both':
      return '两者并存'
    case 'custom':
      return '人工指定'
    default:
      return '人工裁决'
  }
}

/**
 * Render the human-facing Markdown file.
 *
 * @param {object} packet - normalized packet.
 * @returns {string} full Markdown document.
 */
export function renderPacketFile(packet) {
  const body = renderPacket(packet, { limit: Number.MAX_SAFE_INTEGER })
  return [
    `# 收束包 ${packet.requestId}`,
    '',
    `- 主会话：${packet.parentSessionId}`,
    `- 分支：${packet.branchSessionId}`,
    `- 分支快照：seq ${packet.sourceThroughSeq}`,
    `- 主会话快照：seq ${packet.targetThroughSeq}`,
    `- 草稿版本：${packet.draftRevision}`,
    `- 投递状态：${packet.delivery.state}`,
    `- 生成时间：${packet.createdAt}`,
    '',
    body,
    '',
  ].join('\n')
}

/**
 * Compare two packet snapshots for staleness.
 *
 * @param {object} packet - stored packet.
 * @param {{ sourceThroughSeq: number, targetThroughSeq: number }} current - current cursors.
 * @returns {{ stale: boolean, reasons: string[] }} staleness result.
 */
export function packetStaleness(packet, current) {
  const reasons = []
  if (packet.sourceThroughSeq !== current.sourceThroughSeq) {
    reasons.push(`分支在起草后新增了事件（${packet.sourceThroughSeq} → ${current.sourceThroughSeq}）`)
  }
  if (packet.targetThroughSeq !== current.targetThroughSeq) {
    reasons.push(`主会话在起草后新增了事件（${packet.targetThroughSeq} → ${current.targetThroughSeq}）`)
  }
  return { stale: reasons.length > 0, reasons }
}

/**
 * Build the default title from the packet identity.
 *
 * @param {object} packet - packet.
 * @returns {string} title.
 */
function defaultTitle(packet) {
  return `分支 ${packet.branchSessionId.slice(-8)}`
}

/**
 * Normalize a string list, dropping blanks and duplicates.
 *
 * @param {unknown} value - candidate.
 * @returns {string[]} list.
 */
export function stringList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

/**
 * Normalize decisions.
 *
 * @param {unknown} value - candidate.
 * @returns {Array<{ decision: string, reason: string, alternatives: string }>} decisions.
 */
function decisionList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const record = /** @type {Record<string, unknown>} */ (item)
    const decision = typeof record.decision === 'string' ? record.decision.trim() : ''
    if (decision === '') continue
    out.push({
      decision,
      reason: typeof record.reason === 'string' ? record.reason.trim() : '',
      alternatives: typeof record.alternatives === 'string' ? record.alternatives.trim() : '',
    })
  }
  return out
}

/**
 * Normalize artifacts.
 *
 * @param {unknown} value - candidate.
 * @returns {Array<{ path: string, note: string }>} artifacts.
 */
function artifactList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string' && item.trim() !== '') {
      out.push({ path: item.trim(), note: '' })
      continue
    }
    if (typeof item !== 'object' || item === null) continue
    const record = /** @type {Record<string, unknown>} */ (item)
    const path = typeof record.path === 'string' ? record.path.trim() : ''
    if (path === '') continue
    out.push({ path, note: typeof record.note === 'string' ? record.note.trim() : '' })
  }
  return out
}

/**
 * Normalize structured claims used by L2 conflict detection.
 *
 * @param {unknown} value - candidate.
 * @returns {Array<object>} claims.
 */
export function claimList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const record = /** @type {Record<string, unknown>} */ (item)
    const key = typeof record.key === 'string' ? record.key.trim() : ''
    if (key === '') continue
    out.push({
      key,
      parentValue: typeof record.parentValue === 'string' ? record.parentValue.trim() : '',
      branchValue: typeof record.branchValue === 'string' ? record.branchValue.trim() : '',
      conflict: record.conflict === true,
      ...(typeof record.evidenceSeq === 'number' ? { evidenceSeq: record.evidenceSeq } : {}),
      // Human arbitration must survive a normalize round-trip; otherwise
      // confirmation would keep seeing the same conflict forever.
      ...(typeof record.resolvedValue === 'string' ? { resolvedValue: record.resolvedValue } : {}),
      ...(typeof record.resolution === 'string' ? { resolution: record.resolution } : {}),
    })
  }
  return out
}

/**
 * Normalize evidence payload.
 *
 * @param {unknown} value - candidate.
 * @returns {object} evidence.
 */
function evidenceValue(value) {
  if (typeof value !== 'object' || value === null) {
    return { eventCount: 0, lastSeq: -1, toolCallCount: 0, errorCount: 0, toolCalls: [], errors: [] }
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  return {
    eventCount: Number(record.eventCount) || 0,
    lastSeq: Number(record.lastSeq) || -1,
    toolCallCount: Number(record.toolCallCount) || 0,
    errorCount: Number(record.errorCount) || 0,
    toolCalls: Array.isArray(record.toolCalls) ? record.toolCalls.slice(0, 80) : [],
    errors: stringList(record.errors),
  }
}

/**
 * Render a bullet list with a fallback line.
 *
 * @param {string[]} items - list.
 * @param {string} empty - fallback.
 * @returns {string[]} lines.
 */
function bulletList(items, empty) {
  if (items.length === 0) return [`- ${empty}`]
  return items.map((item) => `- ${item}`)
}

/**
 * Render decision table lines.
 *
 * @param {Array<object>} decisions - decisions.
 * @returns {string[]} lines.
 */
function decisionLines(decisions) {
  if (decisions.length === 0) return ['- （未记录关键决策）']
  return decisions.map((item) => {
    const reason = item.reason === '' ? '未说明理由' : item.reason
    const alternatives = item.alternatives === '' ? '' : `；未选：${item.alternatives}`
    return `- **${item.decision}**：${reason}${alternatives}`
  })
}

/**
 * Render artifact lines.
 *
 * @param {Array<object>} artifacts - artifacts.
 * @returns {string[]} lines.
 */
function artifactLines(artifacts) {
  if (artifacts.length === 0) return ['- （未记录产物）']
  return artifacts.map((item) => (item.note === '' ? `- \`${item.path}\`` : `- \`${item.path}\`：${item.note}`))
}

/**
 * Clamp text with an ellipsis.
 *
 * @param {string} text - text.
 * @param {number} limit - limit.
 * @returns {string} clamped.
 */
function clampText(text, limit) {
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

/**
 * Require a non-empty string.
 *
 * @param {unknown} value - candidate.
 * @param {string} field - field name.
 * @returns {string} value.
 */
function requireString(value, field) {
  if (typeof value !== 'string' || value === '') throw packetError(`${field} must be a non-empty string`)
  return value
}

/**
 * Require a cursor: a non-negative integer, or -1 for "no events yet".
 *
 * @param {unknown} value - candidate.
 * @param {string} field - field name.
 * @returns {number} value.
 */
function requireCursor(value, field) {
  if (value === -1) return -1
  return requireNumber(value, field)
}

/**
 * Require a non-negative integer.
 *
 * @param {unknown} value - candidate.
 * @param {string} field - field name.
 * @returns {number} value.
 */
function requireNumber(value, field) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw packetError(`${field} must be a non-negative safe integer`)
  }
  return value
}

/**
 * Build a packet validation error.
 *
 * @param {string} message - detail.
 * @returns {Error} error.
 */
function packetError(message) {
  const error = new Error(`Invalid merge packet: ${message}`)
  error.name = 'MergePacketError'
  return error
}
