# S08 Plugin Host Contract Proposal — Experience Acceptance (AC21 / AC24)

Status: **draft for alignment with the host (orca 二开)**. Host field names and transport
are **not frozen**. The plugin accepts a configurable field-name map through
`createHostTrustedContextAdapter(...)`; the names below are only the default draft.

All examples are redacted: synthetic bot/project/worktree/run/dispatch identifiers and
markers. No tokens, real endpoints, real user data or real credentials appear here.

## 1. Boundary and trust model

- The host passes **trusted context** as a separate argument to
  `HindsightExperienceAcceptance.handleHostCall(trustedHostContext, request, options?)`.
  The host must populate it from its own authenticated session/authorization state.
- The plugin **never** reads caller, target Bot, project, worktree, run, dispatch,
  permissions or review mode from `request` fields or HTTP headers. Unknown request
  fields and `options.headers` are ignored on purpose.
- The host continues to own request rejection for callers outside existing Bot/project
  authorization; the plugin independently re-checks the current trusted permissions and
  ownership before listing, deciding or promoting.
- The host keeps **no candidate copy** and sends **no per-item acceptance notification**.
  Candidates, decisions, promotion state and mode are plugin-owned.

## 2. Draft trusted context fields (`HostTrustedContext`)

| Logical field | Draft name | Type | Required | Notes |
| --- | --- | --- | --- | --- |
| Current caller | `caller` | `{ kind: 'user' \| 'bot'; id: string }` | yes | Flattened `callerKind` + `callerId` also supported via adapter mapping |
| Target / dispatch-main Bot | `targetBotId` | `string` | yes | Must identify the Bot whose bank holds candidates |
| Project | `projectKey` | `string` | yes | Used in candidate ownership tag |
| Worktree | `worktreeId` | `string` | yes | Distinguishes reused worktrees |
| Run | `runId` | `string` | yes | Distinguishes runs reusing a worktree |
| Dispatch | `dispatchId` | `string` | yes | Original dispatch whose candidates are reviewed |
| Current effective permissions | `permissions` | `{ botPrivate; botProject; projectShared; sessionScratch }` each `'rw' \| 'ro' \| 'none'` | yes | Review requires `botPrivate === 'rw'` or `botProject === 'rw'`; listing requires either not `'none'` |
| Review mode (optional hint) | `reviewMode` | `'bot' \| 'human'` | no | If present, must equal the plugin-maintained persisted mode, otherwise `MODE_MISMATCH` |

The plugin maintains the decision-right switch itself (`getMode` / `setMode`), default
`'bot'`. Only a `user` caller with bank write permission may switch it; a Bot attempt is
rejected (`MODE_SWITCH_UNAUTHORIZED`). The persisted mode is authoritative and is
scoped to `endpoint | bankId | projectKey`.

## 3. Operations (`request`)

| Request | Who may call | Effect |
| --- | --- | --- |
| `{ "op": "list" }` (alias `"state"`) | target Bot or user with bank read | Returns candidate items for the original dispatch and their per-item decision/promotion state. Same range in both modes. |
| `{ "op": "decide", "documentId": "...", "decision": "accept" \| "reject" }` | Default mode: only `caller.kind === 'bot' && caller.id === targetBotId`. Human mode: only `caller.kind === 'user'`. Requires bank write. | Persists the per-item decision; rejecting marks `promotion: "not_applicable"`; accepting marks `promotion: "pending"`. Does not promote. |
| `{ "op": "promote" }` | Same reviewer authorization as `decide` (current mode) | Promotes **only** accepted candidates; idempotent retry via same operation. |
| `{ "op": "getMode" }` | target Bot or user with bank read | Returns persisted mode. |
| `{ "op": "setMode", "mode": "bot" \| "human" }` | Only `caller.kind === 'user'` with bank write | Persists mode. |

## 4. Response shapes

### 4.1 Candidate list (`list`)

```json
{
  "ok": true,
  "bankId": "orca::bot::bot-main",
  "mode": "bot",
  "targetBotId": "bot-main",
  "projectKey": "proj-alpha",
  "worktreeId": "W1",
  "runId": "R1",
  "dispatchId": "D1",
  "items": [
    {
      "documentId": "experience::bot-main::proj-alpha::W1::R1::D1::jia",
      "bankId": "orca::bot::bot-main",
      "ownership": {
        "bankId": "orca::bot::bot-main",
        "botId": "bot-main",
        "projectKey": "proj-alpha",
        "worktreeId": "W1",
        "runId": "R1",
        "dispatchId": "D1"
      },
      "tags": ["scope:private", "project:proj-alpha", "wip", "run:R1", "dispatch:D1", "worktree:W1"],
      "textLength": 42,
      "memoryUnitCount": 1,
      "writeStatus": "complete",
      "decision": "accepted",
      "promotion": "promoted",
      "decider": { "kind": "bot", "id": "bot-main" },
      "decidedAt": "2026-01-01T00:00:00.000Z",
      "promotedAt": "2026-01-01T00:00:01.000Z"
    }
  ]
}
```

