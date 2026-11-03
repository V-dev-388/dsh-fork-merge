/**
 * Unit tests for projection, packet, and delivery helpers.
 * Run: node --test plugin/test
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  findForkMarker,
  projectEvidence,
  selectBranchSlice,
} from '../lib/projection.js'
import {
  applyDraft,
  createPacket,
  normalizePacket,
  packetStaleness,
  renderConflicts,
  renderPacket,
  renderPacketFile,
} from '../lib/packet.js'
import {
  buildMergeMessage,
  deliveryStaleness,
  injectPacket,
  locateInjected,
  packetMessageId,
  revokePacket,
  semanticCursor,
} from '../lib/delivery.js'
import { buildDeterministicDraft, parseDraftJson, buildPrompt } from '../lib/draft.js'
import { resolveRange, replaceSurfaceRange } from '../lib/surface.js'
import { applyResolution, conflictGate, detectConflicts, pendingConflicts } from '../lib/conflict.js'
import { recentParentContext } from '../lib/projection.js'
import { compactionSession, forkedBranch, plainSession } from './fixtures.js'

/**
 * Build a normalized packet for tests.
 *
 * @param {object} [overrides] - packet field overrides.
 * @returns {object} packet.
 */
function makePacket(overrides = {}) {
  const inspection = forkedBranch()
  const slice = selectBranchSlice(inspection, 'session-parent')
  const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
  const packet = createPacket({
    requestId: 'merge-test',
    draftSessionId: 'session-parent',
    parentSessionId: 'session-parent',
    branchSessionId: slice.branchSessionId,
    forkSeq: slice.forkSeq,
    inheritedEventCount: slice.inheritedEventCount,
    sourceThroughSeq: evidence.lastSeq,
    targetThroughSeq: 10,
    createdAt: '2026-11-01T00:00:00.000Z',
    evidence,
  })
  const applied = applyDraft(packet, {
    title: '修复解析器',
    status: 'completed',
    conclusions: ['修复了 src/parser.ts', '测试通过'],
    decisions: [{ decision: '复用现有 tokenizer', reason: '避免新增依赖', alternatives: '重写解析器' }],
    artifacts: [{ path: 'src/parser.ts', note: '修复边界条件' }],
    unresolved: ['仍有一个边缘情况未覆盖'],
    nextSteps: ['补充边缘用例'],
    claims: [{ key: 'test.status', branchValue: 'passing', evidenceSeq: 9 }],
  }, '2026-11-01T00:01:00.000Z')
  return normalizePacket({ ...applied, ...overrides })
}

test('findForkMarker ignores compaction seeds and finds inherited marker', () => {
  const inspection = forkedBranch({ withCompactionSeed: true })
  const marker = findForkMarker(inspection.events)
  assert.ok(marker)
  assert.equal(marker.seq, 5)
  assert.equal(marker.index, 5)
})

test('selectBranchSlice rejects a non-child session', () => {
  const inspection = plainSession()
  assert.throws(
    () => selectBranchSlice(inspection, 'session-parent'),
    (error) => error.code === 'branch/not-child',
  )
})

test('selectBranchSlice rejects a compaction-only session', () => {
  const inspection = compactionSession()
  assert.throws(
    () => selectBranchSlice(inspection, 'session-parent'),
    (error) => error.code === 'branch/no-fork-marker',
  )
})

test('selectBranchSlice rejects an inconsistent inherited cut', () => {
  const inspection = forkedBranch()
  inspection.inheritedEventCount += 1
  assert.throws(
    () => selectBranchSlice(inspection, 'session-parent'),
    (error) => error.code === 'branch/inconsistent-cut',
  )
})

test('selectBranchSlice treats a fork with only synthetic closers as an empty branch', () => {
  const inspection = forkedBranch()
  inspection.events = inspection.events.slice(0, inspection.inheritedEventCount + 1)
  inspection.events.push({ type: 'turn/end', seq: inspection.inheritedEventCount + 1, time: 1, data: { turn: 1, reason: { kind: 'forked' } } })
  const slice = selectBranchSlice(inspection, 'session-parent')
  assert.equal(slice.branchEvents.length, 0)
})

