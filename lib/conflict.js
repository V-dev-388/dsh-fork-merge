/**
 * L2 conflict detection and user arbitration (stage 3).
 *
 * The research conclusion stands: no surveyed project or paper detects semantic
 * conflict between branches. This module implements only the *detectable* case:
 * two structured claims about the same stable key with different values. It
 * never decides — it surfaces the pair and records the user's explicit choice.
 *
 * @module dsh-fork-merge/conflict
 */

/** Arbitration choices a user can record for one conflicting claim. */
export const RESOLUTIONS = /** @type {const} */ (['parent', 'branch', 'both', 'custom'])

/**
 * Detect L2 conflicts between branch claims and parent claims.
 *
 * @param {Array<object>} branchClaims - claims asserted by the branch.
 * @param {Array<object>} parentClaims - claims asserted by the parent.
 * @returns {Array<object>} conflicts, each with both values and provenance.
 */
export function detectConflicts(branchClaims, parentClaims) {
  const parentByKey = new Map()
  for (const claim of parentClaims ?? []) {
    if (typeof claim?.key !== 'string' || claim.key === '') continue
    if (typeof claim?.value !== 'string' || claim.value === '') continue
    parentByKey.set(claim.key, claim)
  }
  const conflicts = []
  for (const claim of branchClaims ?? []) {
    if (typeof claim?.key !== 'string' || claim.key === '') continue
    const branchValue = typeof claim.branchValue === 'string' ? claim.branchValue : claim.value
    if (typeof branchValue !== 'string' || branchValue === '') continue
    const parent = parentByKey.get(claim.key)
    if (parent === undefined) continue
    if (parent.value === branchValue) continue
    conflicts.push({
      key: claim.key,
      parentValue: parent.value,
      branchValue,
      ...(typeof parent.seq === 'number' ? { parentSeq: parent.seq } : {}),
      ...(typeof claim.evidenceSeq === 'number' ? { branchSeq: claim.evidenceSeq } : {}),
    })
  }
  return conflicts
}

/**
 * Collect structured claims from a session's own events. Claims are read from
 * the `merge/claim` payloads this plugin writes inside packets, and from the
 * packet files' `claims` arrays — never inferred from free text.
 *
 * @param {Array<object>} packets - packets belonging to the session.
 * @param {'parent' | 'branch'} side - which side's claims to collect.
 * @returns {Array<object>} claims with `key`, `value`, and provenance.
 */
export function collectClaims(packets, side) {
  const claims = []
  for (const packet of packets ?? []) {
    for (const claim of packet?.claims ?? []) {
      const value = side === 'parent' ? claim.parentValue : claim.branchValue
      if (typeof claim?.key !== 'string' || claim.key === '') continue
      if (typeof value !== 'string' || value === '') continue
      claims.push({
        key: claim.key,
        value,
        ...(typeof claim.evidenceSeq === 'number' ? { seq: claim.evidenceSeq } : {}),
        packetId: packet.requestId,
      })
    }
  }
  return claims
}

/**
 * Apply one user arbitration to a packet's claims.
 *
 * @param {object} packet - packet being confirmed.
 * @param {string} key - conflicting claim key.
 * @param {'parent' | 'branch' | 'both' | 'custom'} resolution - user choice.
 * @param {string} [customValue] - required for `custom`.
 * @returns {object} updated packet.
 * @throws {Error & { code: string }} on an unknown choice or missing custom text.
 */
export function applyResolution(packet, key, resolution, customValue) {
  if (!RESOLUTIONS.includes(resolution)) {
    throw conflictError('conflict/unknown-resolution', `Unknown conflict resolution "${String(resolution)}".`)
  }
  const known = (packet.claims ?? []).some((claim) => claim.key === key)
  if (!known) {
    throw conflictError('conflict/unknown-key', `No claim named "${String(key)}" in this packet.`)
  }
  const claims = (packet.claims ?? []).map((claim) => {
    if (claim.key !== key) return claim
    const chosen =
      resolution === 'parent'
        ? claim.parentValue
        : resolution === 'branch'
          ? claim.branchValue
          : resolution === 'both'
            ? `${claim.parentValue} / ${claim.branchValue}`
            : String(customValue ?? '').trim()
    if (chosen === '') throw conflictError('conflict/empty-custom', 'A custom resolution needs a non-empty value.')
    return { ...claim, resolvedValue: chosen, resolution }
  })
  return { ...packet, claims, unresolved: removeResolvedNote(packet.unresolved, key) }
}

/**
 * List claims that still need arbitration.
 *
 * @param {object} packet - packet.
 * @returns {Array<object>} unresolved conflicting claims.
 */
export function pendingConflicts(packet) {
  return (packet.claims ?? []).filter(
    (claim) => claim.conflict === true && typeof claim.resolvedValue !== 'string',
  )
}

/**
 * Whether a packet may be confirmed under the L2 policy.
 *
 * @param {object} packet - packet.
 * @returns {{ ok: boolean, pending: Array<object> }} gate result.
 */
export function conflictGate(packet) {
  const pending = pendingConflicts(packet)
  return { ok: pending.length === 0, pending }
}

/**
 * Render the arbitration instructions for a packet with pending conflicts.
 *
 * @param {Array<object>} pending - pending conflicting claims.
 * @returns {string} human-facing text.
 */
export function renderPending(pending) {
  const lines = ['该收束包存在可检测冲突，必须先裁决：', '']
  for (const claim of pending) {
    lines.push(`- \`${claim.key}\`：主会话「${claim.parentValue}」｜分支「${claim.branchValue}」`)
  }
  lines.push('', '裁决：`/merge-resolve <request-id> <key> <parent|branch|both|custom> [value]`')
  return lines.join('\n')
}

/**
 * Remove a resolved key from a free-text unresolved list.
 *
 * @param {string[]} unresolved - unresolved notes.
 * @param {string} key - claim key.
 * @returns {string[]} filtered notes.
 */
function removeResolvedNote(unresolved, key) {
  if (!Array.isArray(unresolved)) return []
  return unresolved.filter((line) => !line.includes(key))
}

/**
 * Build a conflict error with a stable code.
 *
 * @param {string} code - code.
 * @param {string} message - message.
 * @returns {Error & { code: string }} error.
 */
function conflictError(code, message) {
  const error = new Error(message)
  error.name = 'MergeConflictError'
  error.code = code
  return error
}
