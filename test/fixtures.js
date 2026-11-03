/**
 * Fixtures shaped like real DSH session events. They are deliberately plain
 * JSON: the projection must work from `inspect()` output without any host
 * package, and tests must be runnable with `node --test`.
 */

/**
 * Build one event.
 *
 * @param {string} type - event type.
 * @param {number} seq - seq.
 * @param {object} data - payload.
 * @returns {object} event.
 */
export function event(type, seq, data) {
  return { type, seq, time: 1_700_000_000_000 + seq, data }
}

/**
 * Build a normal fork child log: inherited prefix, inherited marker, then
 * branch-owned events.
 *
 * @param {object} [options] - fixture options.
 * @param {boolean} [options.withCompactionSeed] - include a same-type but empty seed before the marker.
 * @returns {object} inspection-shaped value.
 */
export function forkedBranch(options = {}) {
  const inherited = [
    event('turn/start', 0, { turn: 1 }),
    event('user/message', 1, {
      id: 'msg-user-1',
      role: 'user',
      content: [{ type: 'text', text: 'Fix the parser.' }],
      source: { kind: 'user' },
    }),
    event('assistant/message', 2, {
      turn: 1,
      step: 1,
      message: {
        id: 'msg-asst-1',
        role: 'assistant',
        content: [{ type: 'text', text: 'I will inspect it.' }],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
    }),
    event('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }),
  ]
  const seeds = []
  if (options.withCompactionSeed === true) {
    seeds.push(event('session/end-seed', 4, {}))
  }
  const markerSeq = 4 + seeds.length
  seeds.push(event('session/end-seed', markerSeq, { inherited: true }))
  const branchOwned = [
    event('turn/start', markerSeq + 1, { turn: 2 }),
    event('user/message', markerSeq + 2, {
      id: 'msg-user-2',
      role: 'user',
      content: [{ type: 'text', text: 'Branch task: fix parse() and run tests.' }],
      source: { kind: 'user' },
    }),
    event('assistant/message', markerSeq + 3, {
      turn: 2,
      step: 1,
      message: {
        id: 'msg-asst-2',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Editing src/parser.ts and running the suite.' },
          {
            type: 'tool-call',
            id: 'call-1',
            name: 'bash',
            arguments: JSON.stringify({ command: 'npm test -- parser' }),
          },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
    }),
    event('tool/call', markerSeq + 4, {
      turn: 2,
      step: 1,
      callId: 'call-1',
      name: 'bash',
      arguments: JSON.stringify({ command: 'npm test -- parser' }),
    }),
    event('tool/result', markerSeq + 5, {
      turn: 2,
      step: 1,
      message: {
        id: 'msg-tool-1',
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-1',
            content: [{ type: 'text', text: 'PASS src/parser.test.ts (12 tests)' }],
          },
        ],
        source: { kind: 'tool', callId: 'call-1' },
        toolCallId: 'call-1',
      },
    }),
    event('assistant/message', markerSeq + 6, {
      turn: 2,
      step: 2,
      message: {
        id: 'msg-asst-3',
        role: 'assistant',
        content: [
          { type: 'text', text: 'Fixed src/parser.ts; tests pass. One edge case remains open.' },
          {
            type: 'tool-call',
            id: 'call-2',
            name: 'edit',
            arguments: JSON.stringify({ file_path: 'src/parser.ts', old_string: 'a', new_string: 'b' }),
          },
        ],
        source: { kind: 'model', provider: 'p', model: 'm' },
      },
      stream: [],
    }),
    event('tool/call', markerSeq + 7, {
      turn: 2,
      step: 2,
      callId: 'call-2',
      name: 'edit',
      arguments: JSON.stringify({ file_path: 'src/parser.ts', old_string: 'a', new_string: 'b' }),
    }),
    event('tool/result', markerSeq + 8, {
      turn: 2,
      step: 2,
      message: {
        id: 'msg-tool-2',
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-2',
            content: [{ type: 'text', text: 'Applied edit to src/parser.ts' }],
          },
        ],
        source: { kind: 'tool', callId: 'call-2' },
        toolCallId: 'call-2',
      },
    }),
    event('turn/end', markerSeq + 9, { turn: 2, reason: { kind: 'completed' } }),
  ]
  const events = [...inherited, ...seeds, ...branchOwned]
  return {
    meta: {
      id: 'session-branch',
      parentSession: 'session-parent',
      isSeeded: true,
      version: 4,
    },
    // Copied prefix only: the fork marker sits at this index and is excluded.
    inheritedEventCount: inherited.length,
    events,
  }
}

/**
 * Build a parent session log with no fork.
 *
 * @returns {object} inspection-shaped value.
 */
export function plainSession() {
  return {
    meta: { id: 'session-plain', isSeeded: false, version: 4 },
    inheritedEventCount: 0,
    events: [
      event('turn/start', 0, { turn: 1 }),
      event('user/message', 1, {
        id: 'msg-plain-1',
        role: 'user',
        content: [{ type: 'text', text: 'hello' }],
        source: { kind: 'user' },
      }),
      event('turn/end', 2, { turn: 1, reason: { kind: 'completed' } }),
    ],
  }
}

/**
 * Build a compaction-only session that must be rejected as a fork.
 *
 * @returns {object} inspection-shaped value.
 */
export function compactionSession() {
  const inspection = plainSession()
  inspection.meta = { id: 'session-compacted', parentSession: 'session-parent', isSeeded: true, version: 4 }
  inspection.events = [...inspection.events, event('session/end-seed', 3, {})]
  inspection.inheritedEventCount = 0
  return inspection
}
