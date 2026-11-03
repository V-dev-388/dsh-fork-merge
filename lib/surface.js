/**
 * Surface-backed replacement delivery (stage 2).
 *
 * Verified against DSH 0.2.1-rc.5 by a live probe: a Host plugin CAN commit a
 * `surfaceOp: { op: 'replace' }` event through `Session.append()`. The four
 * documented validations hold in practice:
 *   1. `sourceEventSeqs` must list every shadowed surface node;
 *   2. the range must still be on the current surface (a second replace over the
 *      same range fails: "start seq N not found in surface");
 *   3. `tool/result` may only rewrite one node's content;
 *   4. surface node 0 (system prompt) may only be rewritten by a system/message
 *      over exactly that node.
 *
 * This module therefore never guesses a range: callers pass explicit seqs and
 * the module re-derives the current surface range immediately before writing.
 *
 * Undo limitation: DSH has no surface "unreplace" operation. Replacing appends a
 * new shadowing event; the old range is no longer on the surface, so undo can
 * only append a revocation notice. The log still holds the original events, so
 * a human transcript is never lost.
 *
 * @module dsh-fork-merge/surface
 */

/** Message source kind for surface replacement packets. */
const SOURCE_KIND = 'dsh-fork-merge'

/** Maximum characters of a replacement body. */
const REPLACE_TEXT_LIMIT = 4000

/**
 * Resolve an explicit seq range into the exact shadowed node list, refusing any
 * range that is not currently on the surface.
 *
 * @param {readonly number[]} nodes - current surface node seqs.
 * @param {number} startSeq - first node to shadow.
 * @param {number} endSeq - last node to shadow.
 * @returns {number[]} the exact node list to cite.
 * @throws {Error & { code: string }} when the range is invalid or absent.
 */
export function resolveRange(nodes, startSeq, endSeq) {
  const startIndex = nodes.indexOf(startSeq)
  const endIndex = nodes.indexOf(endSeq)
  if (startIndex === -1 || endIndex === -1) {
    throw surfaceError(
      'surface/range-absent',
      `The selected range is no longer on the model surface (start ${startSeq}${startIndex === -1 ? ' missing' : ''}, end ${endSeq}${endIndex === -1 ? ' missing' : ''}). Re-draft the merge packet.`,
    )
  }
  if (startIndex > endIndex) {
    throw surfaceError('surface/range-order', 'The replacement range starts after it ends.')
  }
  return nodes.slice(startIndex, endIndex + 1)
}

/**
 * Check that a range does not touch the protected system head.
 *
 * @param {readonly number[]} nodes - current surface nodes.
 * @param {readonly number[]} shadowed - nodes that would be shadowed.
 * @param {readonly object[]} events - session events.
 * @returns {boolean} whether the range is safe to replace.
 */
export function isHeadSafe(nodes, shadowed, events) {
  if (nodes[0] !== shadowed[0]) return true
  const head = events.find((event) => event.seq === nodes[0])
  return head?.type !== 'system/message'
}

/**
 * Build a replacement message for one surface range.
 *
 * @param {object} packet - merge packet.
 * @param {string} body - rendered replacement body.
 * @param {number[]} shadowed - exact nodes being shadowed.
 * @returns {object} replacement user message.
 */
export function buildReplacementMessage(packet, body, shadowed) {
  const text = [
    `[分叉收束包｜替换模型视图｜收束 ${packet.requestId}]`,
    '',
    truncate(body, REPLACE_TEXT_LIMIT),
    '',
    `> 本消息在模型视图中替换了 seq ${shadowed.join(', ')} 的旧内容；原始事件仍保留在会话日志中。`,
  ].join('\n')
  return {
    id: `dsh-fork-merge:${packet.requestId}:replace`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'notice', summary: truncate(`替换式收束：${packet.title}`, 120) },
  }
}

/**
 * Commit a replacement for one exact surface range.
 *
 * @param {object} session - live parent session.
 * @param {object} packet - merge packet.
 * @param {string} body - rendered body.
 * @param {{ startSeq: number, endSeq: number }} range - requested range.
 * @returns {{ seq: number, shadowed: number[], nodesBefore: number, nodesAfter: number }} outcome.
 * @throws {Error & { code: string }} on validation failure.
 */
export function replaceSurfaceRange(session, packet, body, range) {
  const nodes = [...session.surface.nodes]
  const shadowed = resolveRange(nodes, range.startSeq, range.endSeq)
  const events = session.snapshotEvents()
  if (!isHeadSafe(nodes, shadowed, events)) {
    throw surfaceError(
      'surface/system-head',
      'Surface node 0 holds the system prompt; a merge packet may not replace it.',
    )
  }
  const message = buildReplacementMessage(packet, body, shadowed)
  const event = session.append(
    'user/message',
    message,
    { surfaceOp: { op: 'replace', startSeq: range.startSeq, endSeq: range.endSeq }, sourceEventSeqs: shadowed },
  )
  return {
    seq: Number(event.seq),
    shadowed,
    nodesBefore: nodes.length,
    nodesAfter: session.surface.nodes.length,
  }
}

/**
 * Find the seq range that currently carries one previously injected packet.
 *
 * @param {object} session - parent session.
 * @param {string} messageId - stable merge message id.
 * @returns {{ startSeq: number, endSeq: number } | undefined} range when still visible.
 */
export function findPacketRange(session, messageId) {
  const nodes = session.surface.nodes
  for (const seq of nodes) {
    const event = session.snapshotEvents().find((candidate) => candidate.seq === seq)
    if (event?.type !== 'user/message') continue
    if (event.data?.id !== messageId) continue
    return { startSeq: Number(seq), endSeq: Number(seq) }
  }
  return undefined
}

/**
 * Truncate text with an ellipsis.
 *
 * @param {string} text - text.
 * @param {number} limit - limit.
 * @returns {string} truncated text.
 */
function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/**
 * Build a surface error with a stable code.
 *
 * @param {string} code - code.
 * @param {string} message - message.
 * @returns {Error & { code: string }} error.
 */
function surfaceError(code, message) {
  const error = new Error(message)
  error.name = 'MergeSurfaceError'
  error.code = code
  return error
}
