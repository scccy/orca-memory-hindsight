# S08 Plugin Host Contract Proposal — Experience Acceptance (AC21 / AC24)

Status: **draft aligned with host wiring draft v1, the host confirmation on original
Provider/Bank/scope ownership fixation, the host S08 HTTP MCP contract answers
(`authorization: Bearer` relay credential, `toolOperations` whitelist, seven mirror
headers, user-only mode switch with independent configuration permission, and the
single-dispatch authorization boundary), and the relay wiring pass.**
Host field names and transport are **not frozen**. The plugin accepts a configurable
field-name map through `createHostTrustedContextAdapter(...)`; `HOST_V1_FIELD_NAMES` /
`createHostV1ContextAdapter()` is the preset for the v1 draft below. Swapping in another
adapter preset is the intended alignment path.

All examples are redacted: synthetic bot/project/worktree/run/dispatch identifiers and
markers. No tokens, real endpoints, real user data or real credentials appear here.

## 1. Boundary and trust model

- The host resolves the original dispatch record in its own boundary
  (`resolveDispatchMemoryTools` by `targetDispatchId`) and passes the **flat trusted
  context** as a separate argument to
  `HindsightExperienceAcceptance.handleHostCall(trustedHostContext, request, options?)`.
- The plugin **never** reads caller, target Bot, project, worktree, run, dispatch,
  permissions or review mode from `request` fields or mirror headers
  (`x-orca-memory-*`). Unknown request fields and `options.headers` are ignored on purpose.
- The host rejects invalid/old Worker credentials, impersonation, revoked routes and
  unauthorized callers **before** forwarding to the plugin. Rejected entries carry
  `{ ok: false, code: 'FORBIDDEN', reason, status?, message }` and perform zero plugin
  calls. The plugin still re-checks trusted caller, current permissions and original
  ownership on every operation (defense in depth).
- A `worker` caller is rejected by the host (`worker_caller`) and independently by the
  plugin with `CALLER_UNAUTHORIZED` for every acceptance operation.
- The host keeps **no candidate copy** and sends **no per-item acceptance notification**.
  Candidates, decisions, promotion state and the decision-right mode are plugin-owned.
- Ordinary recall/sync paths are unaffected by acceptance-only requirements. Missing
  dispatch/caller fields reject only acceptance operations (`INVALID_HOST_CONTEXT`).
- The plugin also exposes a **real loopback HTTP MCP relay entry**
  (`ExperienceMcpHttpServer`, returned through `getSessionMcpConfig`) for host relay
  forwarding via standard MCP `tools/list` and `tools/call`. The entry independently
  verifies a host-relay credential before parsing any scope header or business request,
  rejects direct/self-forged callers with zero business calls/Hindsight requests, and
  keeps the host-only credential out of logs, upstream Hindsight calls and Worker config.
  See §6.1.
- **Relay vs plugin responsibilities (single-dispatch boundary):** the host relay
  performs inbound authentication and single-dispatch authorization, forwards only the
  operations granted for that dispatch, and does not forward unauthorized requests. The
  plugin still independently verifies the high-entropy Bearer relay credential, parses
  the trusted scope, filters discovery and calls by `toolOperations` and current four-scope
  permissions, and re-verifies caller/mode/original ownership/dispatch on every call. An
  acceptance grant for a single dispatch (for example `experience.list/getMode/decide/
  promote` for one user + Bot/run/dispatch) does **not** open ordinary upstream
  Hindsight `recall`/`retain` (or any other old tool), `experience.setMode`, or any other
  dispatch/run/Bot/Provider/Bank; the mock host grant rejects them with zero forwarding
  and the plugin also rejects them independently.

## 2. Host v1 trusted context fields (flat)

| Logical field | Draft host v1 name | Type | Required for acceptance | Notes |
| --- | --- | --- | --- | --- |
| Current caller | `caller` | `{ kind: 'worker' \| 'bot' \| 'user'; id: string }` | yes | Worker is rejected; Bot must match `botId` for default-mode decisions; human mode requires `kind === 'user'`. `actorId` and `sessionRole` never decide authorization. |
| Target / dispatch-main Bot | `botId` | `string` | yes | Used to resolve the original Bot bank and compare ownership. |
| Provider identity | **not in host v1 context** | plugin config `providerId` (default `'hindsight'`) | yes for ownership | Fixed from the trusted plugin Provider binding (MCP `x-orca-memory-provider` / Hook trusted plugin instance) at retain time; never read from request/headers. Included in tags, document ID and state namespace; switching Provider cannot drift ownership. |
| Bot name / actor / session | `botName`, `actorId`, `sessionId`, `lineageRootId`, `sessionRole` | `string` | host context fields | Reused from `MemoryScopeContext`; not used to infer the decider. |
| Project | `projectKey` (plus `projectName?`, `repoRoot?`) | `string` | optional | Never backfilled from the current directory/context. If present, candidates must carry the same fixed project ownership. |
| Worktree | `worktreeId` | `string` | optional | Fixed at retain time. Never backfilled. A context without a worktree only matches candidates with no worktree ownership. |
| Worktree role | `isMainWorktree` | `boolean` | optional | Host hint: `false` marks a child worktree (development memory is isolated per batch, see §3.1); `true`/omitted is treated as the main worktree baseline. Never backfilled. |
| Branch | `branch` | `string` | optional | Host hint used only to derive the child-worktree batch tag when no run id is present. Never backfilled. |
| Run | `runId` | `string` | yes | Original run. Missing -> `INVALID_HOST_CONTEXT`; host entry -> `invalid_dispatch`. |
| Dispatch | `dispatchId` | `string` | yes | Original dispatch. Missing -> `INVALID_HOST_CONTEXT`; host entry -> `invalid_dispatch`. |
| Current effective permissions | `permissions` | `{ botPrivate; botProject; projectShared; sessionScratch }` each `'rw' \| 'ro' \| 'none'` | yes | Re-evaluated from current authorization on every call, including retries. |
| Review mode | **not passed by host** | — | no | Mode is plugin-maintained persisted state. If a trusted context includes `reviewMode`, it is only a consistency hint; a mismatch with persisted mode returns `MODE_MISMATCH` and never rewrites mode. |

### 2.1 Permission and scope rules

- **Read / list:** requires `botPrivate !== 'none'` or `botProject !== 'none'`. The target
  Bot and a user caller may list; another Bot is rejected with `CALLER_UNAUTHORIZED`; a
  worker with `CALLER_UNAUTHORIZED`.
- **Decide / promote / discard / switch mode:** requires bank write:
  `botPrivate === 'rw' || botProject === 'rw'`. `projectShared: 'ro'` and
  `sessionScratch` never authorize review or promotion.
- **Private-scope candidate** (`scope:private`, Bot private bank): promotion requires
  `botPrivate === 'rw'`. `botProject === 'rw'` cannot substitute. Missing permission
  produces a per-document `PERMISSION_DENIED` and performs no PATCH.
- **Project-scope candidate** (`scope:project:<projectKey>`): the plugin has no Bot
  project-scope Bank mapping in the current stage. Without a configured trusted mapping
  (`resolveProjectScopeBankId`), promotion is rejected per document with
  `UNSUPPORTED_SCOPE`; it never falls back to the private bank or project KB. When a
  mapping is provided, promotion requires `botProject === 'rw'`, a matching project and
  the mapped original Bank; `botPrivate` cannot substitute.
- **Mode:** default `'bot'`, persisted by plugin per
  `providerId | endpoint | bankId | projectKey`.
  - `'bot'` mode: only `caller.kind === 'bot' && caller.id === botId` may decide/promote.
  - `'human'` mode: only `caller.kind === 'user'` may decide/promote; the Bot's proxy
    attempts (even with forged request/header identities) are rejected with
    `DECIDER_UNAUTHORIZED` and have no effect.
  - **`setMode` (host contract v2, replaces the earlier main-Bot-switch rule):** only an
    authenticated `caller.kind === 'user'` with bank write permission **and** an independent
    trusted plugin configuration permission may switch modes, in either direction
    (`bot ↔ human`). The independent permission is the plugin's `modeSwitch` policy
    (`{ allowedUserIds?: string[]; allowAllUsers?: boolean }` or a predicate); worker
    trusted settings `modeSwitchAllowedUserIds` / `modeSwitchAllowAllUsers` are disabled
    by default. Bot (even the dispatch-main Bot) and Worker are always rejected
    (`MODE_SWITCH_UNAUTHORIZED` / `CALLER_UNAUTHORIZED`) regardless of configuration; an
    authenticated user without the independent config permission is
    `MODE_SWITCH_UNAUTHORIZED`; a user without bank write is `PERMISSION_DENIED`.
    Switching never changes original ownership or permissions and cannot be bypassed via
    request parameters/headers. A real-host human private-bank positive is **unverified**
    (the host real path currently has no human private-bank authorization source, so
    private calls stay 403 there; only the isolated mock grant is exercised here).

## 3. Original ownership and tag builder

Ownership is fixed at retain time from the trusted context, the original Provider
(resolved from the trusted plugin Provider binding, not from the host v1 context or tool
args), the resolved actual Bank and the write scope. It is verified per document on
list/decide/promote and re-verified on retry. The single tag builder is
`buildExperienceTags(ctx)`:

```
scope:private | scope:project:<projectKey>
provider:<providerId>
bot:<targetBotId>
bank:<bankId>
project:<projectKey>      only when projectKey was present at retain time
worktree:<worktreeId>:<runId>  batch tag, only when worktreeId was present at retain time
run:<runId>
dispatch:<dispatchId>
wip
```