test('selectBranchSlice rejects subagent sessions', () => {
  const inspection = forkedBranch()
  inspection.meta.origin = 'subagent'
  assert.throws(
    () => selectBranchSlice(inspection, 'session-parent'),
    (error) => error.code === 'branch/subagent',
  )
})

test('projectEvidence recovers files, commands, tools, and errors from full events', () => {
  const inspection = forkedBranch()
  const slice = selectBranchSlice(inspection, 'session-parent')
  const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
  assert.ok(evidence.files.includes('src/parser.ts'))
  assert.ok(evidence.commands.some((command) => command.includes('npm test')))
  assert.equal(evidence.toolCalls.length, 2)
  assert.equal(evidence.toolCalls[0].name, 'bash')
  assert.match(evidence.toolCalls[0].result.text, /PASS/)
  assert.equal(evidence.toolCalls[1].name, 'edit')
  assert.ok(evidence.assistantTexts.some((text) => text.includes('tests pass')))
  assert.equal(evidence.errors.length, 0)
  assert.ok(evidence.eventCount > 0)
  assert.equal(evidence.lastSeq, inspection.events.at(-1).seq)
})

test('relative and absolute spellings of one file collapse to one entry', () => {
  const events = [
    {
      type: 'tool/call',
      seq: 0,
      time: 0,
      data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'printf x >> parser.js' }) },
    },
    {
      type: 'tool/result',
      seq: 1,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'c1' },
          toolCallId: 'c1',
          content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'wrote /tmp/work/parser.js' }] }],
        },
      },
    },
  ]
  const evidence = projectEvidence(events, events)
  const matches = evidence.files.filter((file) => file.endsWith('parser.js'))
  assert.equal(matches.length, 1, 'one file must appear once')
  assert.ok(matches[0].startsWith('/'), 'absolute spelling is preferred')
})

test('shell redirection and tee count as write targets', () => {
  const events = [
    {
      type: 'tool/call',
      seq: 0,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        callId: 'c1',
        name: 'bash',
        arguments: JSON.stringify({ command: "cd /tmp/work && printf x >> parser.js && echo hi | tee -a build.log" }),
      },
    },
  ]
  const evidence = projectEvidence(events, events)
  assert.ok(evidence.filesWritten.includes('parser.js'), 'redirection target is a write')
  assert.ok(evidence.filesWritten.includes('build.log'), 'tee target is a write')
})

test('/tmp paths are not blanket-filtered (workspaces may live there)', () => {
  const events = [
    {
      type: 'tool/call',
      seq: 0,
      time: 0,
      data: { turn: 1, step: 1, callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: '/tmp/work/src/app.ts' }) },
    },
  ]
  const evidence = projectEvidence(events, events)
  assert.deepEqual(evidence.files, ['/tmp/work/src/app.ts'])
  assert.deepEqual(evidence.filesWritten, ['/tmp/work/src/app.ts'])
})

