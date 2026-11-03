/**
 * Human-facing commands for fork merge. Commands are the confirmation gate:
 * `/merge` only drafts, `/merge-confirm` is the only path that injects, and
 * the agent has no tool that can approve on the user's behalf.
 *
 * @module dsh-fork-merge/commands
 */

import { createHash } from 'node:crypto'
import { applyDraft, createPacket, normalizePacket, packetStaleness, renderPacket, renderPacketFile } from './packet.js'
import { projectEvidence, recentParentContext, selectBranchSlice } from './projection.js'
import { buildDeterministicDraft, generateDraft, routeFor } from './draft.js'
import { listPackets, readPacket, updatePacket, writePacket } from './store.js'
import {
  deliveryStaleness,
  injectPacket,
  packetMessageId,
  revokePacket,
  semanticCursor,
} from './delivery.js'
import { replaceSurfaceRange } from './surface.js'
import { applyResolution, conflictGate, renderPending } from './conflict.js'

/** Command usage text. */
const USAGE = [
  '用法：',
  '- `/merge [branch-session-id]`：读取分支工作并生成收束包草稿（不注入）',
  '- `/merge-confirm <request-id>`：人工确认后注入当前会话',
  '- `/merge-redraft <request-id>`：基于当前分支内容重新起草',
  '- `/merge-status [request-id]`：查看草稿与投递状态',
  '- `/merge-cancel <request-id>`：取消尚未投递的草稿',
  '- `/merge-undo <request-id>`：撤销待消费消息，或追加撤回说明',
  '- `/merge-replace <request-id> <start-seq> <end-seq>`：用收束包替换模型视图中的旧区间（人工指定）',
  '- `/merge-resolve <request-id> <key> <parent|branch|both|custom> [value]`：裁决可检测冲突',
].join('\n')

/**
 * Register all merge commands.
 *
 * @param {object} ctx - Host context with commands/sessionController/sessions/llm.
 * @returns {() => void} disposer.
 */