Document ID:
`experience::<providerId>::<botId>::<projectKey|->::<worktreeId|->::<runId>::<dispatchId>::<experienceId>`.
Absent project/worktree are encoded as `-` and no corresponding tag is written. Values are
**never backfilled** from the current context/directory. Candidate verification compares
every fixed value against trusted context and the current Provider binding: `providerId`,
`botId`, `bankId` (the listing bank), `runId`, `dispatchId`, and `projectKey`/`worktreeId`
when context has them; when context has no project/worktree, candidates must have no such
ownership (one-sided worktree ownership is rejected). Conflicting/duplicate ownership tags
reject the item. Ordinary notes and items from another Provider, run, dispatch, worktree,
project or Bank are not candidates; selecting them returns `OWNERSHIP_MISMATCH`.
Switching Provider or reassigning the Bot's Bank makes old candidates non-candidates and
never rewrites their ownership.

The plugin persists a full original-ownership snapshot with each decision:
`{ providerId, botId, bankId, scope, projectKey?, worktreeId?, runId, dispatchId }`.
Internal plugin example (redacted, never generated by the host or trusted from tool args):

```json
{
  "providerId": "provider-a",
  "botId": "bot-a",
  "bankId": "bank-a",
  "scope": "private",
  "projectKey": "proj-p-hash16",
  "worktreeId": "wt-w1",
  "runId": "run-r1",
  "dispatchId": "dispatch-d1"
}
```

Retry after promotion removes temporary tags (`wip`, `run:*`, `worktree:*`): the
permanent ownership tags (`scope:*`, `provider:*`, `bot:*`, `bank:*`, `project:*`,
`dispatch:*`) must still match the persisted snapshot, so a retry can confirm an
already-patched document and mark it promoted without a second PATCH or any bank/scope
drift. If no matching document with matching permanent ownership is found, the item fails
with `DOCUMENT_NOT_FOUND` / `OWNERSHIP_MISMATCH`; the plugin never falls back to another
Bank, private bank or shared knowledge base.

### 3.1 Ordinary-memory isolation (shared baseline + per-batch development memories)

Ordinary (non-experience) retains are isolated by `resolveIsolation(ctx)`
(`src/memory-isolation.ts`):

- **Baseline** (main worktree, or a context without a development batch): tags are
  `scope:private` plus `project:<projectKey>` when the context has a project; no `wip`
  tag. `observation_scopes` is `[['project:<projectKey>']]` (or `[['scope:private']]`
  without a project).
- **Development (dev)** — a dispatch (`runId` + `dispatchId`), or a child worktree
  (`isMainWorktree === false` with `worktreeId`): the batch tag is
  `worktree:<worktreeId>:<runId>` (or `run:<runId>` without a worktree); a child worktree
  without a run id uses `worktree:<worktreeId>:<runId || branch || 'dev'>`. Dev tags are
  `scope:private`, the batch tag, optional `run:<runId>` / `dispatch:<dispatchId>`, and
  `wip`; **no `project:<projectKey>` tag is attached** so dev memories never leak into the
  shared project baseline. `observation_scopes` is `[[batchTag]]`.
- **Read filter** (`buildReadFilter(ctx)`):
  - `dev + project`:
    `tag_groups: [{ or: [ { and: [ { tags: ['project:<k>'], match: 'any_strict' }, { not: { tags: ['wip'], match: 'any' } } ] }, { tags: [batchTag], match: 'any_strict' } ] }]`.
    The shared baseline (`project:<k>` without `wip`) and the current worktree's own
    batch (including its `wip` memories) are visible; other worktrees' batches and any
    stray `wip` documents are not.
  - `dev` without project: `tags: [batchTag]`, `tags_match: 'any_strict'` (own batch only).
  - `baseline + project`:
    `tag_groups: [{ and: [ { tags: ['project:<k>'], match: 'any_strict' }, { not: { tags: ['wip'], match: 'any' } } ] }]`.
  - `baseline` without project (Bot Home):
    `tag_groups: [{ and: [ { tags: ['scope:private'], match: 'any_strict' }, { not: { tags: ['wip'], match: 'any' } } ] }]`.
  - If the server rejects `tag_groups` (400/422), the plugin falls back to the plain
    `tags`/`tags_match` payload (`dev + project`: `tags: ['project:<k>', batchTag]`,
    `tags_match: 'any_strict'`; baseline: `[project:<k>]` or `['scope:private']`,
    `any_strict`) and applies the same visibility rule client-side.
- **Post-filter** (`isVisibleToIsolation`): in dev mode only entries carrying `wip`
  **without** the current `batchTag` are dropped; in baseline mode every `wip` entry is
  dropped. The rule is applied to `recall`, `beforeTurn` injection (reflect / pages /
  recall), and relayed MCP read results. A rejected/unselected experience is never
  visible outside its own dev batch even before promotion; after promotion it becomes a
  permanent `project:<k>` baseline document.

### 3.2 Coding bank template sync

`ensureMemoryBank` additively syncs the official coding-agent bank template
(`src/coding-bank-template.ts`, aligned with the official Hindsight coding-agents
plugin) via `POST /v1/default/banks/{bank_id}/import`, falling back to
`PATCH /v1/default/banks/{bank_id}/config` when import is unavailable. The sync is
additive: existing user overrides, missions, directives and non-standard strategies are
never overwritten; only missing template keys are supplied (the plugin synchronizes the
extraction mode of its own non-`custom` strategies to the configured
`retainExtractionMode`). Sync is deduplicated per process by
`endpoint|bankId|extractionMode`; `kb::proj::<projectKey>` knowledge banks are skipped.
Retain strategy names are now `conversation` (afterTurn) and `document` (write), while
the extraction mode drives the bank's `retain_extraction_mode`.

## 4. Operations (`request`)

Request bodies carry only business arguments. Identity, target, permissions and mode in a
request are ignored.

| Request | Who may call | Effect |
| --- | --- | --- |
| `{ "op": "list" }` (alias `"state"`) | target Bot or user with bank read | Returns candidate items for the original dispatch and their per-item decision/promotion state. Same range in both modes. |
| `{ "op": "decide", "documentId": "...", "decision": "accept" \| "reject" }` | Default mode: only `caller.kind === 'bot' && caller.id === botId`. Human mode: only `caller.kind === 'user'`. Requires bank write. | Persists the per-item decision; rejecting marks `promotion: "not_applicable"`; accepting marks `promotion: "pending"`. Does not promote. |
| `{ "op": "promote" }` | Same reviewer authorization as `decide` (current mode) | Promotes **only** accepted candidates; idempotent retry via same operation. |
| `{ "op": "discard", "documentId"?: "..." }` | Same reviewer authorization as `decide` (current mode) | Deletes persisted **rejected** experience documents from Hindsight so their `wip` documents do not linger. With `documentId`, only that rejected item; without it, all rejected items of the dispatch. Per-item partial failure is reported; safe to re-run. |
| `{ "op": "getMode" }` | target Bot or user with bank read | Returns persisted mode. |
| `{ "op": "setMode", "mode": "bot" \| "human" }` | Only an authenticated user with bank write **and** the independent trusted `modeSwitch` configuration permission may switch either direction. Bot (including dispatch-main Bot) and Worker always `MODE_SWITCH_UNAUTHORIZED` / `CALLER_UNAUTHORIZED`. | Persists the plugin-owned mode; `MODE_SWITCH_UNAUTHORIZED` when configuration permission or decider is wrong, `PERMISSION_DENIED` without bank write. |

## 5. Response shapes

### 5.1 Candidate list (`list`)

