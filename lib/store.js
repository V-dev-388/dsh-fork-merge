/**
 * Workspace-backed packet store. Drafts are files, not plugin-private state:
 * they survive restarts, are inspectable by the user, and never enter the
 * session log as a new event type.
 *
 * Layout: `<workspace>/.dsh/merge-packets/<requestId>/packet.json`,
 * `packet.md`, `evidence.jsonl`.
 *
 * @module dsh-fork-merge/store
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Directory name under the workspace `.dsh` root. */
const STORE_DIR = 'merge-packets'

/**
 * Resolve the store root for one workspace directory.
 *
 * @param {string} workspace - absolute workspace directory.
 * @returns {string} absolute store root.
 */
export function storeRoot(workspace) {
  return join(workspace, '.dsh', STORE_DIR)
}

/**
 * Ensure the store directory exists.
 *
 * @param {string} workspace - absolute workspace directory.
 * @returns {Promise<string>} store root.
 */
export async function ensureStore(workspace) {
  const root = storeRoot(workspace)
  await mkdir(root, { recursive: true })
  return root
}

/**
 * Read one packet, or undefined when absent/corrupt.
 *
 * @param {string} workspace - workspace directory.
 * @param {string} requestId - merge request id.
 * @returns {Promise<{ packet: object, packetPath: string, evidencePath: string } | undefined>} stored packet.
 */
export async function readPacket(workspace, requestId) {
  const root = storeRoot(workspace)
  const packetPath = join(root, requestId, 'packet.json')
  let raw
  try {
    raw = await readFile(packetPath, 'utf8')
  } catch {
    return undefined
  }
  try {
    return {
      packet: JSON.parse(raw),
      packetPath,
      evidencePath: join(root, requestId, 'evidence.jsonl'),
    }
  } catch {
    return undefined
  }
}

/**
 * Write one packet and its evidence. The Markdown view is regenerated from the
 * packet so the two can never disagree.
 *
 * @param {string} workspace - workspace directory.
 * @param {object} packet - normalized packet.
 * @param {object} evidence - deterministic evidence projection.
 * @param {(packet: object) => string} renderMarkdown - renderer from packet.js.
 * @returns {Promise<{ packetPath: string, evidencePath: string, markdownPath: string }>} paths.
 */
export async function writePacket(workspace, packet, evidence, renderMarkdown) {
  const root = await ensureStore(workspace)
  const dir = join(root, packet.requestId)
  await mkdir(dir, { recursive: true })
  const packetPath = join(dir, 'packet.json')
  const evidencePath = join(dir, 'evidence.jsonl')
  const markdownPath = join(dir, 'packet.md')
  await writeFile(packetPath, `${JSON.stringify(packet, null, 2)}\n`, 'utf8')
  await writeFile(evidencePath, renderEvidenceJsonl(evidence), 'utf8')
  await writeFile(markdownPath, renderMarkdown(packet), 'utf8')
  return { packetPath, evidencePath, markdownPath }
}

/**
 * Persist only a packet's JSON and Markdown view, leaving the evidence file
 * untouched. Used for delivery/status transitions so the original evidence is
 * never rewritten by a state change.
 *
 * @param {string} workspace - workspace directory.
 * @param {object} packet - full packet value to persist.
 * @param {(packet: object) => string} renderMarkdown - renderer.
 * @returns {Promise<{ packetPath: string, evidencePath: string, markdownPath: string }>} paths.
 */
export async function updatePacket(workspace, packet, renderMarkdown) {
  const root = storeRoot(workspace)
  const dir = join(root, packet.requestId)
  await mkdir(dir, { recursive: true })
  const packetPath = join(dir, 'packet.json')
  const markdownPath = join(dir, 'packet.md')
  await writeFile(packetPath, `${JSON.stringify(packet, null, 2)}\n`, 'utf8')
  await writeFile(markdownPath, renderMarkdown(packet), 'utf8')
  return { packetPath, evidencePath: join(dir, 'evidence.jsonl'), markdownPath }
}

/**
 * List stored packet summaries, newest first.
 *
 * @param {string} workspace - workspace directory.
 * @returns {Promise<Array<{ requestId: string, state: string, branchSessionId: string, createdAt: string }>>} summaries.
 */
export async function listPackets(workspace) {
  const root = storeRoot(workspace)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const summaries = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const stored = await readPacket(workspace, entry.name)
    if (stored === undefined) continue
    summaries.push({
      requestId: entry.name,
      state: stored.packet?.delivery?.state ?? 'draft',
      branchSessionId: stored.packet?.branchSessionId ?? '',
      createdAt: stored.packet?.createdAt ?? '',
    })
  }
  return summaries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
}

/**
 * Render evidence as JSONL (one tool call per line).
 *
 * @param {object} evidence - evidence projection.
 * @returns {string} JSONL text.
 */
export function renderEvidenceJsonl(evidence) {
  const lines = []
  for (const call of evidence.toolCalls ?? []) {
    lines.push(JSON.stringify({ kind: 'tool-call', ...call }))
  }
  for (const error of evidence.errors ?? []) {
    lines.push(JSON.stringify({ kind: 'error', text: error }))
  }
  for (const text of evidence.assistantTexts ?? []) {
    lines.push(JSON.stringify({ kind: 'assistant-text', text }))
  }
  for (const text of evidence.userTexts ?? []) {
    lines.push(JSON.stringify({ kind: 'user-text', text }))
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}
