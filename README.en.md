# dsh-fork-merge

**English** | [中文](./README.md)

> Merge a forked DeepSeek Harness session's work back into its parent — without polluting the parent's context.
>
> **Merge only, no fork.** DSH already forks sessions. This plugin covers the other half: what the branch actually did, brought back into the parent session.

---

## Why

DSH Desktop lets you fork a conversation into two and run them independently. But there is only divergence, no convergence: the parent session has no idea what the fork changed, ran, or learned. You read the branch yourself and paste a summary back by hand.

This plugin automates that step — and deliberately **never injects automatically**:

```
Branch session (edits code, runs tests, hits walls)
   │  /merge
   ▼
Merge packet draft (packet.json / packet.md / evidence.jsonl, on disk, reviewable)
   │  human reviews
   ▼  /merge-confirm <id>
Parent session (receives the context on its next step)
```

That human gate is intentional; see [Design tradeoffs](#design-tradeoffs).

## What it does

| Capability | Detail |
|---|---|
| Deterministic drafting | `/merge` projects evidence from the branch's **full event log** (`sessionController.inspect()`, including `tool/result`). **No model call**, no quota, immune to rate limits |
| Optional model summary | Only `/merge --summary` spends one model call for semantic conclusions; on failure it falls back to the deterministic body instead of failing |
| Human-gated injection | `/merge-confirm` is the only injection path; the agent has no tool that could approve on your behalf |
| Surface replacement | `/merge-replace` swaps a model-visible history range for the packet; **the event log and your transcript stay untouched** |
| L2 conflict arbitration | Under `--summary`, the model flags where branch and parent assert different values for the same fact; the plugin blocks confirmation until a human rules, records the ruling, and writes the chosen value into the injected body |
| Idempotent / staleness-guarded | Injection message id is fixed at `dsh-fork-merge:<requestId>` (`…:replace` for replacement delivery); branch or parent drift makes the draft stale and refuses confirmation |
| Reversible | Pending packets are removed from the inbox; consumed ones get a revocation notice (revocation is terminal) |

## Commands

All commands run in the **target parent session**:

| Command | Meaning |
|---|---|
| `/merge [branch-session-id]` | Read the fork's full event log and draft a deterministic packet. No model call, never injects. Picks the only fork when the id is omitted |
| `/merge ... --summary` | Opt into one model call for the semantic summary; falls back to deterministic on failure |
| `/merge-confirm <id>` | Human gate: inject the reviewed packet (does not wake the agent; lands on the next step) |
| `/merge-redraft <id> [--summary]` | Re-draft after the branch gained events |
| `/merge-status [id]` | Show state, cursors, and staleness |
| `/merge-cancel <id>` | Cancel a draft that was never injected |
| `/merge-undo <id>` | Remove a pending packet, or append a revocation notice after it was consumed |
| `/merge-replace <id> <start-seq> <end-seq>` | Replace an explicit model-surface range with the packet. Log untouched |
| `/merge-resolve <id> <key> <parent\|branch\|both\|custom> [value]` | Rule on an L2 conflict flagged by `--summary`; the ruling is written into the body injected afterwards |

Packets are stored in `<workspace>/.dsh/merge-packets/<request-id>/`:

- `packet.json` — machine-readable: identity, cursors, claims, delivery state
- `packet.md` — the full human-readable packet
- `evidence.jsonl` — deterministic evidence (tool calls, commands, errors)

## Install

Requirements: a **Web or Desktop profile**, DSH `>=0.2.1-rc.5 <0.3.0` (tested on 0.2.1-rc.5 and 0.2.2-rc.1), Node `>=22.19.0`, pnpm.

> ⚠️ **Web / Desktop profile is required.** The plugin depends on the `sessionController` service, which `dsh-web-app` provides; `headless` / `acp` / `sdk` profiles do not have it. When a Cordis `inject` is unsatisfied the plugin **neither activates nor reports an error** — after installing you would see no `/merge*` commands at all, with no diagnostic.

**Option 1: install from a local checkout (recommended; not published to npm)**

```bash
git clone https://github.com/V-dev-388/dsh-fork-merge.git
dsh plugin --profile <your-profile> add /absolute/path/to/dsh-fork-merge
```

`dsh plugin add` appends the package to the profile's `dsh.profile.bundles` layer stack, and its `cordis.patch.yml` inserts the plugin row. Restart DSH afterwards.

**Option 2: let the agent install it**

```
plugin_manager install_bundle, target = absolute path to this checkout
```

**Upgrading / moving machines**: `engines.dsh` declares `>=0.2.1-rc.5 <0.3.0`, covering all of 0.2.x (including RCs). **0.3.0 and later are refused**, because the plugin uses DSH internals that are not guaranteed across a minor bump.

> ⚠️ **The failure is silent**: on a version mismatch DSH skips the whole bundle and leaves one `skippedBundles` line in the startup log — nothing appears in the GUI. The symptom is "the plugin just disappeared". If you have confirmed the new version is compatible, edit `engines.dsh` in `package.json` and reinstall; or grant an exemption for the exact version pair with `dsh plugin allow-version`.

## Configuration

No config file. Behavior is entirely driven by command arguments.

Conventions worth knowing:

- Packets live under the **current session's workspace** (`session.header.cwd`) in `.dsh/merge-packets/`. They never enter `$DSH_HOME`, and the plugin creates no new session event type.
- The plugin declares `inject = ['commands', 'sessionController', 'llm', 'sessions']`; `llm` is only touched by the `--summary` path.

## Design tradeoffs

**Why require human confirmation?** A merge packet becomes part of the parent session's context, and the model acts on it. Automatic merging would let a branch's conclusions change the parent's basis for reasoning without review. The reference implementation `pi-context-tree` has the same shape with `/merge --squash`: draft → confirm → commit. This plugin deliberately registers **no agent tools at all**, so the model has no injection channel.

**Why no model call by default?** The first version treated "the model writes the semantic summary" as a required step, so a 429 on the model failed the entire `/merge` — even though the files, commands, and test results had already been extracted. Making it "deterministic core + optional model enrichment" removed the quota dependency from `/merge`. The model only writes semantic fields; files and commands always come from deterministic evidence and cannot be invented.

**Why not `session-reference`?** It is a lossy projection: user/assistant text only, dropping all `tool/result`, `tool-call`, `reasoning`, and injected context, capped at 3 references / 64KB. It is a *recap*, not a *merge*. This plugin reads the full log through `ctx.sessionController.inspect()`.

**Why no event-level true merge?** There is no API (`mergeSession` / `importEvents` / `adoptEvents` all have zero hits), fork children inherit the parent's seq space with no renumbering utility, and hand-rolled renumbering risks corrupting session files. Poor return on effort; explicitly out of scope.

**Why pin the minor instead of the exact version?** The plugin uses DSH internals (the Surface layer, `agent.inject()`, the v4 message format), which are not a stable public API and are not guaranteed across a minor bump (0.2 -> 0.3), hence the `<0.3.0` ceiling. But pinning the exact patch is too costly: every DSH RC release would silently disable the plugin, with no GUI signal at all — the first version pinned `0.2.1-rc.5`, and when DSH moved to `0.2.2-rc.1` the plugin simply vanished. Pinning the minor is the balance between a compatibility promise and upgrade resilience.

## Verified boundaries

These were established by testing against a running DSH, not inferred:

| Item | Result |
|---|---|
| Can a plugin issue `surfaceOp: 'replace'`? | ✅ Yes. Commits, `replaceGeneration` +1, original events remain in the log |
| Second replace of the same range | ❌ Refused. The plugin raises `surface/range-absent` first (`The selected range is no longer on the model surface…`); DSH itself refuses it too, even if the plugin check is bypassed |
| Replacing the system head (node 0) | ❌ Refused; protected |
| v4 message with `source.kind: 'plugin'` | ❌ Refused. Requires a producer-owned kind (this plugin uses `dsh-fork-merge`); otherwise injection succeeds and the *next* model request fails |
| `agent.inject()` granularity | Writes only `agent/inbox/spliced`; becomes `user/message` on the next admitted step. "Injected" ≠ "well-formed" |
| Detecting a fork marker | Only `data.inherited === true`. Compaction also emits a same-type `session/end-seed` with `data: {}`; matching on type misidentifies it |
| Fork boundary index | The marker sits **at** `inheritedEventCount` (not `-1`) |
| Undoing a replacement delivery | No native unreplace; revocation can only append a notice, never promise the original model view is restored |

## Development

```bash
git clone https://github.com/V-dev-388/dsh-fork-merge.git
cd dsh-fork-merge
npm test          # 57 tests, zero third-party dependencies (node --test)
node --check index.js
```

- **Host-only, zero runtime dependencies**: Node built-ins and public Host services only; no third-party imports.
- Test coverage: evidence projection and path filtering, packet normalization and section-budgeted rendering, staleness detection, delivery idempotency and revocation, Surface replace range resolution and system head protection, the L2 conflict gate and delivery of the ruling, and the full command flow against a fake Host context (including `/merge-replace` end to end).

Source layout:

| File | Responsibility |
|---|---|
| `index.js` | Plugin entry; registers 8 commands, no tools |
| `lib/projection.js` | Lineage validation, branch slicing, deterministic evidence, recent parent context |
| `lib/draft.js` | Deterministic draft (model-free) plus the optional model summary path |
| `lib/packet.js` | JSON schema, normalization, Markdown rendering, section-budgeted inline body |
| `lib/store.js` | Atomic persistence under the workspace `.dsh/merge-packets/` |
| `lib/delivery.js` | Idempotent injection, location, revocation, semantic cursor |
| `lib/surface.js` | Replace range derivation, head protection, replacement commit |
| `lib/conflict.js` | L2 claims comparison, human arbitration, confirmation gate |
| `lib/commands.js` | Command orchestration; `/merge-confirm` is the only injection entry |

## Related projects

- [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) (MIT) — the official multi-session parallel prototype. It does not fork, does not handle conflicts, and does not use the Surface layer, so it does not solve this problem; but this plugin borrows three practices it validated: reading full events via `sessionController.inspect()`, `inject` without waking, and inline bodies with `read:` pointers.
- [`navbytes/pi-context-tree`](https://github.com/navbytes/pi-context-tree) — its `/merge --squash` shape (human confirmation + decision record + `/undo`) is the direct reference for this design. The `pi` host shares a dependency with DSH, but the data structures differ (`pi` uses a native tree; DSH uses a flat event log plus `parentSession` in the header), so it cannot be ported directly.
- [`robiteame/dsh-session-tree-extension`](https://github.com/robiteame/dsh-session-tree-extension) — brings forking to DSH (`/tree` `/fork` `/clone`) with **no merge**. This project does not rebuild forking.

## License

[MIT](./LICENSE)