```json
{
  "ok": true,
  "providerId": "hindsight",
  "bankId": "orca::bot::bot-main",
  "mode": "bot",
  "targetBotId": "bot-main",
  "projectKey": "proj-alpha",
  "worktreeId": "W1",
  "runId": "R1",
  "dispatchId": "D1",
  "items": [
    {
      "documentId": "experience::hindsight::bot-main::proj-alpha::W1::R1::D1::jia",
      "bankId": "orca::bot::bot-main",
      "ownership": {
        "providerId": "hindsight",
        "bankId": "orca::bot::bot-main",
        "botId": "bot-main",
        "scope": "private",
        "projectKey": "proj-alpha",
        "worktreeId": "W1",
        "runId": "R1",
        "dispatchId": "D1"
      },
      "tags": [
        "scope:private",
        "provider:hindsight",
        "bot:bot-main",
        "bank:orca::bot::bot-main",
        "worktree:W1:R1",
        "run:R1",
        "dispatch:D1",
        "wip"
      ],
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

`projectKey`/`worktreeId` are omitted when the trusted context has none. Item fields:

| Field | Type | Optional | Meaning |
| --- | --- | --- | --- |
| `providerId` (top-level and `ownership`) | `string` | no | Original trusted plugin Provider binding fixed at retain time |
| `documentId` | `string` | no | Independent Hindsight document per experience |
| `bankId` | `string` | no | Candidate's original bank (listing bank) |
| `ownership` | object | no | Verified bank/bot/scope/project?/worktree?/run/dispatch |
| `tags` | `string[]` | no | Document tags reported by Hindsight |
| `textLength`, `memoryUnitCount` | `number` | yes | Reported by Hindsight document list |
| `writeStatus` | `'pending' \| 'complete'` | no | `pending` when `text_length`/`memory_unit_count` is missing or `<= 0`; cannot be promoted until the write is observably complete |
| `decision` | `'unselected' \| 'accepted' \| 'rejected'` | no | `unselected` is not acceptance and is never promoted |
| `promotion` | `'not_selected' \| 'not_applicable' \| 'pending' \| 'promoted' \| 'failed'` | no | Per-document promotion state |
| `promotionError` | `string` | yes | Per-document failure code/message (e.g. `WRITE_INCOMPLETE`, `UNSUPPORTED_SCOPE`, `PERMISSION_DENIED`, `DOCUMENT_NOT_FOUND`, HTTP/transport error) |
| `decider`, `decidedAt`, `promotedAt` | object/string | yes | Present once the corresponding step happened |

### 5.2 Decision (`decide`)

```json
{
  "ok": true,
  "mode": "human",
  "item": {
    "documentId": "experience::hindsight::bot-main::proj-alpha::W1::R1::D1::yi",
    "bankId": "orca::bot::bot-main",
    "ownership": {
      "providerId": "hindsight",
      "bankId": "orca::bot::bot-main",
      "botId": "bot-main",
      "scope": "private",
      "projectKey": "proj-alpha",
      "worktreeId": "W1",
      "runId": "R1",
      "dispatchId": "D1"
    },
    "tags": [
      "scope:private",
      "provider:hindsight",
      "bot:bot-main",
      "bank:orca::bot::bot-main",
      "worktree:W1:R1",
      "run:R1",
      "dispatch:D1",
      "wip"
    ],
    "writeStatus": "complete",
    "decision": "rejected",
    "promotion": "not_applicable",
    "decider": { "kind": "user", "id": "user-accept" },
    "decidedAt": "2026-01-01T00:00:00.000Z"
  }
}
```

Repeating the same decision is idempotent. Changing an already-promoted decision returns
`ALREADY_PROMOTED`.

### 5.3 Promotion (`promote`, also used for retry)

```json
{
  "ok": true,
  "bankId": "orca::bot::bot-main",
  "dispatchId": "D1",
  "runId": "R1",
  "hasFailures": true,
  "allAcceptedPromoted": false,
  "items": [
    { "documentId": "experience::hindsight::bot-main::proj-alpha::W1::R1::D1::jia", "decision": "accepted", "promotion": "promoted", "writeStatus": "complete" },
    { "documentId": "experience::hindsight::bot-main::proj-alpha::W1::R1::D1::bing", "decision": "accepted", "promotion": "promoted", "warning": "DOCUMENT_NOT_FOUND", "writeStatus": "complete" },
    { "documentId": "experience::hindsight::bot-main::proj-alpha::W1::R1::D1::yi", "decision": "accepted", "promotion": "failed", "promotionError": "PATCH /v1/default/banks/.../documents/... returned 500", "writeStatus": "complete" }
  ]
}
```

- Only accepted items appear (all accepted decisions for the dispatch, including already
  promoted ones reported as `promoted`). Success is per document; a batch is **not**
  atomic, so `hasFailures` / per-item `promotion` distinguish partial failure.
- Retrying `promote` skips already-promoted items (no repeated tag PATCH, no duplicate
  documents, accepted set unchanged) and retries failed/pending items after recomputing
  ownership and current permissions. If a previous attempt removed the temporary tags but
  failed to persist promotion state, retry validates the persisted original ownership
  against the permanent tags and recovers the item as promoted without another PATCH.
- A successful promotion performs a single `PATCH .../documents/{documentId}`:
  `remove_tags` removes `wip`, `run:<runId>`, the batch tag `worktree:<worktreeId>:<runId>`
  and the legacy `worktree:<worktreeId>`; `add_tags` adds `project:<projectKey>` (when
  known); `observation_scopes` switches the document to `[[project:<projectKey>]]` (or
  `[['scope:private']]` without a project). It never creates memories, modifies project
  knowledge banks, document links or shared documents, or changes Bank ACLs. A pending
  retain write (`writeStatus: "pending"`) is never promoted: promote retries
  `WRITE_INCOMPLETE` and transient `PATCH 404` (`NOT_READY`) with bounded polling before
  reporting a per-item failure. An already-`promoted` item whose document is no longer
  listed stays `promoted` with `warning: "DOCUMENT_NOT_FOUND"` (never flipped to failed). A
  previously failed accepted item can be retried from a later run using the persisted
  ownership snapshot.
- The plugin recall/injection paths and relayed read tools apply the isolation read
  filter of §3.1 and the post-filter: in baseline mode every `wip` memory is hidden; in
  dev mode the current worktree's own batch (`batchTag`) stays visible while other
  worktrees' development memories and any stray `wip` documents are hidden. Rejected,
  unselected and not-yet-promoted accepted experience items are therefore never visible
  outside the dev batch that produced them; promoted items become permanent
  `project:<k>` baseline documents and remain discoverable by topic from a history-less
  session within the same authorization scope.

### 5.4 Mode (`getMode` / `setMode`)

```json
{ "ok": true, "mode": "bot" }
```

## 6. Errors and host-entry mapping

Plugin domain rejections return
`{ "ok": false, "error": { "code", "message", "documentId?" } }`.
Unexpected Hindsight/transport failures during listing/promotion surface as **per-item**
failures in `promote` (or propagate as transport errors where no item result exists).

| Plugin code | Suggested host status | Meaning | Host entry rejection reason |
| --- | --- | --- | --- |
| `INVALID_HOST_CONTEXT` | 400 / 500 | Missing/malformed trusted context (even if request carries fields); e.g. missing caller, `botId`, `runId` or `dispatchId` | `invalid_dispatch` / `invalid_caller` |
| `INVALID_REQUEST` | 400 | Bad request shape, documentId, decision or mode | — |
| `PERMISSION_DENIED` | 403 | Current effective permissions lack the required permission; also per-item promotion failure | `project_not_authorized` / `caller_not_allowed` |
| `CALLER_UNAUTHORIZED` | 403 | Worker caller, or a Bot other than the target Bot | `worker_caller` / `caller_not_allowed` / `impersonation` |
| `DECIDER_UNAUTHORIZED` | 403 | Wrong decider for current mode (e.g. Bot in human mode, user in default Bot mode, other Bot) | `caller_not_allowed` |
| `MODE_SWITCH_UNAUTHORIZED` | 403 | Mode switch denied: Bot/Worker attempted a switch, or the authenticated user lacks the independent trusted `modeSwitch` configuration permission | `caller_not_allowed` |
| `MODE_MISMATCH` | 409 | Optional trusted `reviewMode` hint disagrees with plugin-persisted mode | — |
| `NOT_READY` | 409 / 503 | The document is not yet visible in Hindsight (`decide` on a not-yet-complete retain, or `promote` whose tag `PATCH` still returns 404 after bounded retries); wait for the asynchronous retain to land and retry | — |
| `OWNERSHIP_MISMATCH` | 404 / 409 | Document is not a pending experience of this target provider + bank + bot + scope + project + worktree + run + dispatch (old run, other Provider/dispatch/worktree/project/bank, ordinary note, already promoted, one-sided worktree) | — |
| `ALREADY_PROMOTED` | 409 | Attempt to change decision after promotion | — |
| `UNSUPPORTED_SCOPE` | 403 / 422 | Per-item promotion failure: project-scope candidate without a configured project-scope Bank mapping (or mapping mismatch) | — |
| `UNSUPPORTED_OPERATION` | 400 | Unknown `op` | — |

Host entry v1 result shapes:

```json
{ "ok": true, "ctx": { "...": "flat v1 trusted context" }, "tools": ["experience.list", "experience.decide", "experience.promote", "experience.discard", "experience.getMode", "experience.setMode"], "dispatchId": "dispatch-d1", "runId": "run-r1", "worktreeId": "wt-w1" }
```

```json
{ "ok": false, "code": "FORBIDDEN", "reason": "worker_caller", "status": 403, "message": "Active dispatch workers are not allowed to review acceptance" }
```

Host rejection reasons: `invalid_credential` (401), `revoked` (404), `impersonation` (403),
`invalid_dispatch` (404, missing/unreleased dispatch, missing run/dispatch fields),
`invalid_caller` (403, missing trusted caller), `worker_caller` (403),
`caller_not_allowed` (403, other Bot, revoked main Bot, wrong mode decider),
`project_not_authorized` (403), `provider_unavailable`, `tools_unavailable`.
The host must not forward identity in the plugin tool request; business args only.

Sample plugin rejection:

```json
{
  "ok": false,
  "error": {
    "code": "OWNERSHIP_MISMATCH",
    "message": "Document is not a pending experience of dispatch 'D1' in this run/worktree/bank",
    "documentId": "experience::hindsight::bot-main::proj-alpha::W1::R0::D0::old-run"
  }
}
```

### 6.1 HTTP MCP relay entry (implemented, mock-tested; final host fields still adaptable)

The plugin worker/provider starts a single loopback HTTP MCP entry
(`ExperienceMcpHttpServer`, exported from the package and wired through
`HindsightMemoryProvider` / `createProviderFromHost`) and returns it from
`getSessionMcpConfig` when `relayMcp` is enabled. Defaults are configurable; host field
names, remaining header details, MCP version details and tool-operation lists are kept
adaptable and are not frozen.

- **Single upstream entry and lifecycle:** `getSessionMcpConfig` is the host's original
  Provider HTTP upstream config; the host returns the relay URL/short-lived client auth
  through its own `dispatchTools({dispatchId})`. The plugin listens on `127.0.0.1` port
  `0` (default path `/mcp/experience`) on activate or first config; the actual URL is
  returned and reused for the instance lifetime (repeated `getSessionMcpConfig` for the
  same binding returns the same URL and credential). `deactivate` closes the server and
  revokes its credentials (old URL and old credential stop working; restart invalidates
  old auth). Non-loopback binding is refused unless `allowNonLoopback` is explicitly set.
  Provider option `relayMcp?: boolean | ExperienceMcpRelayOptions`; worker trusted
  settings: `relayMcpEnabled` (default `true`), `relayMcpHost`, `relayMcpPort`,
  `relayMcpPath`, `relayAuthHeader` (default `authorization`), `relayAuthScheme`
  (default `bearer`), `relayBindSessionId`, `relayBindDispatchId`, `relayScopeHeader`,
  `relayMirrorPolicy`, `modeSwitchAllowedUserIds`, `modeSwitchAllowAllUsers`,
  `relayAllowSyncRetain` (default `false`), `relayAllowManagementTools` (default
  `false`).
  Trusted `providerId` comes from `HindsightMemoryProviderOptions.providerId` or the
  worker trusted setting `providerId` (default `'hindsight'`); never from host
  request/header/context.
- **`getSessionMcpConfig` in relay mode:** returns
  `{ name: 'memory-hindsight', transport: 'http', url, headers: { authorization: 'Bearer <relay-only>' }, toolOperations: [...] }`.
  The headers include **only** the host-relay credential; `adminToken` and
  `x-orca-bot-key` are never returned to the host/Worker. `toolOperations` is the
  complete callable whitelist (shape below; **8 default entries**: six `experience.*`
  plus `recall` (read) and `retain` (write), all scope `botPrivate`). The upstream
  Hindsight server may discover 37 single-bank tools, but discovery is not
  authorization: those 37 tools are not all callable by default; `sync_retain` and
  management/destructive tools require explicit trusted configuration (see below).
  With
  `relayMcp` disabled (provider option or `relayMcpEnabled=false`), the legacy Hindsight
  MCP config (`<endpoint>/mcp/<bank>/` with original auth headers) is preserved.
- **MCP protocol:** POST JSON-RPC 2.0 over HTTP (Streamable HTTP JSON response, stateless)
  supporting `initialize` (protocol versions `2025-06-18` default, `2025-03-26`,
  `2024-11-05`), `notifications/initialized` (`202` with an empty response body), `ping`, `tools/list`, and
  `tools/call`; unsupported methods return JSON-RPC `-32601`, malformed JSON `-32700`,
  invalid request `-32600`, invalid params `-32602`, internal error `-32603`; GET/DELETE
  return `405`. No pre-login handshake is required for independent tool tests.
  `initialize` returns HTTP `200`; `notifications/initialized` returns HTTP `202` with an
  empty body; `tools/list` is passthrough/merged after filtering; `tools/call` first
  checks the `toolOperations` whitelist and scope/caller/permission checks before
  invoking acceptance or proxying upstream.
  Success returns `{ content: [{ type: 'text', text: JSON.stringify(pluginResponse) }], structuredContent: pluginResponse, isError: false }`
  with consistent text/structuredContent; plugin business rejection returns
  `result.isError: true` with the original plugin error object
  `{ ok: false, error: { code, message, documentId? } }`; protocol errors use JSON-RPC
  error frames. Plugin business codes are not rewritten to host reasons.
- **Config stability per binding:** `getSessionMcpConfig` is safe to call on every host
  validate/recheck. For the same effective binding (same trusted session/Bot/run/
  dispatch) repeated calls return exactly the same `url`, `headers` (including the same
  relay credential) and the same complete `toolOperations` array in the same order, before
  and after tool calls; the server does not re-bind a new port or rotate on each call.
  Rotation/revocation happens only on explicit `rotateSessionMcpCredential`/
  `revokeSessionMcpCredential`, binding change, or lifecycle destroy/deactivate
  (`closeExperienceMcpServer`), which invalidates the old URL/credential. `transport` is
  always `'http'` (never `'streamable-http'`). Only one memory server config is returned
  per effective binding; old tools and the six `experience.*` tools share that entry.
- **Response redaction:** normal content is not redacted, but every response body
  (acceptance results, proxied Hindsight results, upstream error objects and plugin error
  frames) is scrubbed by the plugin so it never contains the relay token, admin token,
  Bot Key, or internal upstream header values (for example `authorization` bearer token,
  `x-orca-bot-key`). Incoming relay credentials and untrusted headers are never copied to
  the upstream request; upstream receives only the plugin-internal headers from its
  trusted resolver.
- **Relay authentication first:** default header `authorization: Bearer <token>`
  (configurable header/scheme/`staticToken`). The plugin generates an independent
  high-entropy temporary credential per instance/binding (issued by
  `getSessionMcpConfig` / `issueSessionCredential`), never uses a Hindsight key, client
  grant or self-reportable `x-orca-memory-*` as proof, rotated via
  `provider.rotateSessionMcpCredential(sessionId)` and revoked via
  `provider.revokeSessionMcpCredential(sessionId)` / `closeExperienceMcpServer()`.
  Credentials are checked constant-time before parsing scope or routing; bindings to
  session/Bot/run/dispatch reject mismatches with `INVALID_HOST_CONTEXT`. Missing, wrong,
  forged, rotated or revoked credentials return HTTP `401`/`403` before any
  `handleHostCall` or Hindsight request; the credential is never logged, never forwarded
  upstream and never exposed to the Worker.
- **Trusted scope headers (parsed only after relay auth):** main header
  `x-orca-memory-scope` is flat host-v1 JSON parsed directly with `JSON.parse`
  (`\uXXXX` JSON Unicode escapes work; `decodeMainHeader: true` is optional fallback).
  Mirror headers are seven separate headers, each decoded with `decodeURIComponent` once
  and compared only against the authoritative main header:
  `x-orca-memory-worktree-id`, `x-orca-memory-run-id`, `x-orca-memory-dispatch-id`,
  `x-orca-memory-caller-kind`, `x-orca-memory-caller-id`,
  `x-orca-memory-is-main-worktree`, `x-orca-memory-branch`. Conflict or decode error returns
  `INVALID_HOST_CONTEXT` (zero `handleHostCall`/Hindsight calls); missing mirror headers
  are never fabricated; a no-worktree context omits worktree on both sides. `mirrorPolicy`
  is `if-present` (default), `require`, or `ignore`. Missing caller or missing required
  run/dispatch fields are rejected for acceptance tools at entry; missing dispatch is
  never backfilled from the current context. Ordinary old proxy tools may still accept
  legacy caller-less context when permitted (§ below).
- **`toolOperations` whitelist:** config field at the same level as `url`/`headers`:
  `toolOperations?: Array<{ name: string; access: 'read' | 'write'; scope?: 'botPrivate' | 'botProject' | 'projectShared' | 'sessionScratch' }>`.
  `MemorySessionMcpConfigSchema` preserves it (omitted in a host config means only
  recall/write per host contract; explicit `[]` allows no tools; changing the list
  invalidates existing auth). It is enforced at runtime on **both** `tools/list` and
  `tools/call`: an unlisted tool is neither listed nor callable (`UNSUPPORTED_OPERATION`,
  zero `handleHostCall`/Hindsight side effects); a subset whitelist exposes/calls only
  those entries; explicit `[]` exposes/calls no tools. The plugin's
  `getSessionMcpConfig` always emits the complete list; default entries:

  | Tool operation | Access | Scope |
  | --- | --- | --- |
  | `experience.list` | read | botPrivate |
  | `experience.getMode` | read | botPrivate |
  | `experience.decide` | write | botPrivate |
  | `experience.promote` | write | botPrivate |
  | `experience.setMode` | write | botPrivate |
  | `recall` | read | botPrivate |
  | `retain` | write | botPrivate |

  **Real Hindsight catalog vs default callable table (source-confirmed):** names are
  unprefixed. The official Hindsight docs (`developer/mcp-server.md` for v1.3.2)
  document 34 tools for the single-bank memory endpoint (`/mcp/{bank_id}/`); the v1.3.2
  source `hindsight-api-slim/hindsight_api/api/mcp.py` `_SINGLE_BANK_TOOLS` registers
  37, additionally including `update_memory` and `invalidate_memory` (the docs page
  omits those two headings). The registered single-bank **discovered catalog** is 37
  tools: 17 read-only (`recall`, `reflect`, `list_mental_models`,
  `search_mental_models`, `get_mental_model`, `list_directives`, `list_memories`,
  `get_memory`, `list_documents`, `get_document`, `list_operations`, `get_operation`,
  `list_tags`, `get_bank`, `get_page_tree`, `search_pages`, `get_page`) and 20 write
  (`retain`, `sync_retain`, `create_mental_model`, `update_mental_model`,
  `delete_mental_model`, `refresh_mental_model`, `clear_mental_model`,
  `create_directive`, `delete_directive`, `update_memory`, `invalidate_memory`,
  `delete_document`, `cancel_operation`, `update_bank`, `delete_bank`,
  `clear_memories`, `create_page_folder`, `create_page`, `update_page_node`,
  `delete_page_node`). Multi-bank-only tools (`list_banks`, `create_bank`,
  `get_bank_stats`) and knowledge-bank tools (`/mcp/kb/{bank_id}/` or `/mcp/`) are not
  in the single-bank `/mcp/{bank_id}/` set and are never in the default whitelist.

  **Discovery is not authorization.** The default callable table is the 8 entries above
  (`experience.*` + `recall` + `retain`), not the 37 discovered tools. A per-bank
  `mcp_enabled_tools` setting on Hindsight may expose fewer tools at runtime; the
  plugin's `tools/list` is the intersection of the effective `toolOperations`, the
  upstream discovered list, and trusted caller/permission/category filtering. Other
  catalog tools stay absent from `tools/list` and direct `tools/call` returns
  `UNSUPPORTED_OPERATION` with zero forwarding unless explicitly configured:

  - **`sync_retain` opt-in:** opened only when trusted relay config sets
    `allowSyncRetain: true` (worker setting `relayAllowSyncRetain=true`) **and** the
    upstream catalog exposes `sync_retain`. When enabled, the effective table appends
    `{name: 'sync_retain', access: 'write', scope: 'botPrivate'}` after `retain`
    (8 entries when only this opt-in is enabled); it follows the same caller, bank-write
    and trusted ownership-injection rules as `retain`. Without the trusted opt-in it is
    hidden and rejected (`UNSUPPORTED_OPERATION`, zero forwarding).
  - **Management/destructive category:** `update_bank`, `delete_bank`,
    `clear_memories`, `clear_mental_model`, `delete_mental_model`, `delete_directive`,
    `delete_document`, `invalidate_memory`, `delete_page_node`, `cancel_operation` are
    category-gated and never open merely because `botPrivate=rw`. They require explicit
    trusted config `allowManagementTools: true` (worker setting
    `relayAllowManagementTools=true`) **and** an explicit `toolOperations` entry; without
    both they are dropped from config/list and direct calls return
    `UNSUPPORTED_OPERATION` with zero forwarding.
  - **Non-management catalog tools** (for example `reflect`, `list_documents`,
    `update_memory`) likewise require explicit trusted `toolOperations` entries plus
    upstream support; they never appear in the default callable list. All upstream tool
    calls check the specific tool category and whether the tool is in the effective
    whitelist, not only the four-scope permission value.
  - **Cross-Bank guard:** any upstream tool call whose arguments include `bank_id` or
    `bankId` different from the resolved target Bot bank is rejected `PERMISSION_DENIED`
    with zero forwarding. The relay never offers a generic proxy to switch Banks.

  Acceptance routing checks the six `experience.*` names first so an upstream tool can
  never be confused with a plugin acceptance tool. The upstream resolver's discovered
  tool list is merged and filtered by the effective callable whitelist.
  Sources checked:
  `https://raw.githubusercontent.com/hindsightai/hindsight/v1.3.2/hindsight-docs/versioned_docs/version-1.3/developer/mcp-server.md`,
  `https://raw.githubusercontent.com/hindsightai/hindsight/v1.3.2/hindsight-api-slim/hindsight_api/api/mcp.py`,
  and `https://raw.githubusercontent.com/hindsightai/hindsight/v1.3.2/hindsight-api-slim/hindsight_api/mcp_tools.py`.

