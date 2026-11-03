/**
 * Command-layer tests with a fake Host context: lineage errors, draft reuse,
 * staleness, confirmation, idempotency, cancel, and undo.
 *
 * The fake records every effect the commands depend on, so these tests prove the
 * confirmation gate rather than just the helpers.
 *
 * Run: node --test plugin/test
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerMergeCommands } from '../lib/commands.js'
import { packetMessageId } from '../lib/delivery.js'
import { forkedBranch } from './fixtures.js'

/**
 * Build one fake Host context.
 *
 * @param {object} options - fake options.
 * @returns {object} fake context plus inspection hooks.
 */
function fakeHost(options = {}) {
  const commands = new Map()
  const sessions = options.sessions ?? new Map()
  const injected = []
  const sessionEvents = options.sessionEvents ?? []
  const branch = options.branch ?? forkedBranch()
  const flushed = []
  const agent = {
    id: 'session-parent',
    session: {
      header: { cwd: options.workspace ?? '/tmp/merge-test' },
      snapshotEvents: () => sessionEvents,
      requestHeader: () => options.requestHeader ?? { config: { provider: 'p', model: 'm' } },
      // Surface model view. Node seqs are the message ids the replace command
      // addresses; `append` records the replacement so tests can assert on it.
      surface: {
        nodes: options.surfaceNodes ?? [1, 2, 3],
        replaceGeneration: 0,
      },
      append(type, message, extra = {}) {
        const seq = sessionEvents.length
        sessionEvents.push({ type, seq, time: Date.now(), data: message })
        if (extra.surfaceOp?.op === 'replace') {
          const kept = this.surface.nodes.filter(
            (seqValue) => seqValue < extra.surfaceOp.startSeq || seqValue > extra.surfaceOp.endSeq,
          )
          this.surface.nodes = [...kept, seq]
          this.surface.replaceGeneration += 1
        }
        return { seq }
      },
    },
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(messageId) {
        const index = this.nextStep.findIndex((message) => message.id === messageId)
        if (index === -1) return false
        this.nextStep.splice(index, 1)
        return true
      },
    },
    inject(message) {
      injected.push(message)
      this.inbox.nextStep.push(message)
    },
  }
  const ctx = {
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
    sessionController: {
      inspect: async (sessionId) => {
        if (sessionId === branch.meta.id) return structuredClone(branch)
        throw new Error(`session ${sessionId} not found`)
      },
      list: async () => ({ items: options.list ?? [] }),
    },
    llm: {
      stream(optionsInput) {
        return (async function* generate() {
          const body = {
            title: '修复解析器',
            status: 'completed',
            conclusions: ['修复了 src/parser.ts', '测试通过'],
            decisions: [{ decision: '复用 tokenizer', reason: '不新增依赖', alternatives: '重写' }],
            artifacts: [{ path: 'src/parser.ts', note: '边界修复' }],
            unresolved: ['一个边缘情况未覆盖'],
            nextSteps: ['补充用例'],
            claims: [{ key: 'test.status', branchValue: 'passing', evidenceSeq: 9 }],
          }
          const text = JSON.stringify(body)
          for (let index = 0; index < text.length; index += 200) {
            yield { type: 'text-delta', index: 0, text: text.slice(index, index + 200) }
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    },
    sessions: {
      flush: async (session) => {
        flushed.push(session)
        return true
      },
    },
    get: (name) => (name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'p', model: 'm' }) } : undefined),
  }
  return { ctx, commands, agent, injected, sessionEvents, flushed, sessions }
}

/**
 * Invoke one registered command.
 *
 * @param {object} host - fake host.
 * @param {string} name - command name.
 * @param {string} [rawInput] - raw input.
 * @returns {Promise<object>} command result.
 */
async function run(host, name, rawInput = '') {
  const definition = host.commands.get(name)
  assert.ok(definition, `command ${name} is registered`)
  return await definition.handler({
    agent: host.agent,
    rawInput,
    attachments: [],
    commandId: 'command-1',
    signal: new AbortController().signal,
  })
}

/**
 * Extract a request id from command output.
 *
 * @param {string} text - output.
 * @returns {string} request id.
 */