Item field notes:

| Field | Type | Optional | Meaning |
| --- | --- | --- | --- |
| `documentId` | `string` | no | Independent Hindsight document per experience (`experience::<bot>::<project>::<worktree>::<run>::<dispatch>::<experienceId>`) |
| `bankId` | `string` | no | Resolved target Bot bank |
| `ownership` | object | no | Verified bank/bot/project/worktree/run/dispatch |
| `tags` | `string[]` | no | Document tags reported by Hindsight |
| `textLength`, `memoryUnitCount` | `number` | yes | Reported by Hindsight document list |
| `writeStatus` | `'pending' \| 'complete'` | no | `pending` when `text_length <= 0` or `memory_unit_count <= 0`; such items cannot be promoted |
| `decision` | `'unselected' \| 'accepted' \| 'rejected'` | no | `unselected` is not acceptance and is never promoted |
| `promotion` | `'not_selected' \| 'not_applicable' \| 'pending' \| 'promoted' \| 'failed'` | no | Per-document promotion state |
| `promotionError` | `string` | yes | Per-document failure (e.g. `WRITE_INCOMPLETE`, `DOCUMENT_NOT_FOUND`, HTTP/transport error) |
| `decider`, `decidedAt`, `promotedAt` | object/string | yes | Present once the corresponding step happened |

### 4.2 Decision (`decide`)

```json
{
  "ok": true,
  "mode": "human",
  "item": {
    "documentId": "experience::bot-main::proj-alpha::W1::R1::D1::yi",
    "bankId": "orca::bot::bot-main",
    "ownership": { "bankId": "orca::bot::bot-main", "botId": "bot-main", "projectKey": "proj-alpha", "worktreeId": "W1", "runId": "R1", "dispatchId": "D1" },
    "tags": ["scope:private", "project:proj-alpha", "wip", "run:R1", "dispatch:D1", "worktree:W1"],
    "writeStatus": "complete",
    "decision": "rejected",
    "promotion": "not_applicable",
    "decider": { "kind": "user", "id": "user-reviewer" },
    "decidedAt": "2026-01-01T00:00:00.000Z"
  }
}
```

Repeating the same decision is idempotent. Changing an already-promoted decision returns
`ALREADY_PROMOTED`.

### 4.3 Promotion (`promote`, also used for retry)

```json
{
  "ok": true,
  "bankId": "orca::bot::bot-main",
  "dispatchId": "D1",
  "runId": "R1",
  "hasFailures": true,
  "allAcceptedPromoted": false,
  "items": [
    { "documentId": "experience::bot-main::proj-alpha::W1::R1::D1::jia", "decision": "accepted", "promotion": "promoted", "writeStatus": "complete" },
    { "documentId": "experience::bot-main::proj-alpha::W1::R1::D1::yi", "decision": "accepted", "promotion": "failed", "promotionError": "PATCH /v1/default/banks/.../documents/... returned 500", "writeStatus": "complete" }
  ]
}
```

- Only accepted items appear. Success is per document; a batch is **not** atomic, so
  `hasFailures` / per-item `promotion` distinguish partial failure.
- Retrying `promote` skips already-promoted items (no repeated tag PATCH, no duplicate
  documents, accepted set unchanged) and retries failed/pending items.
- A successful promotion removes only `wip`, `run:<runId>` and `worktree:<worktreeId>`
  from that document via `PATCH .../documents/{documentId}` with `remove_tags`. It never
  adds tags, creates memories, modifies project knowledge banks, document links or shared
  documents, or changes Bank ACLs.
- The plugin recall path filters out memories carrying `wip`, so rejected/unselected
  items and not-yet-promoted accepted items are not returned; promoted items remain
  discoverable by topic from a history-less session within the same authorization scope.

### 4.4 Mode (`getMode` / `setMode`)

```json
{ "ok": true, "mode": "bot" }
```

## 5. Error responses

Domain rejections return `{ "ok": false, "error": { "code", "message", "documentId?" } }`.
Unexpected Hindsight/transport failures during listing/promotion surface as **per-item**
failures in `promote` (or propagate as transport errors where no item result exists), so
host callers should treat non-`ok` results and per-item failed statuses separately.

| Code | Suggested host status | Meaning |
| --- | --- | --- |
| `INVALID_HOST_CONTEXT` | 400 / 500 | Missing/malformed trusted context (even if request carries fields) |
| `INVALID_REQUEST` | 400 | Bad request shape, documentId, decision or mode |
| `PERMISSION_DENIED` | 403 | Current effective permissions lack bank read/write for the operation |
| `CALLER_UNAUTHORIZED` | 403 | Bot other than the target Bot requested the dispatch review |
| `DECIDER_UNAUTHORIZED` | 403 | Wrong decider for current mode (e.g. Bot in human mode, user in default Bot mode, other Bot) |
| `MODE_SWITCH_UNAUTHORIZED` | 403 | Non-user attempted to switch mode |
| `MODE_MISMATCH` | 409 | Optional `reviewMode` hint disagrees with plugin-persisted mode |
| `OWNERSHIP_MISMATCH` | 404 / 409 | Document is not a pending experience of this target bank + project + worktree + run + dispatch (old run, other dispatch/worktree/bank, ordinary note, already promoted) |
| `ALREADY_PROMOTED` | 409 | Attempt to change decision after promotion |
| `UNSUPPORTED_OPERATION` | 400 | Unknown `op` |