#### 6.1.1 Tool and permission mapping table (host comparison)

`access`/`scope` are the `toolOperations` values the plugin emits by default. The
"basis" column records why a tool is classified read or write and which plugin checks
guard it in addition to the relay credential and scope-header binding checks. Old tool
names are discovered from the upstream Hindsight MCP server and must also be present in
`toolOperations`; unknown old tools are not exposed or callable by default.

| Tool | `{name, access, scope}` | Arguments | Read/write basis | Caller / permission / mode guard |
| --- | --- | --- | --- | --- |
| `experience.list` | `{name:'experience.list', access:'read', scope:'botPrivate'}` | `{}` strict | Read-only: enumerates candidates from Hindsight document listing; no state or tag mutation. | Worker rejected `CALLER_UNAUTHORIZED`; caller must be user or dispatch-main Bot; bank read permission (`botPrivate !== 'none'` or `botProject !== 'none'`); optional reviewMode hint consistency; each item must match fixed ownership (Provider/Bot/Bank/scope/project?/worktree?/run/dispatch). |
| `experience.getMode` | `{name:'experience.getMode', access:'read', scope:'botPrivate'}` | `{}` strict | Read-only: reads persisted plugin mode. | Same read guard as `experience.list`; no Hindsight document mutation. |
| `experience.decide` | `{name:'experience.decide', access:'write', scope:'botPrivate'}` | `{documentId:string, decision:'accept'\|'reject'}` strict | Write: persists per-document decision in plugin storage (no Hindsight PATCH until promotion). | Worker rejected; bank write permission (`botPrivate` or `botProject` `rw`); reviewer must be dispatch-main Bot in `bot` mode or authenticated user in `human` mode; candidate must pass fresh ownership check (`OWNERSHIP_MISMATCH` otherwise); promoted decisions cannot be changed (`ALREADY_PROMOTED`). |
| `experience.promote` | `{name:'experience.promote', access:'write', scope:'botPrivate'}` | `{}` strict | Write: for each accepted complete document calls Hindsight PATCH to remove temporary tags; persists per-document promotion result. | Worker rejected; reviewer authorization as above; private-scope candidates require `botPrivate === 'rw'` (not substitutable by `botProject`); project-scope candidates require a trusted mapping plus `botProject === 'rw'`; original ownership and current permissions rechecked per item/retry; pending write blocked (`WRITE_INCOMPLETE`); never writes retain/KB/links/ACL. |
| `experience.discard` | `{name:'experience.discard', access:'write', scope:'botPrivate'}` | `{documentId?:string}` strict | Write: deletes persisted rejected experience documents from Hindsight (cleans up lingering `wip` documents); per-item partial failure reported, safe to re-run. | Worker rejected; reviewer authorization as above; rejected items only (`INVALID_REQUEST` otherwise); persisted ownership rechecked per item. |
| `experience.setMode` | `{name:'experience.setMode', access:'write', scope:'botPrivate'}` | `{mode:'bot'\|'human'}` strict | Write: persists plugin-owned review mode. | Worker rejected; **only** an authenticated user (`caller.kind === 'user'`) with bank write permission **and** independent trusted `modeSwitch` configuration permission (`allowedUserIds`/`allowAllUsers`, disabled by default); Bot (including dispatch-main Bot) and Worker always rejected; not satisfied by `user + botPrivate=rw` alone. |
| `recall` | `{name:'recall', access:'read', scope:'botPrivate'}` | Upstream Hindsight `recall` schema (`query` required, optional `max_tokens`, `budget`, `types`, `tags`, `tags_match`, ...) | Read: upstream Hindsight recall; no plugin-side state mutation. | Must be in `toolOperations`; scope header + credential binding valid; other Bot rejected `CALLER_UNAUTHORIZED`; authenticated user denied generic upstream tools by default (`CALLER_UNAUTHORIZED` unless `allowUserUpstreamProxyTools:true`); Worker/dispatch-main Bot allowed with bank read permission (`botPrivate !== 'none'` or `botProject !== 'none'`); legacy caller-less/no-dispatch compatibility scope may use it for ordinary recall. Forwarded with plugin-internal upstream headers only; relay token never forwarded. |
| `retain` | `{name:'retain', access:'write', scope:'botPrivate'}` | Upstream Hindsight `retain` schema (`content` required, optional `context`, `timestamp`, `tags`, `metadata`, `document_id`, `strategy`, `update_mode`) — passed through with trusted ownership injection when dispatch scope is present (§6.1 retain wiring) | Write: upstream Hindsight retain; creates/updates an experience document in the current Bot bank. | Must be in `toolOperations`; same caller rules as `recall`; requires bank write permission (`botPrivate === 'rw'` or `botProject === 'rw'`); user callers denied by default; legacy caller-less/no-dispatch scope is passed through unmodified (no ownership injection); trusted dispatch scope injects original ownership tags/document ID/metadata, preserves content/context/timestamp/strategy/update_mode and non-ownership tags/metadata, strips caller-supplied ownership-namespace tags/metadata, and forwards upstream with plugin-internal headers only. Dispatch/run present requires trusted caller + adapter-valid context (`INVALID_HOST_CONTEXT` on partial/missing); other dispatch/run or credential binding mismatch rejected with zero forwarding. |
| `sync_retain` | `{name:'sync_retain', access:'write', scope:'botPrivate'}` — **not in default config**; appended after `retain` only when trusted `allowSyncRetain: true` (worker `relayAllowSyncRetain`) and upstream exposes it | Upstream Hindsight `sync_retain` schema (`content` required, optional `context`, `timestamp`, `tags`, `metadata`, `document_id`, `strategy`) — same trusted ownership injection as `retain` | Write: synchronous Hindsight retain variant. | Default absent from config/list and direct call `UNSUPPORTED_OPERATION` with zero forwarding; with trusted opt-in, same caller/whitelist/bank-write guards and trusted ownership injection as `retain`; no `update_mode` parameter is added. |
| other 34 discovered Hindsight single-bank tools | `{name, access:'read'\|'write', scope:'botPrivate'}` from the 37-tool discovered catalog — **not default callable** | Upstream Hindsight tool schema; forwarded unchanged (except trusted ownership injection for `retain`/`sync_retain`) | Read/write per the `_READ_ONLY_TOOLS` split: 17 read tools, 20 write tools including destructive/management tools. | Discovery is not authorization: absent from config/list and direct call `UNSUPPORTED_OPERATION` with zero forwarding by default. Only explicit trusted `toolOperations` entries open them; management/destructive tools additionally require trusted `allowManagementTools: true` (worker `relayAllowManagementTools`) and category check; `botPrivate=rw` alone never opens them. Same caller/credential/permission guards according to `access`; cross-Bank `bank_id`/`bankId` rejected `PERMISSION_DENIED`; no ownership injection for non-retain tools; no generic proxy for unlisted/unknown tools; no Bank switching; legacy caller-less/no-dispatch compatibility continues for ordinary explicitly-enabled old-tool pass-through. |