test('path extraction ignores prose and filters known noise', () => {
  const events = [
    {
      type: 'assistant/message',
      seq: 0,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: 'See /tmp/s8aab.jsonl, @deepseek-ai/dsh-hook-protocol@0.2.1-rc.3, /opt/anaconda3/lib/python3.13 and src/discussed-only.ts' }],
        },
        stream: [],
      },
    },
    {
      type: 'tool/call',
      seq: 1,
      time: 0,
      data: { turn: 1, step: 1, callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: '/home/dev/project/app/src/main.ts' }) },
    },
    {
      type: 'tool/result',
      seq: 2,
      time: 0,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: 'c1' },
          toolCallId: 'c1',
          content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'wrote /home/dev/project/app/src/main.ts; temp /var/folders/6l/ky/T/abc.log' }] }],
        },
      },
    },
  ]
  const evidence = projectEvidence(events, events)
  assert.ok(evidence.files.includes('/home/dev/project/app/src/main.ts'), 'real write target survives')
  assert.equal(evidence.files.some((file) => file.includes('/tmp/')), false, '/tmp noise filtered')
  assert.equal(evidence.files.some((file) => file.includes('/var/folders/')), false, '/var/folders noise filtered')
  assert.equal(evidence.files.some((file) => file.startsWith('@')), false, 'package spec filtered')
  assert.equal(evidence.files.some((file) => file.startsWith('/opt/')), false, '/opt noise filtered')
  assert.equal(evidence.files.includes('src/discussed-only.ts'), false, 'prose-only path is not evidence')
})

test('path extraction keeps files named in tool arguments even without a result', () => {
  const events = [
    {
      type: 'tool/call',
      seq: 0,
      time: 0,
      data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: JSON.stringify({ path: 'docs/design/merge.md' }) },
    },
  ]
  const evidence = projectEvidence(events, events)
  assert.deepEqual(evidence.files, ['docs/design/merge.md'])
})

test('projectEvidence records failed tool results', () => {
  const inspection = forkedBranch()
  const resultEvent = inspection.events.find((item) => item.type === 'tool/result')
  resultEvent.data.message.isError = true
  resultEvent.data.error = { name: 'CommandError', code: 'ENOENT', reason: 'missing binary' }
  const slice = selectBranchSlice(inspection, 'session-parent')
  const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
  assert.equal(evidence.toolCalls[0].result.isError, true)
  assert.ok(evidence.errors.some((line) => line.includes('ENOENT')))
})