export function registerMergeCommands(ctx) {
  const disposers = [
    ctx.commands.register({
      name: 'merge',
      description: 'Draft a merge packet from a forked session',
      input: { hint: '[branch-session-id]' },
      handler: (invocation) => handleMerge(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-confirm',
      description: 'Inject a reviewed merge packet into this session',
      input: { hint: '<request-id>' },
      handler: (invocation) => handleConfirm(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-redraft',
      description: 'Regenerate a merge packet draft from current branch content',
      input: { hint: '<request-id> [--summary]' },
      handler: (invocation) => handleRedraft(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-status',
      description: 'Show merge packet drafts and delivery state',
      input: { hint: '[request-id]' },
      handler: (invocation) => handleStatus(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-cancel',
      description: 'Cancel a merge packet draft that was never injected',
      input: { hint: '<request-id>' },
      handler: (invocation) => handleCancel(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-undo',
      description: 'Undo or revoke a merge packet',
      input: { hint: '<request-id>' },
      handler: (invocation) => handleUndo(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-replace',
      description: 'Replace a model-visible surface range with a merge packet',
      input: { hint: '<request-id> <start-seq> <end-seq>' },
      handler: (invocation) => handleReplace(ctx, invocation),
    }),
    ctx.commands.register({
      name: 'merge-resolve',
      description: 'Record a human arbitration for a detected claim conflict',
      input: { hint: '<request-id> <key> <parent|branch|both|custom> [value]' },
      handler: (invocation) => handleResolve(ctx, invocation),
    }),
  ]
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * `/merge [branch]` — validate lineage, project evidence, draft, persist.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleMerge(ctx, invocation) {
  const workspace = workspaceOf(invocation.agent)
  const branchArg = invocation.rawInput.trim()
  try {
    const summaryRequested = /(?:^|\s)--summary(?:\s|$)/u.test(branchArg)
    const branchToken = branchArg.replace(/(?:^|\s)--summary(?:\s|$)/gu, ' ').trim()
    const branchSessionId = branchToken === '' ? await pickOnlyBranch(ctx, invocation) : normalizeSessionId(branchToken)
    const inspection = await inspectSession(ctx, branchSessionId, invocation.signal)
    const slice = selectBranchSlice(inspection, invocation.agent.id)
    const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
    if (evidence.eventCount === 0) {
      return {
        kind: 'error',
        text: `分支 ${branchSessionId} 没有独立工作（分叉后没有新事件），无需收束。`,
      }
    }
    const sourceThroughSeq = evidence.lastSeq
    const targetThroughSeq = semanticCursor(invocation.agent.session)
    const baseId = mergeRequestId(invocation.agent.id, branchSessionId, sourceThroughSeq)
    const existing = await readPacket(workspace, baseId)
    if (existing !== undefined && existing.packet.delivery?.state === 'draft') {
      const normalized = normalizePacket(existing.packet)
      // `--summary` explicitly upgrades a deterministic draft; without it,
      // reuse the existing draft and spend no model quota.
      const wantsUpgrade = summaryRequested && normalized.draftMode !== 'model'
      if (!wantsUpgrade) {
        return {
          kind: 'success',
          text: renderDraftReply(normalized, existing.packetPath, existing.evidencePath, '已存在相同快照的草稿（未重新调用模型）。'),
        }
      }
    }
    if (existing !== undefined && existing.packet.delivery?.state === 'delivered') {
      return {
        kind: 'success',
        text: `该分支快照已经收束过（${baseId}），状态 delivered。重复注入会被自动阻止。`,
      }
    }
    // A cancelled or revoked attempt is terminal: a new merge of the same
    // snapshot is a new generation with its own request/message identity, so a
    // re-merge can never resurrect a withdrawn packet.
    const requestId = existing === undefined ? baseId : await nextGenerationId(workspace, baseId)
    return await draftAndPersist(ctx, invocation, {
      workspace,
      slice,
      evidence,
      sourceThroughSeq,
      targetThroughSeq,
      requestId,
      redraft: false,
      summary: summaryRequested,
    })
  } catch (error) {
    return commandError(error)
  }
}

/**
 * `/merge-redraft <id>` — regenerate a draft from the branch's current state.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleRedraft(ctx, invocation) {
  const summaryRequested = /(?:^|\s)--summary(?:\s|$)/u.test(invocation.rawInput)
  const requestId = invocation.rawInput.replace(/(?:^|\s)--summary(?:\s|$)/gu, ' ').trim()
  if (requestId === '') return usageError()
  const workspace = workspaceOf(invocation.agent)
  try {
    const stored = await readPacket(workspace, requestId)
    if (stored === undefined) return unknownRequest(requestId)
    const packet = normalizePacket(stored.packet)
    if (packet.delivery.state === 'delivered') {
      return { kind: 'error', text: `收束包 ${requestId} 已注入，不能重起草。先运行 /merge-undo ${requestId} 再重新起草。` }
    }
    if (packet.delivery.state === 'revoked') {
      return {
        kind: 'error',
        text: `收束包 ${requestId} 已被撤回，撤回是终态；请运行 /merge ${packet.branchSessionId} 生成新一代收束包。`,
      }
    }
    const inspection = await inspectSession(ctx, packet.branchSessionId, invocation.signal)
    const slice = selectBranchSlice(inspection, invocation.agent.id)
    const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
    return await draftAndPersist(ctx, invocation, {
      workspace,
      slice,
      evidence,
      sourceThroughSeq: evidence.lastSeq,
      targetThroughSeq: semanticCursor(invocation.agent.session),
      requestId,
      redraft: true,
      summary: summaryRequested,
    })
  } catch (error) {
    return commandError(error)
  }
}

/**
 * Shared drafting path.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @param {object} input - prepared input.
 * @returns {Promise<object>} command result.
 */
async function draftAndPersist(ctx, invocation, input) {
  const now = new Date().toISOString()
  let packet = createPacket({
    requestId: input.requestId,
    draftSessionId: invocation.agent.id,
    parentSessionId: invocation.agent.id,
    branchSessionId: input.slice.branchSessionId,
    forkSeq: input.slice.forkSeq,
    inheritedEventCount: input.slice.inheritedEventCount,
    sourceThroughSeq: input.sourceThroughSeq,
    targetThroughSeq: input.targetThroughSeq,
    createdAt: now,
    evidence: input.evidence,
  })

  // Default: deterministic, model-free. `--summary` is the only path that
  // spends model quota; a failed summary falls back instead of failing /merge.
  let body
  let summaryWarning = ''
  let draftMode = 'deterministic'
  if (input.summary === true) {
    try {
      const route = routeFor(invocation.agent, ctx)
      body = await generateDraft({
        llm: ctx.llm,
        route,
        packet,
        evidence: input.evidence,
        parentContext: recentParentContext(invocation.agent.session.snapshotEvents()),
        signal: invocation.signal,
      })
      draftMode = 'model'
    } catch (error) {
      if (invocation.signal?.aborted) throw error
      body = buildDeterministicDraft(packet, input.evidence)
      summaryWarning = `⚠️ 模型摘要不可用（${error instanceof Error ? error.message : String(error)}），已回落到确定性草稿。\n\n`
    }
  } else {
    body = buildDeterministicDraft(packet, input.evidence)
  }

  packet = applyDraft(packet, body, now)
  packet.draftMode = draftMode
  if (input.redraft) packet.draftRevision = 2
  packet = normalizePacket(packet)
  const written = await writePacket(input.workspace, packet, input.evidence, renderPacketFile)
  const prefix = input.redraft ? '已基于当前分支重新起草。\n\n' : ''
  const modeNote = draftMode === 'deterministic'
    ? '（确定性草稿，未调用模型；需要语义摘要请用 `/merge --summary`）\n\n'
    : '（模型摘要草稿）\n\n'
  return {
    kind: 'success',
    text: `${summaryWarning}${prefix}${modeNote}${renderDraftReply(packet, written.packetPath, written.evidencePath, '草稿已保存，尚未注入。请审阅后运行：')}`,
  }
}

/**
 * `/merge-confirm <id>` — the sole injection path.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleConfirm(ctx, invocation) {
  const requestId = invocation.rawInput.trim()
  if (requestId === '') return usageError()
  const workspace = workspaceOf(invocation.agent)
  try {
    const stored = await readPacket(workspace, requestId)
    if (stored === undefined) return unknownRequest(requestId)
    let packet = normalizePacket(stored.packet)
    if (packet.delivery.state === 'delivered') {
      return { kind: 'success', text: `收束包 ${requestId} 已经注入过，未重复投递。` }
    }
    if (packet.delivery.state === 'cancelled') {
      return { kind: 'error', text: `收束包 ${requestId} 已取消；运行 /merge-redraft ${requestId} 重新生成后再确认。` }
    }
    if (packet.delivery.state === 'revoked') {
      return {
        kind: 'error',
        text: `收束包 ${requestId} 已被撤回，撤回是终态；请重新运行 /merge <branch-session-id> 生成新一代收束包。`,
      }
    }
    if (packet.parentSessionId !== invocation.agent.id) {
      return {
        kind: 'error',
        text: `该收束包的目标会话是 ${packet.parentSessionId}；请在目标会话中运行 /merge-confirm。`,
      }
    }
    const branchInspection = await inspectSession(ctx, packet.branchSessionId, invocation.signal)
    const branchSeq = lastSeqOf(branchInspection)
    const staleness = deliveryStaleness(packet, {
      branchSeq,
      parentCursor: semanticCursor(invocation.agent.session),
    })
    if (staleness.stale) {
      return {
        kind: 'error',
        text: [
          '草稿已过期，未注入：',
          ...staleness.reasons.map((reason) => `- ${reason}`),
          '',
          `请运行 /merge-redraft ${requestId} 生成新草稿，再确认。`,
        ].join('\n'),
      }
    }
    const gate = conflictGate(packet)
    if (!gate.ok) {
      return { kind: 'error', text: renderPending(gate.pending) }
    }
    const body = renderPacket(packet, {
      packetPath: stored.packetPath,
      evidencePath: stored.evidencePath,
    })
    const outcome = injectPacket(invocation.agent, packet, body)
    packet = normalizePacket({
      ...packet,
      delivery: {
        state: 'delivered',
        attempts: packet.delivery.attempts + 1,
        messageId: outcome.messageId,
        deliveredAt: new Date().toISOString(),
      },
    })
    await updatePacket(workspace, packet, renderPacketFile)
    await flushSession(ctx, invocation.agent.session)
    if (outcome.status === 'already-delivered') {
      return { kind: 'success', text: `收束包 ${requestId} 已在主会话中（未重复注入）。` }
    }
    return {
      kind: 'success',
      text: [
        `收束包 ${requestId} 已注入当前会话（不唤醒，下一轮输入时生效）。`,
        '模型可见正文按 inline 预算截断，完整材料指针已包含在消息内。',
        `如需撤回：/merge-undo ${requestId}`,
      ].join('\n'),
    }
  } catch (error) {
    return commandError(error)
  }
}

/**
 * `/merge-replace <id> <start> <end>` — replace a model-visible range with the
 * packet body. The range is explicit; the plugin re-derives the exact shadowed
 * nodes and never guesses. Original events remain in the log.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleReplace(ctx, invocation) {
  const args = invocation.rawInput.trim().split(/\s+/u)
  if (args.length !== 3) return usageError()
  const [requestId, startRaw, endRaw] = args
  const startSeq = Number(startRaw)
  const endSeq = Number(endRaw)
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) return usageError()
  const workspace = workspaceOf(invocation.agent)
  try {
    const stored = await readPacket(workspace, requestId)
    if (stored === undefined) return unknownRequest(requestId)
    let packet = normalizePacket(stored.packet)
    if (packet.parentSessionId !== invocation.agent.id) {
      return { kind: 'error', text: `该收束包属于会话 ${packet.parentSessionId}，请在目标会话中替换。` }
    }
    if (packet.delivery.state === 'revoked' || packet.delivery.state === 'cancelled') {
      return { kind: 'error', text: `收束包 ${requestId} 已撤销或取消，不能用于替换。` }
    }
    const gate = conflictGate(packet)
    if (!gate.ok) return { kind: 'error', text: renderPending(gate.pending) }
    const branchInspection = await inspectSession(ctx, packet.branchSessionId, invocation.signal)
    const staleness = deliveryStaleness(packet, {
      branchSeq: lastSeqOf(branchInspection),
      parentCursor: semanticCursor(invocation.agent.session),
    })
    if (staleness.stale) {
      return {
        kind: 'error',
        text: ['草稿已过期，未替换：', ...staleness.reasons.map((reason) => `- ${reason}`), '', `请先 /merge-redraft ${requestId}。`].join('\n'),
      }
    }
    const body = renderPacket(packet)
    const outcome = replaceSurfaceRange(invocation.agent.session, packet, body, { startSeq, endSeq })
    packet = normalizePacket({
      ...packet,
      delivery: {
        ...packet.delivery,
        state: 'delivered',
        attempts: packet.delivery.attempts + 1,
        messageId: `dsh-fork-merge:${requestId}:replace`,
        surfaceRange: { startSeq, endSeq },
        replacementSeq: outcome.seq,
        deliveredAt: new Date().toISOString(),
      },
    })
    await updatePacket(workspace, packet, renderPacketFile)
    await flushSession(ctx, invocation.agent.session)
    return {
      kind: 'success',
      text: [
        `已替换模型视图区间 seq ${outcome.shadowed.join(', ')} → 新节点 seq ${outcome.seq}。`,
        `surface 节点数：${outcome.nodesBefore} → ${outcome.nodesAfter}；原始日志与用户 transcript 未改动。`,
        '替换只在模型视图生效；同一区间不能重复替换。',
      ].join('\n'),
    }
  } catch (error) {
    return commandError(error)
  }
}

/**
 * `/merge-resolve <id> <key> <choice> [value]` — record a human arbitration for
 * one L2 conflict. The model may not choose on the user's behalf.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleResolve(ctx, invocation) {
  const input = invocation.rawInput.trim()
  const firstSpace = input.indexOf(' ')
  if (firstSpace === -1) return usageError()
  const requestId = input.slice(0, firstSpace)
  const rest = input.slice(firstSpace + 1).trim()
  const secondSpace = rest.indexOf(' ')
  if (secondSpace === -1) return usageError()
  const key = rest.slice(0, secondSpace)
  const tail = rest.slice(secondSpace + 1).trim()
  const thirdSpace = tail.indexOf(' ')
  const choice = thirdSpace === -1 ? tail : tail.slice(0, thirdSpace)
  const customValue = thirdSpace === -1 ? '' : tail.slice(thirdSpace + 1).trim()
  const workspace = workspaceOf(invocation.agent)
  try {
    const stored = await readPacket(workspace, requestId)
    if (stored === undefined) return unknownRequest(requestId)
    let packet = normalizePacket(stored.packet)
    if (packet.parentSessionId !== invocation.agent.id) {
      return { kind: 'error', text: `该收束包属于会话 ${packet.parentSessionId}，请在目标会话中裁决。` }
    }
    if (packet.delivery.state === 'delivered') {
      return { kind: 'error', text: `收束包 ${requestId} 已注入，不能修改裁决。` }
    }
    packet = normalizePacket(applyResolution(packet, key, choice, customValue))
    await updatePacket(workspace, packet, renderPacketFile)
    const gate = conflictGate(packet)
    return {
      kind: 'success',
      text: gate.ok
        ? `已记录裁决：${key} → ${choice}${customValue === '' ? '' : `（${customValue}）`}。现在可运行 /merge-confirm ${requestId}。`
        : `已记录裁决：${key}。仍有冲突未裁决：\n${gate.pending.map((claim) => `- ${claim.key}`).join('\n')}`,
    }
  } catch (error) {
    return commandError(error)
  }
}

/**
 * `/merge-status` — list or show packet state.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleStatus(ctx, invocation) {
  const requestId = invocation.rawInput.trim()
  const workspace = workspaceOf(invocation.agent)
  try {
    if (requestId !== '') {
      const stored = await readPacket(workspace, requestId)
      if (stored === undefined) return unknownRequest(requestId)
      const packet = normalizePacket(stored.packet)
      if (packet.parentSessionId !== invocation.agent.id) {
        return { kind: 'error', text: `该收束包属于会话 ${packet.parentSessionId}，请在目标会话中查看。` }
      }
      const inspection = await inspectSession(ctx, packet.branchSessionId, invocation.signal)
      const stale = packetStaleness(packet, {
        sourceThroughSeq: lastSeqOf(inspection),
        targetThroughSeq: semanticCursor(invocation.agent.session),
      })
      return {
        kind: 'success',
        text: [
          `收束包：${packet.requestId}`,
          `标题：${packet.title}`,
          `分支：${packet.branchSessionId}`,
          `状态：${packet.delivery.state}`,
          `分支快照：seq ${packet.sourceThroughSeq}｜主会话快照：seq ${packet.targetThroughSeq}`,
          `草稿版本：${packet.draftRevision}`,
          stale.stale ? `⚠️ 已过期：${stale.reasons.join('；')}` : '✅ 快照未变化',
          `文件：read:${stored.packetPath}`,
        ].join('\n'),
      }
    }
    const packets = await listPackets(workspace)
    if (packets.length === 0) return { kind: 'success', text: `当前工作区没有收束包草稿。\n${USAGE}` }
    const rows = packets.map(
      (item) =>
        `- \`${item.requestId}\`｜${item.state}｜分支 ${item.branchSessionId || '?'}｜${item.createdAt || ''}`,
    )
    return { kind: 'success', text: ['收束包：', ...rows, '', USAGE].join('\n') }
  } catch (error) {
    return commandError(error)
  }
}

/**
 * `/merge-cancel <id>` — cancel a never-injected draft.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleCancel(ctx, invocation) {
  const requestId = invocation.rawInput.trim()
  if (requestId === '') return usageError()
  const workspace = workspaceOf(invocation.agent)
  try {
    const stored = await readPacket(workspace, requestId)
    if (stored === undefined) return unknownRequest(requestId)
    const packet = normalizePacket(stored.packet)
    if (packet.parentSessionId !== invocation.agent.id) {
      return { kind: 'error', text: `该收束包属于会话 ${packet.parentSessionId}，请在目标会话中取消。` }
    }
    if (packet.delivery.state === 'delivered') {
      return { kind: 'error', text: `收束包 ${requestId} 已注入，不能取消；请使用 /merge-undo ${requestId}。` }
    }
    const cancelled = normalizePacket({
      ...packet,
      delivery: { ...packet.delivery, state: 'cancelled' },
    })
    await updatePacket(workspace, cancelled, renderPacketFile)
    return { kind: 'success', text: `已取消收束包 ${requestId}。` }
  } catch (error) {
    return commandError(error)
  }
}

/**
 * `/merge-undo <id>` — remove pending injection or append a revocation notice.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<object>} command result.
 */
async function handleUndo(ctx, invocation) {
  const requestId = invocation.rawInput.trim()
  if (requestId === '') return usageError()
  const workspace = workspaceOf(invocation.agent)
  try {
    const stored = await readPacket(workspace, requestId)
    if (stored === undefined) return unknownRequest(requestId)
    let packet = normalizePacket(stored.packet)
    if (packet.parentSessionId !== invocation.agent.id) {
      return { kind: 'error', text: `该收束包属于会话 ${packet.parentSessionId}，请在目标会话中撤销。` }
    }
    const outcome = revokePacket(invocation.agent, packet)
    if (outcome.status === 'not-delivered') {
      return { kind: 'error', text: `收束包 ${requestId} 尚未注入，无需撤销；可用 /merge-cancel ${requestId}。` }
    }
    if (outcome.status === 'already-revoked') {
      return { kind: 'success', text: `收束包 ${requestId} 已经撤回，无需重复操作。` }
    }
    if (outcome.status === 'revoked-consumed') {
      packet = normalizePacket({
        ...packet,
        delivery: { ...packet.delivery, state: 'revoked' },
      })
      await updatePacket(workspace, packet, renderPacketFile)
      await flushSession(ctx, invocation.agent.session)
      return {
        kind: 'success',
        text: [
          `收束包 ${requestId} 已被消费，无法删除已提交历史。`,
          '已追加一条“收束包已撤回”的补偿说明，模型在后续步骤会看到它。',
        ].join('\n'),
      }
    }
    packet = normalizePacket({
      ...packet,
      delivery: { ...packet.delivery, state: 'revoked' },
    })
    await updatePacket(workspace, packet, renderPacketFile)
    return { kind: 'success', text: `已从待处理队列移除收束包 ${requestId}（尚未进入模型历史）。` }
  } catch (error) {
    return commandError(error)
  }
}

/**
 * Derive the next generation request id for a snapshot that already has a
 * terminal attempt. Generations are `-r2`, `-r3`, ... and keep their own
 * request/message identity.
 *
 * @param {string} workspace - workspace directory.
 * @param {string} baseId - base request id.
 * @returns {Promise<string>} the next free generation id.
 */
async function nextGenerationId(workspace, baseId) {
  const packets = await listPackets(workspace)
  let highest = 1
  for (const item of packets) {
    if (item.requestId === baseId) continue
    const match = item.requestId.match(new RegExp(`^${escapeRegExp(baseId)}-r(\\d+)$`, 'u'))
    if (match === null) continue
    highest = Math.max(highest, Number(match[1]))
  }
  return `${baseId}-r${highest + 1}`
}

/**
 * Escape a string for use inside a RegExp.
 *
 * @param {string} value - raw text.
 * @returns {string} escaped text.
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Discover the single child branch when no id is supplied.
 *
 * @param {object} ctx - Host context.
 * @param {object} invocation - command invocation.
 * @returns {Promise<string>} branch session id.
 */
async function pickOnlyBranch(ctx, invocation) {
  const result = await ctx.sessionController.list({}, invocation.signal)
  const children = (result.items ?? []).filter(
    (item) => item.parentSessionId === invocation.agent.id && item.origin !== 'subagent',
  )
  if (children.length === 0) {
    throw mergeCommandError(
      'branch/none',
      '没有找到本会话的分叉。请先在 UI 分叉，或运行 `/merge <branch-session-id>` 指定分支。',
    )
  }
  if (children.length > 1) {
    const rows = children.map((item) => `- ${item.sessionId}${item.running ? '（运行中）' : ''}`)
    throw mergeCommandError(
      'branch/ambiguous',
      ['本会话有多个分叉，请指定一个：', ...rows, '用法：/merge <branch-session-id>'].join('\n'),
    )
  }
  return children[0].sessionId
}

/**
 * Inspect one session through the stock Session controller.
 *
 * @param {object} ctx - Host context.
 * @param {string} sessionId - session id.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<object>} inspection.
 */
async function inspectSession(ctx, sessionId, signal) {
  try {
    return await ctx.sessionController.inspect(sessionId, signal)
  } catch (error) {
    throw mergeCommandError(
      'branch/unavailable',
      `无法读取分支会话 ${sessionId}：${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Highest event seq in an inspection.
 *
 * @param {object} inspection - inspection.
 * @returns {number} last seq, or -1.
 */
function lastSeqOf(inspection) {
  const last = inspection.events?.at(-1)
  return typeof last?.seq === 'number' ? last.seq : -1
}

/**
 * Derive a stable request id from the exact merge snapshot.
 *
 * @param {string} parentSessionId - parent.
 * @param {string} branchSessionId - branch.
 * @param {number} sourceThroughSeq - branch cursor.
 * @returns {string} request id.
 */
function mergeRequestId(parentSessionId, branchSessionId, sourceThroughSeq) {
  const digest = createHash('sha256')
    .update(`${parentSessionId}\u0000${branchSessionId}\u0000${sourceThroughSeq}`)
    .digest('hex')
    .slice(0, 12)
  return `merge-${digest}`
}

/**
 * Normalize a user-supplied session id.
 *
 * @param {string} raw - raw argument.
 * @returns {string} session id.
 */
function normalizeSessionId(raw) {
  const value = raw.trim()
  if (value === '') throw mergeCommandError('branch/invalid', '分支会话 id 不能为空。')
  return value
}

/**
 * Resolve the workspace directory for a session.
 *
 * @param {object} agent - invoking agent.
 * @returns {string} absolute workspace path.
 */
function workspaceOf(agent) {
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') return cwd
  return process.cwd()
}

/**
 * Render a draft reply.
 *
 * @param {object} packet - packet.
 * @param {string} packetPath - JSON path.
 * @param {string} evidencePath - evidence path.
 * @param {string} lead - leading sentence.
 * @returns {string} reply text.
 */
function renderDraftReply(packet, packetPath, evidencePath, lead) {
  return [
    lead,
    `\`/merge-confirm ${packet.requestId}\``,
    '',
    renderPacket(packet, { packetPath, evidencePath }),
  ].join('\n')
}

/**
 * Flush a session's durable log when the persistence service is present.
 *
 * @param {object} ctx - Host context.
 * @param {object} session - session.
 * @returns {Promise<void>} completion.
 */
async function flushSession(ctx, session) {
  try {
    await ctx.sessions.flush(session)
  } catch {
    // The injection is already committed to the in-memory log; a failed flush is
    // reported by persistence itself and must not turn into a duplicate retry.
  }
}

/**
 * Build a command error result.
 *
 * @param {unknown} error - error.
 * @returns {{ kind: 'error', text: string }} result.
 */
function commandError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return { kind: 'error', text: message }
}

/**
 * Usage error.
 *
 * @returns {{ kind: 'error', text: string }} result.
 */
function usageError() {
  return { kind: 'error', text: USAGE }
}

/**
 * Unknown request error.
 *
 * @param {string} requestId - id.
 * @returns {{ kind: 'error', text: string }} result.
 */
function unknownRequest(requestId) {
  return { kind: 'error', text: `找不到收束包 ${requestId}。运行 /merge-status 查看现有草稿。` }
}

/**
 * Build a command error with a stable code.
 *
 * @param {string} code - code.
 * @param {string} message - message.
 * @returns {Error & { code: string }} error.
 */
function mergeCommandError(code, message) {
  const error = new Error(message)
  error.name = 'ForkMergeCommandError'
  error.code = code
  return error
}