Explicit whitelists: default 8 operations above (`experience.*` in order `list`,
`getMode`, `decide`, `promote`, `discard`, `setMode`, then `recall` (read) and `retain` (write));
when trusted `allowSyncRetain: true` is configured and upstream exposes it, the default
becomes 9 entries by appending `sync_retain` (write) after `retain`. An explicitly
configured subset is filtered to known catalog/acceptance names, forced to
`scope: 'botPrivate'`, gated for `sync_retain`/management tools, de-duplicated, and
enforced on both listing and calls; `[]` allows no tools. Missing `toolOperations` in a
host consumer means only recall/write semantics per host contract; the plugin's own
config always includes the complete effective callable list. Any additional upstream
tool discovered at runtime must be in the effective `toolOperations` and exposed by the
upstream server before it can be listed or called; management tools additionally need
cross-Bank/category guards. Hindsight MCP `retain` is
asynchronous in the real service (it returns accepted/operation_id; `sync_retain`
returns completed/memory_ids); the plugin preserves those semantics and relies on the
existing pending-write status check (document listing `text_length`/`memory_unit_count`)
so an unfinished retain can never be promoted.
  - **Tools (`tools/list`) filtered by effective scope and `tools/call` recheck:** six
  provisional acceptance tools mapped to `handleHostCall`:

  | MCP tool | Arguments (strict whitelist) | Plugin request |
  | --- | --- | --- |
  | `experience.list` | `{}` | `{ "op": "list" }` |
  | `experience.decide` | `{ "documentId": string, "decision": "accept" \| "reject" }` | `{ "op": "decide", documentId, decision }` |
  | `experience.promote` | `{}` | `{ "op": "promote" }` |
  | `experience.discard` | `{ "documentId"?: string }` | `{ "op": "discard", documentId? }` |
  | `experience.getMode` | `{}` | `{ "op": "getMode" }` |
  | `experience.setMode` | `{ "mode": "bot" \| "human" }` | `{ "op": "setMode", mode }` |

  `tools/list` does not fail the whole request for an unauthorized caller; it filters:
  dispatch-main Bot sees its permitted acceptance tools (read/write/`setMode` only with
  config permission) plus permitted upstream tools; read-only callers see read tools
  only (including `recall`); a Worker sees only callable default proxy tools
  (`recall`/`retain`, plus `sync_retain` only when explicitly opted in); another Bot sees
  `[]`; legacy/missing-caller contexts see only callable default proxy tools; a user
  without independent `modeSwitch` config does not see `experience.setMode`. Management
  tools and non-default catalog tools are absent by default. Invalid main/mirror scope
  returns JSON-RPC `-32602`.
  Every `tools/call` rechecks caller, current four-scope permissions, mode and original
  ownership via the same acceptance checks before `handleHostCall`; unknown tools or
  extra/unknown arguments (including identity/dispatch/permission/mode injection) return
  `INVALID_REQUEST` / `UNSUPPORTED_OPERATION` before `handleHostCall`.