function requestIdOf(text) {
  const match = text.match(/merge-[0-9a-f]{12}(?:-r\d+)?/u)
  assert.ok(match, `request id present in: ${text}`)
  return match[0]
}

test('all eight commands are registered', () => {
  const host = fakeHost()
  registerMergeCommands(host.ctx)
  for (const name of [
    'merge',
    'merge-confirm',
    'merge-redraft',
    'merge-status',
    'merge-cancel',
    'merge-undo',
    'merge-replace',
    'merge-resolve',
  ]) {
    assert.ok(host.commands.has(name), name)
  }
})

test('merge drafts without injecting, then confirm injects exactly once', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    assert.equal(drafted.kind, 'success')
    assert.match(drafted.text, /尚未注入/)
    assert.equal(host.injected.length, 0, 'drafting must not inject')
    const requestId = requestIdOf(drafted.text)

    const confirmed = await run(host, 'merge-confirm', requestId)
    assert.equal(confirmed.kind, 'success', confirmed.text)
    assert.equal(host.injected.length, 1)
    assert.equal(host.injected[0].id, packetMessageId(requestId))
    assert.equal(host.flushed.length, 1)

    const again = await run(host, 'merge-confirm', requestId)
    assert.equal(again.kind, 'success')
    assert.equal(host.injected.length, 1, 'confirmation is idempotent')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('confirm refuses a stale draft when the branch gained events', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const branch = forkedBranch()
    const host = fakeHost({ workspace, branch })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)
    branch.events.push({
      type: 'turn/start',
      seq: branch.events.length,
      time: 1,
      data: { turn: 3 },
    })
    const confirmed = await run(host, 'merge-confirm', requestId)
    assert.equal(confirmed.kind, 'error')
    assert.match(confirmed.text, /草稿已过期/)
    assert.equal(host.injected.length, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('redraft refreshes the snapshot and allows confirmation', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const branch = forkedBranch()
    const host = fakeHost({ workspace, branch })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)
    branch.events.push({ type: 'turn/start', seq: branch.events.length, time: 1, data: { turn: 3 } })
    const redrafted = await run(host, 'merge-redraft', requestId)
    assert.equal(redrafted.kind, 'success', redrafted.text)
    const confirmed = await run(host, 'merge-confirm', requestId)
    assert.equal(confirmed.kind, 'success', confirmed.text)
    assert.equal(host.injected.length, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('cancel prevents confirmation and undo removes a pending packet', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const firstId = requestIdOf(drafted.text)
    const cancelled = await run(host, 'merge-cancel', firstId)
    assert.equal(cancelled.kind, 'success')
    const confirmCancelled = await run(host, 'merge-confirm', firstId)
    assert.equal(confirmCancelled.kind, 'error')
    assert.equal(host.injected.length, 0)

    const second = await run(host, 'merge-redraft', firstId)
    assert.equal(second.kind, 'success', second.text)
    const confirmed = await run(host, 'merge-confirm', firstId)
    assert.equal(confirmed.kind, 'success', confirmed.text)
    const undone = await run(host, 'merge-undo', firstId)
    assert.equal(undone.kind, 'success', undone.text)
    assert.match(undone.text, /待处理队列/)
    assert.equal(host.agent.inbox.nextStep.length, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('a revoked packet is terminal and a re-merge gets a new generation id', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const first = await run(host, 'merge', 'session-branch')
    const firstId = requestIdOf(first.text)
    const confirmed = await run(host, 'merge-confirm', firstId)
    assert.equal(confirmed.kind, 'success', confirmed.text)

    // Simulate the packet having been consumed, then revoked.
    host.agent.inbox.nextStep.length = 0
    host.sessionEvents.push({
      type: 'user/message',
      seq: 0,
      data: { id: packetMessageId(firstId), role: 'user', content: [], source: { kind: 'dsh-fork-merge' } },
    })
    const undone = await run(host, 'merge-undo', firstId)
    assert.equal(undone.kind, 'success', undone.text)

    const confirmRevoked = await run(host, 'merge-confirm', firstId)
    assert.equal(confirmRevoked.kind, 'error')
    assert.match(confirmRevoked.text, /撤回是终态/)

    const redraftRevoked = await run(host, 'merge-redraft', firstId)
    assert.equal(redraftRevoked.kind, 'error')
    assert.match(redraftRevoked.text, /撤回是终态/)

    const again = await run(host, 'merge', 'session-branch')
    assert.equal(again.kind, 'success', again.text)
    const secondId = requestIdOf(again.text)
    assert.notEqual(secondId, firstId, 'a re-merge must not reuse the withdrawn identity')
    assert.match(secondId, /-r2$/u)
    const confirmedAgain = await run(host, 'merge-confirm', secondId)
    assert.equal(confirmedAgain.kind, 'success', confirmedAgain.text)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('merge-resolve records human arbitration and unblocks confirm', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)
    // inject a detectable conflict into the stored packet
    const { readPacket } = await import('../lib/store.js')
    const stored = await readPacket(workspace, requestId)
    stored.packet.claims = [
      { key: 'parser.api', parentValue: 'old', branchValue: 'new', conflict: true },
    ]
    const { writePacket } = await import('../lib/store.js')
    const { renderPacketFile } = await import('../lib/packet.js')
    await writePacket(workspace, stored.packet, {
      toolCalls: [], files: [], commands: [], assistantTexts: [], userTexts: [], errors: [], eventCount: 0, lastSeq: -1,
    }, renderPacketFile)
    const blocked = await run(host, 'merge-confirm', requestId)
    assert.equal(blocked.kind, 'error')
    assert.match(blocked.text, /必须先裁决/)
    const resolved = await run(host, 'merge-resolve', `${requestId} parser.api branch`)
    assert.equal(resolved.kind, 'success', resolved.text)
    const confirmed = await run(host, 'merge-confirm', requestId)
    assert.equal(confirmed.kind, 'success', confirmed.text)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('the arbitrated value actually reaches the injected body', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)
    const { readPacket, writePacket } = await import('../lib/store.js')
    const { renderPacketFile } = await import('../lib/packet.js')
    const stored = await readPacket(workspace, requestId)
    stored.packet.claims = [
      { key: 'parser.api', parentValue: 'old', branchValue: 'new', conflict: true },
    ]
    await writePacket(workspace, stored.packet, {
      toolCalls: [], files: [], commands: [], assistantTexts: [], userTexts: [], errors: [], eventCount: 0, lastSeq: -1,
    }, renderPacketFile)

    const resolved = await run(host, 'merge-resolve', `${requestId} parser.api branch`)
    assert.equal(resolved.kind, 'success', resolved.text)
    const confirmed = await run(host, 'merge-confirm', requestId)
    assert.equal(confirmed.kind, 'success', confirmed.text)

    const body = host.injected.at(-1).content[0].text
    assert.match(body, /已裁决/, 'resolved claims get their own section')
    assert.match(body, /采用「new」/, 'the chosen value is what the model is told to use')
    assert.match(body, /来源：分支/, 'the provenance of the ruling is recorded')
    assert.equal(body.includes('未裁决前不要自行采用任一值'), false, 'a resolved claim must not still read as pending')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('merge-replace commits a surface replacement and records the delivered range', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)

    const before = host.agent.session.surface.nodes.length
    const replaced = await run(host, 'merge-replace', `${requestId} 2 3`)
    assert.equal(replaced.kind, 'success', replaced.text)

    const { readPacket } = await import('../lib/store.js')
    const stored = await readPacket(workspace, requestId)
    assert.equal(stored.packet.delivery.state, 'delivered')
    assert.equal(stored.packet.delivery.messageId, `dsh-fork-merge:${requestId}:replace`)
    assert.deepEqual(stored.packet.delivery.surfaceRange, { startSeq: 2, endSeq: 3 })
    assert.equal(typeof stored.packet.delivery.replacementSeq, 'number')

    // Nodes 2 and 3 are shadowed by one replacement node.
    assert.equal(host.agent.session.surface.nodes.length, before - 1)
    assert.equal(host.agent.session.surface.replaceGeneration, 1)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('merge-replace refuses a range that is not currently in the surface', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)

    const missing = await run(host, 'merge-replace', `${requestId} 90 91`)
    assert.equal(missing.kind, 'error', missing.text)
    assert.equal(host.agent.session.surface.replaceGeneration, 0, 'a refused replace must not touch the surface')
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('default /merge uses the deterministic draft and makes no model call', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    let calls = 0
    const host = fakeHost({ workspace })
    host.ctx.llm = {
      stream() {
        calls += 1
        throw new Error('model must not be called by default')
      },
    }
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    assert.equal(drafted.kind, 'success', drafted.text)
    assert.equal(calls, 0, 'default /merge must not call the model')
    assert.match(drafted.text, /确定性草稿/)
    assert.equal(host.injected.length, 0)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('/merge --summary calls the model and labels the draft as model-written', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    let calls = 0
    const host = fakeHost({ workspace })
    const originalStream = host.ctx.llm.stream.bind(host.ctx.llm)
    host.ctx.llm = {
      stream(options) {
        calls += 1
        return originalStream(options)
      },
    }
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch --summary')
    assert.equal(drafted.kind, 'success', drafted.text)
    assert.equal(calls, 1, '--summary opts into exactly one model call')
    assert.match(drafted.text, /模型摘要草稿/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('/merge --summary falls back to deterministic when the model fails', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    host.ctx.llm = {
      stream() {
        throw new Error('429 rate limited')
      },
    }
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch --summary')
    assert.equal(drafted.kind, 'success', drafted.text)
    assert.match(drafted.text, /回落到确定性草稿/)
    assert.match(drafted.text, /确定性草稿/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('/merge --summary upgrades an existing deterministic draft', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    let calls = 0
    const host = fakeHost({ workspace })
    const originalStream = host.ctx.llm.stream.bind(host.ctx.llm)
    host.ctx.llm = {
      stream(options) {
        calls += 1
        return originalStream(options)
      },
    }
    registerMergeCommands(host.ctx)
    const first = await run(host, 'merge', 'session-branch')
    assert.equal(first.kind, 'success', first.text)
    assert.equal(calls, 0)
    const upgraded = await run(host, 'merge', 'session-branch --summary')
    assert.equal(upgraded.kind, 'success', upgraded.text)
    assert.equal(calls, 1, '--summary must upgrade instead of silently reusing the deterministic draft')
    assert.match(upgraded.text, /模型摘要草稿/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('merge rejects a non-child session', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const branch = forkedBranch()
    branch.meta.parentSession = 'someone-else'
    const host = fakeHost({ workspace, branch })
    registerMergeCommands(host.ctx)
    const result = await run(host, 'merge', 'session-branch')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /不是.*分叉|not a fork/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('merge without an id discovers the only child branch', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({
      workspace,
      list: [{ sessionId: 'session-branch', parentSessionId: 'session-parent', origin: undefined, running: false }],
    })
    registerMergeCommands(host.ctx)
    const result = await run(host, 'merge', '')
    assert.equal(result.kind, 'success', result.text)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('merge with multiple children asks for an explicit id', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({
      workspace,
      list: [
        { sessionId: 'session-branch', parentSessionId: 'session-parent', running: false },
        { sessionId: 'session-branch-2', parentSessionId: 'session-parent', running: false },
      ],
    })
    registerMergeCommands(host.ctx)
    const result = await run(host, 'merge', '')
    assert.equal(result.kind, 'error')
    assert.match(result.text, /多个分叉/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})

test('status lists drafts and reports staleness', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'fork-merge-'))
  try {
    const host = fakeHost({ workspace })
    registerMergeCommands(host.ctx)
    const drafted = await run(host, 'merge', 'session-branch')
    const requestId = requestIdOf(drafted.text)
    const listed = await run(host, 'merge-status', '')
    assert.equal(listed.kind, 'success')
    assert.match(listed.text, new RegExp(requestId))
    const one = await run(host, 'merge-status', requestId)
    assert.equal(one.kind, 'success')
    assert.match(one.text, /快照未变化/)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