test('packet round-trips through normalization and renders bounded Markdown', () => {
  const packet = makePacket()
  const body = renderPacket(packet, { limit: 500 })
  assert.ok(body.length <= 700)
  assert.match(body, /分支收束：修复解析器/)
  assert.match(body, /src\/parser\.ts/)
  assert.match(body, /npm test/)
  assert.match(body, /边缘情况/)
  const file = renderPacketFile(packet)
  assert.match(file, /# 收束包 merge-test/)
  assert.match(file, /投递状态：draft/)
})

test('inline rendering compresses long file lists instead of cutting paths', () => {
  const files = Array.from({ length: 40 }, (_, index) => `/project/big/src/module-${String(index).padStart(2, '0')}/implementation.ts`)
  const evidence = {
    files,
    filesWritten: files,
    commands: ['npm test'],
    toolCalls: [],
    assistantTexts: [],
    userTexts: [],
    errors: [],
    eventCount: 120,
    lastSeq: 400,
  }
  const base = createPacket({
    requestId: 'merge-big',
    draftSessionId: 'p',
    parentSessionId: 'p',
    branchSessionId: 'session-big',
    forkSeq: 1,
    inheritedEventCount: 1,
    sourceThroughSeq: 400,
    targetThroughSeq: 10,
    createdAt: '2026-11-03T00:00:00.000Z',
    evidence,
  })
  const packet = normalizePacket(applyDraft(base, {
    title: '大文件集', status: 'completed', conclusions: ['很多文件'], decisions: [], artifacts: [], unresolved: [], nextSteps: [], claims: [],
  }, '2026-11-03T00:00:00.000Z'))
  const body = renderPacket(packet, { packetPath: '/w/packet.json', evidencePath: '/w/evidence.jsonl' })
  assert.ok(body.length <= 1900, 'inline stays near budget')
  assert.match(body, /共 40 个/u, 'total count is preserved')
  assert.match(body, /此处显示前 \d+ 个/u, 'truncation is explicit')
  assert.match(body, /read:\/w\/packet\.json/u, 'read pointer survives')
  assert.equal(body.includes('已截断'), false, 'no mid-body hard cut marker')
  // No path may be cut mid-way: every displayed path line ends with .ts
  for (const line of body.split('\n')) {
    if (line.startsWith('- `/project/')) assert.match(line, /\.ts`$/u, `path line must be complete: ${line}`)
  }
})

test('inline rendering keeps small packets complete with no compression note', () => {
  const packet = makePacket()
  packet.files = ['src/parser.ts']
  packet.filesWritten = ['src/parser.ts']
  const body = renderPacket(packet, {})
  assert.equal(body.includes('共 '), false, 'small packet needs no count note')
  assert.match(body, /src\/parser\.ts/u)
})

test('inline rendering drops low-priority sections under a tiny budget but keeps pointers', () => {
  const packet = makePacket()
  packet.files = Array.from({ length: 40 }, (_, index) => `/p/src/f${index}.ts`)
  packet.filesWritten = packet.files
  packet.commands = Array.from({ length: 20 }, (_, index) => `command-${index}`)
  const body = renderPacket(packet, { limit: 700, packetPath: '/w/p.json', evidencePath: '/w/e.jsonl' })
  assert.ok(body.length <= 900, 'stays near the tiny budget')
  assert.match(body, /read:\/w\/p\.json/u)
  assert.match(body, /### 结论/u)
})

test('artifacts merge into the files section instead of duplicating it', () => {
  const packet = makePacket()
  packet.files = ['src/parser.ts', 'src/other.ts']
  packet.filesWritten = ['src/parser.ts']
  packet.artifacts = [
    { path: 'src/parser.ts', note: '修复边界条件' },
    { path: 'dist/bundle.js', note: '构建产物' },
  ]
  const body = renderPacket(packet, {})
  assert.equal(body.includes('### 产物'), false, 'no separate artifact section')
  assert.match(body, /### 改动的文件 \/ 产物/u)
  assert.match(body, /`src\/parser\.ts`：修复边界条件/u, 'note attaches to the file line')
  assert.match(body, /`dist\/bundle\.js`：构建产物/u, 'standalone artifact keeps its note')
  // The artifact entry for an existing file must not be listed twice inside the
  // merged section (it may also appear in conclusions/artifacts prose).
  const section = body.split('### 改动的文件 / 产物')[1]?.split('\n### ')[0] ?? ''
  assert.equal((section.match(/src\/parser\.ts/gu) ?? []).length, 1)
})

test('artifacts with no files still render in the merged section', () => {
  const packet = makePacket()
  packet.files = []
  packet.filesWritten = []
  packet.artifacts = [{ path: 'docs/design.md', note: '设计文档' }]
  const body = renderPacket(packet, {})
  assert.match(body, /### 改动的文件 \/ 产物/u)
  assert.match(body, /`docs\/design\.md`：设计文档/u)
})

test('packet staleness detects both cursor movements', () => {
  const packet = makePacket()
  assert.equal(packetStaleness(packet, { sourceThroughSeq: packet.sourceThroughSeq, targetThroughSeq: packet.targetThroughSeq }).stale, false)
  assert.equal(packetStaleness(packet, { sourceThroughSeq: packet.sourceThroughSeq + 1, targetThroughSeq: packet.targetThroughSeq }).stale, true)
  assert.equal(packetStaleness(packet, { sourceThroughSeq: packet.sourceThroughSeq, targetThroughSeq: packet.targetThroughSeq + 1 }).stale, true)
})

test('deterministic draft needs no model and never invents claims', () => {
  const packet = makePacket()
  const inspection = forkedBranch()
  const slice = selectBranchSlice(inspection, 'session-parent')
  const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
  const body = buildDeterministicDraft(packet, evidence)
  assert.equal(body.status, 'completed')
  assert.deepEqual(body.claims, [])
  assert.deepEqual(body.decisions, [])
  assert.ok(body.artifacts.some((artifact) => artifact.path.includes('src/parser.ts')))
  assert.ok(body.conclusions.some((line) => line.includes('npm test') || line.includes('命令')))
  assert.ok(body.unresolved.some((line) => line.includes('/merge --summary')))
  assert.ok(body.title.length > 0 && body.title.length <= 120)
})

test('deterministic draft marks tool errors as partial and lists them', () => {
  const packet = makePacket()
  const inspection = forkedBranch()
  const resultEvent = inspection.events.find((item) => item.type === 'tool/result')
  resultEvent.data.message.isError = true
  resultEvent.data.error = { name: 'CommandError', code: 'ENOENT' }
  const slice = selectBranchSlice(inspection, 'session-parent')
  const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
  const body = buildDeterministicDraft(packet, evidence)
  assert.equal(body.status, 'partial')
  assert.ok(body.unresolved.some((line) => line.includes('ENOENT')))
})

test('parseDraftJson tolerates fences and surrounding prose', () => {
  const parsed = parseDraftJson('Here you go:\n```json\n{"title":"x","status":"partial"}\n```\nDone.')
  assert.equal(parsed.title, 'x')
  assert.throws(() => parseDraftJson('no json here'), (error) => error.code === 'draft/invalid-json')
})

test('buildPrompt includes authoritative files and forbids invention', () => {
  const packet = makePacket()
  const inspection = forkedBranch()
  const slice = selectBranchSlice(inspection, 'session-parent')
  const evidence = projectEvidence(slice.branchEvents, slice.allEvents)
  const prompt = buildPrompt(packet, evidence)
  assert.match(prompt, /Never invent/)
  assert.match(prompt, /src\/parser\.ts/)
  assert.match(prompt, /npm test/)
})

test('surface resolveRange requires the exact current nodes', () => {
  assert.deepEqual(resolveRange([10, 11, 12], 11, 11), [11])
  assert.deepEqual(resolveRange([10, 11, 12], 10, 12), [10, 11, 12])
  assert.throws(() => resolveRange([10, 11, 12], 9, 11), (error) => error.code === 'surface/range-absent')
  assert.throws(() => resolveRange([10, 11, 12], 12, 10), (error) => error.code === 'surface/range-order')
})

/**
 * Minimal fake Session for surface tests.
 *
 * @returns {object} fake session.
 */
function fakeSurfaceSession() {
  const events = [
    { type: 'system/message', seq: 10, data: { message: { role: 'system', content: [] } }, surfaceOp: 'append' },
    { type: 'user/message', seq: 11, data: { id: 'u1', role: 'user', content: [] }, surfaceOp: 'append' },
    { type: 'user/message', seq: 12, data: { id: 'u2', role: 'user', content: [] }, surfaceOp: 'append' },
  ]
  let nodes = [10, 11, 12]
  return {
    get surface() {
      return { nodes, replaceGeneration: 0, contentGeneration: 0 }
    },
    snapshotEvents: () => events,
    append(type, data, opts) {
      const seq = events.length + 10
      events.push({ type, seq, data, ...opts })
      nodes = nodes.filter((node) => !opts.sourceEventSeqs.includes(node))
      nodes.push(seq)
      return { seq }
    },
  }
}

test('replaceSurfaceRange commits a model-only replacement and keeps the log', () => {
  const session = fakeSurfaceSession()
  const packet = makePacket()
  const outcome = replaceSurfaceRange(session, packet, 'BODY', { startSeq: 11, endSeq: 12 })
  assert.deepEqual(outcome.shadowed, [11, 12])
  assert.equal(outcome.nodesBefore, 3)
  assert.equal(outcome.nodesAfter, 2)
  assert.equal(session.snapshotEvents().some((event) => event.seq === 11), true)
  assert.equal(session.surface.nodes.includes(11), false)
  assert.equal(session.surface.nodes.includes(12), false)
})

test('replaceSurfaceRange refuses the protected system head', () => {
  const session = fakeSurfaceSession()
  const packet = makePacket()
  assert.throws(
    () => replaceSurfaceRange(session, packet, 'BODY', { startSeq: 10, endSeq: 10 }),
    (error) => error.code === 'surface/system-head',
  )
})

test('detectConflicts only reports same-key different values', () => {
  const conflicts = detectConflicts(
    [{ key: 'parser.api', branchValue: 'parse(text): string[]' }, { key: 'nodep', branchValue: '20' }],
    [
      { key: 'parser.api', value: 'parse(text): Promise<[]>' },
      { key: 'other', value: 'x' },
    ],
  )
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].key, 'parser.api')
  assert.equal(conflicts[0].parentValue, 'parse(text): Promise<[]>')
})

test('conflict gate blocks confirmation until a human resolution is recorded', () => {
  const packet = makePacket()
  packet.claims = [
    { key: 'parser.api', parentValue: 'old', branchValue: 'new', conflict: true },
    { key: 'same', parentValue: 'x', branchValue: 'x', conflict: false },
  ]
  assert.equal(conflictGate(packet).ok, false)
  assert.equal(pendingConflicts(packet).length, 1)
  const resolved = normalizePacket(applyResolution(packet, 'parser.api', 'branch'))
  assert.equal(conflictGate(resolved).ok, true)
  assert.equal(resolved.claims[0].resolvedValue, 'new', 'arbitration survives normalization')
  assert.equal(resolved.claims[0].resolution, 'branch')
})

test('conflict resolution rejects unknown choices and empty custom values', () => {
  const packet = makePacket()
  packet.claims = [{ key: 'k', parentValue: 'a', branchValue: 'b', conflict: true }]
  assert.throws(() => applyResolution(packet, 'k', 'auto'), (error) => error.code === 'conflict/unknown-resolution')
  assert.throws(() => applyResolution(packet, 'k', 'custom', '  '), (error) => error.code === 'conflict/empty-custom')
})

test('recentParentContext collects only human/assistant prose', () => {
  const inspection = forkedBranch()
  const snippets = recentParentContext(inspection.events, 5)
  assert.ok(snippets.length > 0)
  assert.ok(snippets.every((line) => line.startsWith('[parent ')))
})

test('semanticCursor ignores command lifecycle events', () => {
  const session = {
    snapshotEvents: () => [
      { type: 'user/message', seq: 0 },
      { type: 'command/run', seq: 1 },
      { type: 'command/done', seq: 2 },
      { type: 'user/message', seq: 3 },
      { type: 'command/run', seq: 4 },
    ],
  }
  assert.equal(semanticCursor(session), 3)
})

/**
 * Build a fake live agent for delivery tests.
 *
 * @param {object} [options] - fake options.
 * @returns {object} fake agent.
 */
function fakeAgent(options = {}) {
  const pending = options.pending ?? []
  const committed = options.committed ?? []
  const injected = []
  return {
    id: 'session-parent',
    session: { snapshotEvents: () => committed, header: { cwd: '/tmp/ws' } },
    inbox: {
      nextStep: pending,
      nextTurn: [],
      remove(messageId) {
        const index = pending.findIndex((message) => message.id === messageId)
        if (index === -1) return false
        pending.splice(index, 1)
        return true
      },
    },
    inject(message) {
      injected.push(message)
      pending.push(message)
    },
    injected,
  }
}

test('buildMergeMessage uses a plugin notice source and stable id', () => {
  const packet = makePacket()
  const message = buildMergeMessage(packet, 'body')
  assert.equal(message.id, packetMessageId('merge-test'))
  assert.equal(message.source.kind, 'dsh-fork-merge')
  assert.equal(message.source.form, 'notice')
  assert.ok(message.source.summary.length <= 120)
  assert.match(message.content[0].text, /不是用户新指令/)
})

test('merge message source is a producer-owned v4 kind, never the retired plugin wrapper', () => {
  const packet = makePacket()
  const message = buildMergeMessage(packet, 'body')
  assert.notEqual(message.source.kind, 'plugin', 'v4 sessions reject the retired plugin wrapper')
  assert.equal(message.source.kind, 'dsh-fork-merge')
  assert.equal(message.source.form, 'notice')
  assert.equal(typeof message.source.summary, 'string')
})

test('injectPacket is idempotent across retries', () => {
  const packet = makePacket()
  const agent = fakeAgent()
  const first = injectPacket(agent, packet, 'body')
  const second = injectPacket(agent, packet, 'body')
  assert.equal(first.status, 'delivered')
  assert.equal(second.status, 'already-delivered')
  assert.equal(agent.injected.length, 1)
})

test('injectPacket rejects a wrong target session', () => {
  const packet = makePacket()
  const agent = fakeAgent()
  agent.id = 'session-other'
  assert.throws(() => injectPacket(agent, packet, 'body'), (error) => error.code === 'delivery/wrong-session')
})

test('revokePacket removes a pending packet', () => {
  const packet = makePacket()
  const agent = fakeAgent()
  injectPacket(agent, packet, 'body')
  const outcome = revokePacket(agent, packet)
  assert.equal(outcome.status, 'removed-pending')
  assert.equal(locateInjected(agent, packetMessageId(packet.requestId)), undefined)
})

test('revokePacket compensates a consumed packet without deleting history', () => {
  const packet = makePacket()
  const committedMessage = { id: packetMessageId(packet.requestId), role: 'user', content: [] }
  const agent = fakeAgent({ committed: [{ type: 'user/message', seq: 0, data: committedMessage }] })
  const outcome = revokePacket(agent, packet)
  assert.equal(outcome.status, 'revoked-consumed')
  assert.equal(agent.injected.length, 1)
  assert.match(agent.injected[0].content[0].text, /收束包已撤回/)
  assert.equal(revokePacket(agent, packet).status, 'already-revoked')
})

test('deliveryStaleness detects branch and parent drift', () => {
  const packet = makePacket()
  assert.equal(deliveryStaleness(packet, { branchSeq: packet.sourceThroughSeq, parentCursor: packet.targetThroughSeq }).stale, false)
  assert.equal(deliveryStaleness(packet, { branchSeq: packet.sourceThroughSeq + 2, parentCursor: packet.targetThroughSeq }).stale, true)
})

test('conflict resolution rejects a key the packet does not contain', () => {
  const packet = { claims: [{ key: 'parser.api', parentValue: 'old', branchValue: 'new', conflict: true }] }
  assert.throws(
    () => applyResolution(packet, 'totally.bogus.key', 'parent'),
    (error) => error.code === 'conflict/unknown-key',
    'an unknown key must not silently succeed',
  )
})

test('resolved conflicts render as authoritative instead of pending', () => {
  const pendingOnly = renderConflicts([{ key: 'k', parentValue: 'old', branchValue: 'new', conflict: true }])
  assert.match(pendingOnly, /未裁决前不要自行采用任一值/u)

  const resolved = renderConflicts([
    { key: 'k', parentValue: 'old', branchValue: 'new', conflict: true, resolvedValue: 'new', resolution: 'branch' },
  ])
  assert.match(resolved, /已裁决/u)
  assert.match(resolved, /采用「new」/u)
  assert.match(resolved, /来源：分支/u)
  assert.equal(resolved.includes('未裁决前不要自行采用任一值'), false)
})

test('a packet with both resolved and pending claims renders both sections', () => {
  const body = renderConflicts([
    { key: 'done', parentValue: 'a', branchValue: 'b', conflict: true, resolvedValue: 'b', resolution: 'branch' },
    { key: 'open', parentValue: 'c', branchValue: 'd', conflict: true },
  ])
  assert.match(body, /已裁决/u)
  assert.match(body, /需人工裁决/u)
  assert.match(body, /采用「b」/u)
  assert.match(body, /\*\*open\*\*/u)
})