- **Mode / authorization at entry:** `setMode` follows §4 (authenticated user + bank
  write + independent trusted `modeSwitch` configuration permission; Bot and Worker
  always rejected); User/Worker/Bot callers cannot bypass via request fields. Worker
  acceptance attempts are `CALLER_UNAUTHORIZED`, other Bot
  `CALLER_UNAUTHORIZED`/`DECIDER_UNAUTHORIZED`, missing bank permission
  `PERMISSION_DENIED`; human-mode Bot attempts are rejected inside the plugin with
  `DECIDER_UNAUTHORIZED` and zero Hindsight requests/state change. Binding mismatches
  are `INVALID_HOST_CONTEXT`.
- **Single entry merged routing / original Hindsight tool pass-through:** relay mode
  keeps old tools alongside the six acceptance tools in the same entry. With an upstream
  resolver (default: original endpoint/adminToken/botKey, resolving the bank from the
  trusted scope `botId`), `tools/list` merges upstream tools (filtered by
  `toolOperations`); `tools/call` for non-acceptance tools forwards to
  `${endpoint}/mcp/<bank>/` with plugin-internal headers only. Incoming relay credentials
  and untrusted headers are never copied upstream. Proxy calls enforce the
  `toolOperations` entry and current permissions: other Bot `CALLER_UNAUTHORIZED`; no bank
  read/write per op access `PERMISSION_DENIED`; authenticated **user** callers are denied
  generic upstream proxy tools by default (`CALLER_UNAUTHORIZED`, zero forwarding), so a
  single-dispatch user acceptance grant cannot open ordinary recall/write; this can be
  explicitly changed only via `allowUserUpstreamProxyTools: true`. Worker callers and the
  dispatch-main Bot may use legal proxy read/write tools with current permissions while
  all acceptance tools remain gated/rejected for Worker. Legacy caller-less,
  permission-less scopes remain usable for ordinary proxy compatibility. No generic proxy
  for unknown tools, no Bank switching (cross-Bank `bank_id`/`bankId` args are rejected
  `PERMISSION_DENIED` with zero forwarding), and no relay-credential/internal-header
  leak. Default callable proxy tools are `recall` and `retain`; `sync_retain` and
  management tools stay closed unless explicitly enabled by trusted configuration.
- **Retain ownership wiring:** `provider.write` and `provider.afterTurn` (via turn
  outbox) pass trusted `providerId` and bankId into the same ownership helper when the
  trusted `MemoryScopeContext` carries `runId` + `dispatchId`: tags come from
  `buildExperienceTags`, document IDs from `experienceDocumentId`, metadata includes
  `providerId/bankId/scope/runId/dispatchId/worktreeId?`. Non-dispatch contexts keep the
  exact legacy tags/document IDs (`note::`, `turn::<session>::<turn>`,
  `['scope:private','project:...']`). A native migration `provider.write` receives a
  context with no caller/dispatch fields and therefore stays on the legacy path; it must
  not be treated as Worker dispatch ownership. `provider.afterTurn` with a trusted
  dispatch context and `auth.botConfig.memoryBankId` writes fixed ownership to the
  resolved custom Bank (`bank:<customBank>`) while preserving auth botConfig handling.
  Human/manual sessions never auto-write; recall/beforeTurn only reads. Active MCP write
  calls carry `x-orca-memory-scope` consistent with the same-session `afterTurn` context.
  The host does not send vendor retain commands, Bank names or tags; the plugin injects
  ownership itself when the trusted scope is dispatch-scoped. **Active MCP write
  injection (implemented and mock-verified):** when a relayed `tools/call` invokes the
  real Hindsight tool `retain` (or `sync_retain` when the trusted `allowSyncRetain`
  opt-in and upstream support are present) with a trusted dispatch scope (both
  `runId` + `dispatchId` present, trusted caller adapted via the host-v1 adapter, active
  credential binding valid, bank write permission), the plugin forwards to upstream with
  trusted arguments:
  - preserves original `content`, `context`, `timestamp`, `strategy`, `update_mode`
    (for `retain`), and any other non-ownership arguments;
  - removes caller-supplied tags in the ownership namespace (`wip`, `scope:*`,
    `provider:*`, `bot:*`, `bank:*`, `project:*`, `worktree:*`, `run:*`, `dispatch:*`)
    and appends trusted `buildExperienceTags({providerId, targetBotId, bankId,
    projectKey?, worktreeId?, runId, dispatchId, scope:'private'})` including `wip`;
  - merges `metadata`: keeps caller custom keys, but overwrites reserved ownership keys
    (`source`, `botId`, `providerId`, `bankId`, `scope`, `projectKey`, `worktreeId`,
    `runId`, `dispatchId`) with trusted values (`source:'orca'`, resolved bank, etc.);
  - sets `document_id = experienceDocumentId(ownership, originalDocumentId ?? randomUUID())`
    (same format as `afterTurn`, prefixed with the original `document_id` suffix when
    supplied) so the document is an original-dispatch pending candidate; a caller-supplied
    `document_id` reused within the same dispatch is suffixed with a unique `::<uuid>` so
    two distinct experiences can never be packed into one document;
  - sets `observation_scopes` to the isolation scope of the trusted context (§3.1);
  - does not alter `retain`/`sync_retain` tool name or upstream semantics; upstream
    receives only plugin-internal headers (relay credential and untrusted headers are
    never forwarded).
  Legacy caller-less/no-dispatch scopes (or dispatch-less old tools) pass through
  unmodified and unowned (not a candidate); a scope with run/dispatch but missing trusted
  caller or one-sided dispatch fields is rejected `INVALID_HOST_CONTEXT` with zero
  forwarding; `retain` (and `sync_retain` only when opted in) are the only MCP tools
  classified as
  experience-producing writes (other write tools such as `update_memory`,
  `invalidate_memory`, `create_*`, `delete_*`, `reflect` are pass-through and never
  become candidates).
  An active Worker `retain` under a trusted D1 scope needs no `afterTurn` call: the
  written document is immediately an original-dispatch pending candidate, and after the
  Worker releases, the original dispatch-main Bot can `experience.list`, `decide`, and
  `promote` it. Forged scope headers, altered run/dispatch `x-orca-memory-scope`,
  another dispatch's documents, other Bot callers, user `retain`, and unauthenticated
  direct HTTP requests are rejected with zero upstream forwarding/writes and cannot
  enter the candidate set.

## 7. Storage and ownership assumptions

- Plugin persistent state is stored under `storageKey = hindsight.experienceAcceptance.v1`
  (through `orca.storage` / provided `acceptanceStorage`) as an envelope keyed by
  `providerId | endpoint | bankId | projectKey`, containing `mode` and per-document
  decisions with promotion status/error and the persisted original-ownership snapshot.
  Persistent accepted list allows restart, ownership verification and idempotent retry.
- Candidate documents live in the target Bot's Hindsight bank (or a trusted configured
  project-scope bank). Host-side write receipt id/uri is not required; the candidate list
  is enumerated from Hindsight document listing per dispatch. The plugin verifies
  ownership per item before accepting/promoting.