Sample rejection:

```json
{
  "ok": false,
  "error": {
    "code": "OWNERSHIP_MISMATCH",
    "message": "Document is not a pending experience of dispatch 'D1' in this run/worktree/bank",
    "documentId": "experience::bot-main::proj-alpha::W1::R0::D0::old-run"
  }
}
```

## 6. Storage and ownership assumptions

- Plugin persistent state is stored under `storageKey = hindsight.experienceAcceptance.v1`
  (through `orca.storage` / provided `acceptanceStorage`) as an envelope keyed by
  `endpoint | bankId | projectKey`, containing `mode` and per-document decisions with
  promotion status/error. Persistent accepted list allows restart and idempotent retry.
- Candidate documents live in the target Bot's Hindsight bank. The ownership tags are
  `wip`, `scope:private`, `project:<projectKey>`, `run:<runId>`, `dispatch:<dispatchId>`
  and `worktree:<worktreeId>`. Document IDs also embed bot/project/worktree/run/dispatch.
- Host-side write receipt id/uri is not required; the candidate list is enumerated from
  Hindsight document listing per dispatch. The plugin verifies ownership per item before
  accepting/promoting.
- Tag-based partial update assumes Hindsight supports
  `PATCH /v1/default/banks/{bank_id}/documents/{document_id}` with `remove_tags` /
  `add_tags` (verified against Hindsight `v1.3.2` reference test:
  `https://raw.githubusercontent.com/hindsightai/hindsight/v1.3.2/hindsight-api-slim/tests/test_document_tags_partial_patch.py`).
  If an older server rejects this call, promotion fails per document and is retryable.

## 7. Executable host-alignment / integration steps

1. **Map host field names (optional):** if the host's trusted context uses different field
   names, construct the plugin with
   `createHostTrustedContextAdapter({ callerKind: '<host field>', callerId: '<host field>', targetBotId: '<host field>', projectKey: '<host field>', worktreeId: '<host field>', runId: '<host field>', dispatchId: '<host field>', permissions: '<host field>', reviewMode: '<host field>' })`.
   Suggested draft names in §2 are the default; align before freezing any host schema.
2. **Provide trusted context:** host authenticates the caller and passes caller kind/id,
   target Bot, project, worktree, run, dispatch, effective permissions and optionally
   `reviewMode` as the separate `trustedHostContext` argument. Never derive these from the
   plugin request payload or headers.
3. **Mode switch:** host calls `getMode` for UI state and `setMode` only for user-initiated
   switches; Bot attempts stay rejected. Persisted mode is authoritative; host may mirror
   it in its UI and pass matching `reviewMode` hint when calling list/decide/promote.
4. **Review flow:** host calls `list` for the dispatch, shows per-item status, sends
   `decide` per item, then `promote`; display `hasFailures`/per-item `promotionError` and
   expose retry (`promote` again). Treat success and failure per document; do not assume
   batch atomicity.
5. **Recall check:** after promotion, open a fresh session with no lineage history in the
   same Bot/project authorization scope, query the shared topic marker, and verify only
   accepted items are recalled. Check an unrelated marker/other Bot bank is not returned.
6. **Isolation check:** snapshot project knowledge bank contents, document links and
   shared documents before/after promotion; verify unchanged and no knowledge-bank
   mutation requests appear.
7. **Local isolated validation (already run):** from the plugin repo run
   `npm run verify` (typecheck, build, all tests including `src/s08-experience-acceptance.test.ts`)
   against mock host + mock Hindsight in memory/temp storage. No real Hindsight, OpenViking,
   credentials or user data.
8. **Real integration validation (to be led by user):** run the same steps against a real
   Hindsight instance using an isolated test Bot/bank with test markers; confirm document
   tag PATCH support and recall behavior, then repeat from a history-less session and verify
   project KB/link snapshots stay unchanged.

## 8. Verified vs not verified

**Verified with mock host + mock Hindsight (isolated):** candidate list/ownership, default
and human mode decider rules and switch persistence, forged request/header rejection,
partial promotion failure and per-document retry, idempotent retry without duplicate
documents or visibility expansion, incomplete retain write blocking promotion, same
worktree run isolation, history-less topic recall only accepted items, project knowledge
bank/link snapshot unchanged.

**Not verified here:** real host (orca 二开) integration and field names, real Hindsight
service behavior/version compatibility, real OpenViking, real authentication/credential
flow, direct Hindsight MCP recall outside the plugin recall filter (WIP suppression is
implemented in the plugin recall path), and cross-service end-to-end operation.