- Tag-based partial update assumes Hindsight supports
  `PATCH /v1/default/banks/{bank_id}/documents/{document_id}` with `remove_tags` /
  `add_tags` (verified against Hindsight `v1.3.2` reference test:
  `https://raw.githubusercontent.com/hindsightai/hindsight/v1.3.2/hindsight-api-slim/tests/test_document_tags_partial_patch.py`).
  If an older server rejects this call, promotion fails per document and is retryable.
- The `wip` filter is implemented in the plugin recall/injection paths and on relayed
  read tool results, and via `tag_groups` clauses where the server supports them: in
  baseline mode `not wip`; in dev mode the own `batchTag` is OR-ed in so the worktree can
  read its own development memories (with `wip`) while other batches and stray `wip`
  documents stay hidden (§3.1). Direct queries outside the plugin boundary need
  host-side alignment if they must also suppress WIP items.
- On `ensureMemoryBank` the plugin additively syncs the official coding bank template
  (§3.2) via `POST /v1/default/banks/{bank_id}/import` (fallback `PATCH .../config`).
  Ordinary memories are tagged and scoped per §3.1 (shared baseline + per-batch
  development scopes).

## 8. Executable host-alignment / integration steps

1. **Confirm adapter preset and Provider binding:** the host v1 preset is
   `createHostV1ContextAdapter()` (fields: `botId`, `caller{kind,id}`, `projectKey?`,
   `worktreeId?`, `runId?`, `dispatchId?`, four-scope `permissions`). Configure the
   trusted plugin Provider binding name as `providerId` on the provider/acceptance service
   (default `'hindsight'`); it is not a host context field. If the host final schema
   differs, supply a field-name map to `createHostTrustedContextAdapter(...)` rather than
   freezing names.
2. **Resolve dispatch in host entry:** host reads its trusted `MemoryScopeContext` and
   resolves original dispatch by `targetDispatchId`; rejects expired/revoked/impersonated/
   worker/unknown dispatch/unauthorized project before plugin. Return the v1 host entry
   shapes in §6; never forward identity in the plugin tool request.
3. **Provide trusted context:** pass flat v1 context separately to
   `HindsightExperienceAcceptance.handleHostCall(ctx, request, options?)` (via worker
   dispatch to `provider.experienceAcceptance`). Host does not pass review mode; plugin
   persisted mode is authoritative. Missing caller/run/dispatch rejects acceptance only.
4. **HTTP MCP relay wiring (host contract v2 alignment; remaining lifecycle details
   pending):** worker starts the single loopback entry (`relayMcpEnabled` default true)
   and returns its URL, `headers.authorization: Bearer <relay-only>` credential and
   `toolOperations` whitelist from `getSessionMcpConfig` (legacy Hindsight config remains
   selectable via `relayMcpEnabled=false`). Host relay obtains URL/header from
   `getSessionMcpConfig` once per instance/binding, authenticates the Worker itself,
   forwards only granted operation(s) for the single dispatch, then injects the
   host-only relay credential and authoritative `x-orca-memory-scope` header plus the
   seven mirror headers (`x-orca-memory-worktree-id/run-id/dispatch-id/caller-kind/
   caller-id/is-main-worktree/branch`, URI-encoded, omitted when absent). The Worker must never receive the relay
   credential; rotate via `rotateSessionMcpCredential` and revoke via
   `revokeSessionMcpCredential` on binding/session end or change; `deactivate` closes the
   entry. Client uses standard MCP `initialize` -> `tools/list` -> `tools/call`; only
   business arguments are sent. The entry filters `tools/list` and rechecks every call;
   upstream old tools are forwarded through the same entry with plugin-internal headers
   only. The host relay remains responsible for inbound auth/single-dispatch authorization
   and zero-forwarding unauthorized requests; the plugin independently enforces the same
   boundary (see §1).
5. **Mode switch:** host calls `getMode` for UI state and exposes `setMode` only to an
   authenticated user who has bank write permission **and** the separate trusted plugin
   configuration permission (`modeSwitch` policy; disabled by default via
   `modeSwitchAllowedUserIds` / `modeSwitchAllowAllUsers`). Bot/Worker attempts are
   always rejected; switching never changes ownership or permissions.
6. **Review flow:** host calls `list` for the dispatch, shows per-item status, sends
   `decide` per item, then `promote`; display `hasFailures`/per-item `promotionError` and
   expose retry (`promote` again). Treat success and failure per document; do not assume
   batch atomicity. Re-check current permissions and original ownership on retry.
7. **Recall check:** after promotion, open a fresh session with no lineage history in the
   same Bot/project authorization scope, query the shared topic marker, and verify only
   accepted items are recalled. Check an unrelated marker/other Bot bank is not returned.
8. **Isolation check:** snapshot project knowledge bank contents, document links and
   shared documents before/after promotion; verify unchanged and no knowledge-bank
   mutation requests appear. Verify pending documents cannot be marked promoted.
9. **Local isolated validation (already run):** from the plugin repo run
  `npm run verify` (typecheck, build, all tests including
  `src/s08-experience-acceptance.test.ts`, `src/s08-mcp-wiring.test.ts` and
  `src/s08-host-contract.test.ts`, `src/s08-v4-contract.test.ts`,
  `src/s08-mcp-active-write.test.ts`, `src/s08-callable-policy.test.ts`) against mock
  host relay + mock Hindsight in
  memory/temp storage, including host v1 samples, relay-auth/scope/mirror rejections,
   `toolOperations` filtering, mode-switch policy, single-dispatch grant boundary,
   upstream tool pass-through, real `write`/`afterTurn` retain ownership, partial-failure
   retry, stable repeated config/credential/toolOperations, `initialize` 200 and
   `notifications/initialized` 202 empty body, proxy/error response secret redaction,
  explicit/subset `toolOperations` runtime whitelist, native migration legacy write vs
  dispatch `afterTurn` + `auth.botConfig` ownership, and handler/deactivate lifecycle.
   Callable-policy coverage: discovered 37-tool upstream catalog vs default 8-entry
   callable table (six `experience.*` + `recall` + `retain`), upstream exposing only
   unprefixed `recall`/`retain` discovery/call/response, `sync_retain` opt-in via trusted
   `allowSyncRetain` with same ownership injection, management/destructive tools invisible
   from config/list and direct calls rejected `UNSUPPORTED_OPERATION` with zero
   forwarding even when `botPrivate=rw`, category and cross-Bank guards, active Worker
   `retain` without `afterTurn` creating original-dispatch candidates which the released
   main Bot can list/decide/promote, and forged scope/headers/other-dispatch/unauthorized
   zero side effects. Active MCP write test coverage: real 37-tool discovered
   catalog/default 2-tool callable set, relayed `retain` (and opt-in `sync_retain`) with
   trusted D1 scope injecting ownership tags/document ID/metadata -> `experience.list`
   candidate -> accept/reject -> promote only accepted with per-document temp-tag removal
   -> history-less topic recall only accepted items -> KB unchanged, legacy pass-through
   unowned, spoofed tags/metadata overridden, and negative/zero-forwarding cases; partial
   promotion failure/idempotent retry.
   No real Hindsight, OpenViking, credentials or user data.
10. **Real integration validation (to be led by user):** run the same steps against a real
   Hindsight instance using an isolated test Bot/bank with test markers; confirm document
   tag PATCH support and recall behavior, then repeat from a history-less session and
   verify project KB/link snapshots stay unchanged.

## 9. Verified vs not verified

**Verified with mock host + mock Hindsight (isolated):** candidate list/ownership
(including no-project/no-worktree candidates and no backfill), default and human mode
decider rules and switch persistence, worker/missing-caller/missing-dispatch rejection,
forged request/header rejection, host entry pre-forward rejection with zero forwarding,
host v1 permission/scope rules (`botPrivate=rw` vs `botProject=rw`, unmapped/mapped project
scope), Provider/Bank/scope/project/worktree/run/dispatch ownership fixation,
Provider-switch and Bank-reassignment non-drift, one-sided no-worktree rejection,
partial promotion failure and per-document retry, recovery from persisted original
ownership after temporary tags were removed (including state-write failure retry),
idempotent retry without duplicate documents or visibility expansion, incomplete retain
write blocking promotion, same worktree run isolation, history-less topic recall only
accepted items, project knowledge bank/link snapshot unchanged; **host contract v2**
(5 tests in `src/s08-host-contract.test.ts`): `getSessionMcpConfig` returns
`authorization: Bearer <32+ char high-entropy token>` (never admin/bot keys) plus the
8-entry default callable `toolOperations` whitelist (6 experience tools + unprefixed
`recall` read + `retain` write; the discovered 37-tool single-bank catalog is 17 read/20
write but is not default callable) preserved by the schema (explicit `[]` and invalid
access behavior), same URL/credential on repeated config, 401/403 relay auth rejection,
initialize/notification/tools/list/tools/call frames and JSON-RPC errors, `tools/list`
filtering by caller/permissions/mode (main Bot no setMode, read-only read tools only,
Worker default `recall`/`retain` only, other Bot `[]`, legacy/missing caller default
`recall`/`retain` only), five mirror
headers accept/reject/decode-error/conflict/no-worktree/Unicode behavior, user-only
`setMode` requiring bank write plus independent `modeSwitch` config permission (Bot/
Worker/other-Bot/read-only rejected with zero `handleHostCall`), and the single-dispatch
grant boundary (allowed list/getMode/decide/promote works; host grant rejects
`recall`/`retain`/`setMode`/other dispatch/other principal with zero
forwarding; plugin independently rejects user upstream tools with zero requests, user
setMode `MODE_SWITCH_UNAUTHORIZED`, altered dispatch/Bot credential scope
`INVALID_HOST_CONTEXT`, altered project lists nothing, other Bank/other dispatch docs
stay unpromoted); **HTTP MCP relay wiring** (9 tests in `src/s08-mcp-wiring.test.ts`):
`initialize`/`tools/list` discovery + upstream pass-through, host-only
`getSessionMcpConfig` config/toolOperations/legacy toggle, direct/missing/wrong/forged/
rotated/revoked relay credentials zero side effects and token never reaches Hindsight,
scope/mirror/worker/old-dispatch rejection with zero business calls or forwarding,
`setMode` positive/negative rules, real `provider.write` + `provider.afterTurn` ownership
→ relay list → decide → partial promote failure → restart/retry → history-less recall →
project KB unchanged, Provider/Bank no-drift, upstream proxy permission rejections and
Worker legal proxy read/write, worker wiring providerId/relay headers/deactivate close.
**Host contract v4 follow-up** (3 tests in `src/s08-v4-contract.test.ts`): same-binding
repeated `getSessionMcpConfig` stability (identical URL, `authorization: Bearer` relay
credential and ordered complete 8-entry `toolOperations` table before/after calls),
`transport: 'http'`, explicit rotation changes credential while reusing the URL and
table, explicit `[]` and subset `toolOperations` runtime enforcement on listing and calls
with zero side effects; `initialize` HTTP 200 and `notifications/initialized` HTTP 202
empty body; upstream proxy success/error/HTTP-401 response secret redaction (relay token,
admin token, Bot Key and internal upstream header values scrubbed while normal content is
preserved and the relay token is never sent upstream); and write-path separation (native
migration `provider.write` without dispatch fields uses the legacy `note::` path/tags and
is not a candidate, while `provider.afterTurn` with trusted dispatch context and
`auth.botConfig.memoryBankId` writes fixed ownership to the custom Bank; manual recall
does not auto-write). **Active MCP write** (4 tests in `src/s08-mcp-active-write.test.ts`):
real unprefixed tool names verifying the 37-tool discovered read/write catalog (17
read/20 write) against the default 2-tool upstream callable set (`recall`/`retain`) and
8-entry combined callable table (six `experience.*` + `recall`/`retain`, no
`sync_retain` or management tools, no prefixed legacy names remain); relayed real `retain`
(and opt-in `sync_retain`) with trusted D1 scope inject original-dispatch ownership tags, `experience::`
document ID and ownership metadata (preserving content/context/timestamp/strategy/
update_mode and custom tags/metadata, overwriting spoofed ownership tags/metadata,
forwarding only plugin-internal upstream headers, never the relay token) -> the written
documents appear in `experience.list` as pending candidates -> accept/reject -> promote
only accepted items with per-document temp-tag removal (`wip`, run tag, worktree tag) ->
history-less topic recall returns only accepted items -> project KB snapshot unchanged and
zero KB requests/no new `POST /memories`; legacy caller-less/no-dispatch `retain` passes
through unchanged and unowned; negatives reject with zero forwarding/writes (previously
provisional prefixed names `UNSUPPORTED_OPERATION`, missing-caller dispatch and partial dispatch
`INVALID_HOST_CONTEXT`, user `CALLER_UNAUTHORIZED`, read-only `PERMISSION_DENIED`, other
Bot `CALLER_UNAUTHORIZED`, altered run/dispatch/Bot scope `INVALID_HOST_CONTEXT`, direct
unauthenticated HTTP `401`/`403`, zero `handleHostCall`); partial promotion failure +
idempotent retry on active-written candidates. **Callable-policy correction** (5 tests in
`src/s08-callable-policy.test.ts`): default table is 8 (six `experience.*` + `recall`
read + `retain` write) while upstream discovery still exposes 37 unprefixed tools;
mock upstream exposing only unprefixed `recall`/`retain` supports discovery/tools-call
with real README schema and correct frames; management/destructive tools (including
`delete_bank`, `clear_memories`) are absent from config/list and direct calls return
`UNSUPPORTED_OPERATION` with zero forwarding even when the caller has `botPrivate=rw`;
`sync_retain` is absent/rejected by default and opens only with trusted
`allowSyncRetain` plus upstream support, receiving the same trusted ownership
tags/metadata/document ID injection; cross-Bank `bank_id`/`bankId` arguments are rejected
`PERMISSION_DENIED` with zero forwarding; active Worker `retain` without `afterTurn`
creates an original-dispatch pending candidate that the released dispatch-main Bot can
list/decide/promote, while forged scope headers, altered scope, other-dispatch
credentials, other Bot/user callers, and unauthenticated direct HTTP requests cause zero
upstream forwarding/writes and no candidate entry. Total local suite: **8 files, 58
tests passed** (`npm run verify`, exit 0).

**Not verified here:** real host (orca 二开) integration and final field names, real
host relay actual passthrough/single-dispatch grant enforcement and actual
`toolOperations` serialization/Worker tool-call argument wrapping; real Hindsight
service behavior/version compatibility, real Hindsight MCP tool runtime/scopes/upstream
pass-through and exact real upstream argument behavior for `retain`/`sync_retain`
(names and read/write split are source-confirmed from Hindsight v1.3.2, but actual
 service runtime/version/tool schema and `retain` async document visibility timing are not
 tested here), real upstream discovery-only catalog behavior, real management/cross-Bank
 and tool-category enforcement in a deployed Hindsight MCP server, real
 `sync_retain`-enabled runtime behavior, real OpenViking; **real positive human
 private-Bank authorization** (the
host real path currently has no human private-bank authorization source and private
calls stay 403; only the isolated mock grant is exercised here); direct Hindsight
MCP/reflect recall outside the plugin recall filter; **positive project-scope promotion
against a real host-v1 Bot project Bank** (only the isolated hypothetical mapping path
is tested); active MCP old-tool ownership injection against the real Hindsight MCP tool
argument/metadata schema and real host Worker argument wrapping; real plugin
installation/enabling/host restart; and cross-service end-to-end operation.

**Host questions / remaining confirmations:**

1. Relay credential lifecycle delivery: confirm binding granularity (instance/session/
   dispatch/run), rotation/revocation timing, SDK close wait <=2s behavior and whether
   the host re-reads `getSessionMcpConfig` after rotation (defaults implemented:
   `authorization: Bearer`, bind session+Bot+run+dispatch, rotate/revoke methods).
2. Final MCP protocol version/session expectations and exact success/rejection frames
   (implemented `initialize`, `notifications/initialized`, `tools/list`, `tools/call`;
   stateless; `content` + `structuredContent`; `isError` for business rejection).
3. Final `toolOperations` serialization and Worker write-argument wrapping; confirm
   the deployed Hindsight version exposes the 37 source-confirmed single-bank tools
   (including `update_memory`/`invalidate_memory`, which the v1.3.2 docs page omits but
   `api/mcp.py` registers) with the recorded read/write split; the plugin default
   callable table is 8 (`experience.*` + `recall` + `retain`), and `sync_retain` /
   management tools require explicit trusted opt-ins (`relayAllowSyncRetain` /
   `relayAllowManagementTools`), so confirm whether/when the host wants those opt-ins
   enabled and exact plugin-error-to-host mapping.
4. Confirm whether the single merged relay entry (six acceptance tools + proxied
   upstream tools, `getSessionMcpConfig` relay mode) is the production wiring or the host
   will call legacy Hindsight config (`relayMcpEnabled=false`) for ordinary memory tools;
   host support for a second independent acceptance endpoint is unconfirmed.
5. Upstream proxy policy for user callers: we deny user generic upstream tools by
   default (`allowUserUpstreamProxyTools` opt-in) so a single-dispatch acceptance grant
   never opens ordinary recall/write; confirm if any user-side old tool path is required.
6. Real host human private-Bank authorization source and distribution of the independent
   `modeSwitch` configuration permission (`modeSwitchAllowedUserIds`/
   `modeSwitchAllowAllUsers`); real host private calls are currently expected to stay 403.
7. Retain host entry / metadata contract for the active MCP write path: plugin-side
   ownership injection for relayed `retain` (and opt-in `sync_retain`) is implemented
   and mock-verified; confirm real Hindsight accepts the injected `document_id`/`tags`/
   `metadata` shape and whether the host later sends ownership metadata through its own
   Worker wrapper/adapter.

## 10. Delivery boundary (v4)

- **Source:** the `orca-memory-hindsight` repository on `main`;
  the latest commit (on top of `da522a4`) includes the callable-policy correction
  follow-up (default 8-entry callable table vs 37-tool discovered catalog, trusted
  `sync_retain`/management opt-in gates, category and cross-Bank guards; see worker
  report for the commit SHA).
- **Remote Git URL:** `https://github.com/scccy/orca-memory-hindsight.git` — the S08
  commits are pushed to `main`. The worker entry is dependency-free at runtime, so
  GitHub installations need no `npm install` or committed `dist/` build.
- **Delivery boundary:** no plugin install, no host restart, no enabling the plugin, no
  user-configuration changes, and no real services/credentials/user data/OpenViking/Jira
  changes were performed. Validation is local and isolated with mock host relay + mock
  Hindsight only, plus a clean `git archive` import check of the worker entry without
  `node_modules`.
- **Acceptance materials:** commit(s) and changed files, red→green→regression command
  logs, the tool/permission mapping table in §6.1.1, config-stability/status/redaction/
  write-path evidence, and the unverified list/host questions in §9.
- **Integration:** follow §8; after user approval, install from the GitHub repository URL,
  then repeat the same examples against a real host + Hindsight test Bot/bank and verify
  the project knowledge base and document/link snapshots remain unchanged.
