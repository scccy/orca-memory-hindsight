# S08 Plugin Host Contract Proposal — Experience Acceptance (AC21 / AC24)

Status: **draft aligned with host wiring draft v1, the host confirmation on original
Provider/Bank/scope ownership fixation, and the S08 HTTP MCP relay wiring pass for
alignment with the host (orca 二开)**.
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

## 2. Host v1 trusted context fields (flat)

| Logical field | Draft host v1 name | Type | Required for acceptance | Notes |
| --- | --- | --- | --- | --- |
| Current caller | `caller` | `{ kind: 'worker' \| 'bot' \| 'user'; id: string }` | yes | Worker is rejected; Bot must match `botId` for default-mode decisions; human mode requires `kind === 'user'`. `actorId` and `sessionRole` never decide authorization. |
| Target / dispatch-main Bot | `botId` | `string` | yes | Used to resolve the original Bot bank and compare ownership. |
| Provider identity | **not in host v1 context** | plugin config `providerId` (default `'hindsight'`) | yes for ownership | Fixed from the trusted plugin Provider binding (MCP `x-orca-memory-provider` / Hook trusted plugin instance) at retain time; never read from request/headers. Included in tags, document ID and state namespace; switching Provider cannot drift ownership. |
| Bot name / actor / session | `botName`, `actorId`, `sessionId`, `lineageRootId`, `sessionRole` | `string` | host context fields | Reused from `MemoryScopeContext`; not used to infer the decider. |
| Project | `projectKey` (plus `projectName?`, `repoRoot?`) | `string` | optional | Never backfilled from the current directory/context. If present, candidates must carry the same fixed project ownership. |
| Worktree | `worktreeId` | `string` | optional | Fixed at retain time. Never backfilled. A context without a worktree only matches candidates with no worktree ownership. |
| Run | `runId` | `string` | yes | Original run. Missing -> `INVALID_HOST_CONTEXT`; host entry -> `invalid_dispatch`. |
| Dispatch | `dispatchId` | `string` | yes | Original dispatch. Missing -> `INVALID_HOST_CONTEXT`; host entry -> `invalid_dispatch`. |
| Current effective permissions | `permissions` | `{ botPrivate; botProject; projectShared; sessionScratch }` each `'rw' \| 'ro' \| 'none'` | yes | Re-evaluated from current authorization on every call, including retries. |
| Review mode | **not passed by host** | — | no | Mode is plugin-maintained persisted state. If a trusted context includes `reviewMode`, it is only a consistency hint; a mismatch with persisted mode returns `MODE_MISMATCH` and never rewrites mode. |

### 2.1 Permission and scope rules

- **Read / list:** requires `botPrivate !== 'none'` or `botProject !== 'none'`. The target
  Bot and a user caller may list; another Bot is rejected with `CALLER_UNAUTHORIZED`; a
  worker with `CALLER_UNAUTHORIZED`.
- **Decide / promote / switch mode:** requires bank write:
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
  - `setMode` follows the current persisted mode:
    - in `'bot'` mode only `caller.kind === 'bot' && caller.id === botId` may switch
      (including to `'human'`); a user attempt is `MODE_SWITCH_UNAUTHORIZED` and a worker is
      `CALLER_UNAUTHORIZED`;
    - in `'human'` mode only `caller.kind === 'user'` may switch (including back to `'bot'`);
      a Bot attempt is `MODE_SWITCH_UNAUTHORIZED` and a worker is `CALLER_UNAUTHORIZED`;
    - every switch also requires bank write permission (`PERMISSION_DENIED` otherwise) and
      never changes original ownership or permissions.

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
worktree:<worktreeId>     only when worktreeId was present at retain time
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

## 4. Operations (`request`)

Request bodies carry only business arguments. Identity, target, permissions and mode in a
request are ignored.

| Request | Who may call | Effect |
| --- | --- | --- |
| `{ "op": "list" }` (alias `"state"`) | target Bot or user with bank read | Returns candidate items for the original dispatch and their per-item decision/promotion state. Same range in both modes. |
| `{ "op": "decide", "documentId": "...", "decision": "accept" \| "reject" }` | Default mode: only `caller.kind === 'bot' && caller.id === botId`. Human mode: only `caller.kind === 'user'`. Requires bank write. | Persists the per-item decision; rejecting marks `promotion: "not_applicable"`; accepting marks `promotion: "pending"`. Does not promote. |
| `{ "op": "promote" }` | Same reviewer authorization as `decide` (current mode) | Promotes **only** accepted candidates; idempotent retry via same operation. |
| `{ "op": "getMode" }` | target Bot or user with bank read | Returns persisted mode. |
| `{ "op": "setMode", "mode": "bot" \| "human" }` | Current `'bot'` mode: only target Bot with bank write. Current `'human'` mode: only a user with bank write. Worker always `CALLER_UNAUTHORIZED`. | Persists the plugin-owned mode; returns `MODE_SWITCH_UNAUTHORIZED` for wrong decider or `PERMISSION_DENIED` without bank write. |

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
        "project:proj-alpha",
        "worktree:W1",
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
| `writeStatus` | `'pending' \| 'complete'` | no | `pending` when `text_length <= 0` or `memory_unit_count <= 0`; cannot be promoted |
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
      "project:proj-alpha",
      "worktree:W1",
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
- A successful promotion removes only `wip`, `run:<runId>` and `worktree:<worktreeId>`
  (when the context has a worktree) from that document via
  `PATCH .../documents/{documentId}` with `remove_tags`. It never adds tags, creates
  memories, modifies project knowledge banks, document links or shared documents, or
  changes Bank ACLs. A pending retain write (`writeStatus: "pending"`) is never promoted.
- The plugin recall path filters out memories carrying `wip`, so rejected/unselected
  items and not-yet-promoted accepted items are not returned; promoted items remain
  discoverable by topic from a history-less session within the same authorization scope.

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
| `MODE_SWITCH_UNAUTHORIZED` | 403 | Wrong decider for current mode attempted to switch mode (Bot in human mode, user in bot mode, other Bot) | `caller_not_allowed` |
| `MODE_MISMATCH` | 409 | Optional trusted `reviewMode` hint disagrees with plugin-persisted mode | — |
| `OWNERSHIP_MISMATCH` | 404 / 409 | Document is not a pending experience of this target provider + bank + bot + scope + project + worktree + run + dispatch (old run, other Provider/dispatch/worktree/project/bank, ordinary note, already promoted, one-sided worktree) | — |
| `ALREADY_PROMOTED` | 409 | Attempt to change decision after promotion | — |
| `UNSUPPORTED_SCOPE` | 403 / 422 | Per-item promotion failure: project-scope candidate without a configured project-scope Bank mapping (or mapping mismatch) | — |
| `UNSUPPORTED_OPERATION` | 400 | Unknown `op` | — |

Host entry v1 result shapes:

```json
{ "ok": true, "ctx": { "...": "flat v1 trusted context" }, "tools": ["experience.list", "experience.decide", "experience.promote", "experience.getMode", "experience.setMode"], "dispatchId": "dispatch-d1", "runId": "run-r1", "worktreeId": "wt-w1" }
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

### 6.1 HTTP MCP relay entry (implemented draft, pending host item 132 confirmation)

The plugin worker/provider can start a loopback HTTP MCP entry
(`ExperienceMcpHttpServer`, exported from the package and wired through
`HindsightMemoryProvider` / `createProviderFromHost`) and return it from
`getSessionMcpConfig` when `relayMcp` is enabled. Defaults are configurable; host field
names, header names/formats, MCP version and tool names are **not frozen**.

- **Endpoint / config:** default bind `127.0.0.1` port `0` (ephemeral), path
  `/mcp/experience`, URL `http://127.0.0.1:<port>/mcp/experience`. Non-loopback binding
  is refused unless `allowNonLoopback` is explicitly set. Provider option
  `relayMcp?: boolean | ExperienceMcpRelayOptions`; worker trusted settings:
  `relayMcpEnabled` (default `true`), `relayMcpHost`, `relayMcpPort`, `relayMcpPath`,
  `relayAuthHeader`, `relayAuthScheme` (`raw` default, or `bearer`), `relayBindSessionId`,
  `relayBindDispatchId`, `relayScopeHeader`, `relayMirrorHeader`, `relayMirrorPolicy`.
  Trusted `providerId` comes from `HindsightMemoryProviderOptions.providerId` or the
  worker trusted setting `providerId` (default `'hindsight'`); it is never read from
  host request/header/context.
- **`getSessionMcpConfig` in relay mode:** lazily starts the entry and returns
  `{ name: 'memory-hindsight', transport: 'http', url, headers: { '<relayHeader>': '<per-session token>' } }`.
  The headers include **only** the host-relay credential; `adminToken` and
  `x-orca-bot-key` are never returned to the host/Worker. With `relayMcp` disabled
  (provider option or `relayMcpEnabled=false`), the legacy Hindsight MCP config
  (`<endpoint>/mcp/<bank>/` with original auth headers) is preserved. `deactivate`
  closes the active entry (old URL fails with connection error).
- **MCP protocol:** POST JSON-RPC 2.0 over HTTP (Streamable HTTP JSON response, stateless)
  supporting `initialize` (protocol versions `2025-06-18` default, `2025-03-26`,
  `2024-11-05`), `notifications/initialized` (`202`), `ping`, `tools/list`, and
  `tools/call`; unsupported methods return JSON-RPC `-32601`, malformed JSON `-32700`,
  invalid request `-32600`, invalid params `-32602`, internal error `-32603`; GET/DELETE
  return `405`.
- **Relay authentication first:** default header `x-orca-memory-relay-token`, scheme
  `raw` (configurable `bearer`), configurable `staticToken`, or per-session credentials
  issued by `getSessionMcpConfig` (`issueSessionCredential`), rotated via
  `provider.rotateSessionMcpCredential(sessionId)` and revoked via
  `provider.revokeSessionMcpCredential(sessionId)`. Optional credential bindings to
  session / Bot / run / dispatch reject scope/credential mismatches. Missing, wrong,
  forged, rotated or revoked credentials return HTTP `401`/`403` before scope parsing,
  `handleHostCall` or any Hindsight request; the credential is never logged, never
  forwarded upstream, and never exposed to the Worker.
- **Trusted scope headers (parsed only after relay auth):** main header
  `x-orca-memory-scope` is flat v1 JSON (optional `decodeURIComponent` fallback); mirror
  header `x-orca-memory-scope-mirror` (URI-encoded JSON) is decoded and compared only as
  a cross-check; the main header is authoritative. `mirrorPolicy` is `if-present`
  (default), `require`, or `ignore`; a missing required mirror or mismatched/invalid
  mirror/main returns `INVALID_HOST_CONTEXT`. Missing caller, missing run/dispatch or
  old dispatch contexts are rejected for acceptance tools at the entry before
  `handleHostCall` (or via credential dispatch binding). Ordinary proxy tools may still
  accept legacy caller-less context when permitted (§ below).
- **Tools (`tools/list`) and strict calling:** five fixed provisional tools mapped to
  `handleHostCall`:

  | MCP tool | Arguments (strict whitelist) | Plugin request |
  | --- | --- | --- |
  | `experience.list` | `{}` | `{ "op": "list" }` |
  | `experience.decide` | `{ "documentId": string, "decision": "accept" \| "reject" }` | `{ "op": "decide", documentId, decision }` |
  | `experience.promote` | `{}` | `{ "op": "promote" }` |
  | `experience.getMode` | `{}` | `{ "op": "getMode" }` |
  | `experience.setMode` | `{ "mode": "bot" \| "human" }` | `{ "op": "setMode", mode }` |

  Unknown tools, extra/unknown arguments (including any identity/dispatch/permission/
  mode injection) are rejected with `INVALID_REQUEST` before `handleHostCall`. Each
  `tools/call` returns
  `{ content: [{ type: 'text', text: JSON.stringify(pluginResponse) }], structuredContent: pluginResponse, isError: !pluginResponse.ok }`
  with plugin errors in `{ ok: false, error: { code, message, documentId? } }`.
  `tools/list` validates a complete trusted scope at the entry without calling
  `handleHostCall`; scope errors return JSON-RPC `-32602` with the plugin error code.
- **Mode / authorization at entry:** Worker callers are rejected `CALLER_UNAUTHORIZED`
  for all acceptance tools; other Bot `CALLER_UNAUTHORIZED`/`DECIDER_UNAUTHORIZED`
  (depending on operation); missing bank permission `PERMISSION_DENIED`. Human-mode Bot
  acceptance attempts are rejected inside the plugin with `DECIDER_UNAUTHORIZED` and
  zero Hindsight requests/state change. `setMode` follows §4: bot mode main Bot only,
  human mode user only; cannot be bypassed via parameters/headers.
- **Original Hindsight tool pass-through:** when an upstream Hindsight MCP resolver is
  configured (default in relay mode using original endpoint/adminToken/botKey),
  `tools/list` appends upstream tools (e.g. `hindsight.recall`, `hindsight.retain`);
  `tools/call` for non-acceptance tools resolves the bank from trusted scope `botId` and
  forwards to `${endpoint}/mcp/<bank>/` with plugin-internal headers only. Incoming relay
  credentials are never copied upstream. Proxy calls re-check trusted scope: other Bot
  `CALLER_UNAUTHORIZED`; no bank permission `PERMISSION_DENIED`; with read-only
  permissions only read-style tool names (`recall/reflect/list/search/query/get/read/
  browse/pages`) are forwarded, write-style/unknown tools require bank write; bound
  credentials must match scope. Legacy caller-less/permission-less scopes remain usable
  for ordinary proxy tools. Worker callers may still use legal proxy read/write tools
  with current permissions while all acceptance tools stay rejected. Upstream tool names
  and read/write classification are provisional pending host alignment (§9).
- **Retain ownership wiring:** `provider.write` and `provider.afterTurn` (via turn
  outbox) now pass trusted `providerId` and bankId into the same ownership helper when
  the trusted `MemoryScopeContext` carries `runId` + `dispatchId`: tags come from
  `buildExperienceTags`, document IDs from `experienceDocumentId`, metadata includes
  `providerId/bankId/scope/runId/dispatchId/worktreeId?`. Non-dispatch contexts keep the
  exact legacy tags/document IDs (`note::`, `turn::<session>::<turn>`,
  `['scope:private','project:...']`).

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
- The `wip` recall filter is implemented in the plugin recall path; direct Hindsight
  reflect/MCP queries are outside this plugin boundary and need host-side alignment if
  they must also suppress WIP items.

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
4. **HTTP MCP relay wiring (pending host item 132 final fields):** worker starts the
   loopback entry (`relayMcpEnabled` default true) and returns its URL + per-session relay
   credential from `getSessionMcpConfig` (legacy Hindsight config remains selectable via
   `relayMcpEnabled=false`). Host relay obtains URL/header from `getSessionMcpConfig`,
   authenticates the Worker itself, then injects the host-only relay credential and the
   authoritative `x-orca-memory-scope` header (plus optional mirror). The Worker must
   never receive the relay credential; rotate via `rotateSessionMcpCredential` and revoke
   via `revokeSessionMcpCredential` on session end/revocation. Client uses standard MCP
   `initialize` -> `tools/list` -> `tools/call`; only business arguments are sent.
5. **Mode switch:** host calls `getMode` for UI state and `setMode` with current-mode
   authorization: main Bot in bot mode may switch to human; authenticated user in human
   mode may switch back to bot; Worker/other Bot/read-only rejected at entry and plugin.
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
   `src/s08-experience-acceptance.test.ts` and `src/s08-mcp-wiring.test.ts`) against mock
   host relay + mock Hindsight in memory/temp storage, including host v1 samples,
   relay-auth/scope rejections, upstream tool pass-through, real `write`/`afterTurn`
   retain ownership, partial-failure retry and handler/deactivate lifecycle. No real
   Hindsight, OpenViking, credentials or user data.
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
accepted items, project knowledge bank/link snapshot unchanged; **HTTP MCP relay wiring**
(9 tests in `src/s08-mcp-wiring.test.ts`): `initialize`/`tools/list` exposes five
acceptance tools + upstream pass-through, host-only `getSessionMcpConfig` headers and
legacy config toggle, direct/missing/wrong/forged/rotated/revoked relay credentials zero
side effects and token never reaches Hindsight, scope mirror match/mismatch/raw/omit
policy, missing caller/worker/other-Bot/revoked/read-only/old-dispatch/missing-dispatch/
extra-argument rejections with zero business calls or forwarding, `setMode`
positive/negative rules, real `provider.write` + `provider.afterTurn` ownership →
relay candidate list → decide → partial promote failure → restart/retry → history-less
recall → project KB unchanged, Provider/Bank no-drift, upstream proxy permission
rejections and Worker legal proxy read/write, worker wiring providerId/relay headers/
deactivate close.

**Not verified here:** real host (orca 二开) integration and final field names, real
Hindsight service behavior/version compatibility, real OpenViking, real
authentication/credential flow, direct Hindsight MCP/reflect recall outside the plugin
recall filter, **positive project-scope promotion against a real host-v1 Bot project
Bank** (host v1 has no separate Bot project Bank naming/vendor scope tag; only the
isolated hypothetical mapping path is tested), and cross-service end-to-end operation.

**Host questions / pending confirmations (item 132):**

1. Exact relay credential header name/format/scheme, issuance/rotation/revocation
   delivery to the host relay, and whether credentials are bound to session/dispatch/run.
2. Authoritative scope header encoding (`x-orca-memory-scope` raw JSON vs
   `decodeURIComponent`) and mirror header name/policy (reject or ignore when absent/
   mismatched).
3. Final MCP protocol version and statelessness expectations, plus tool names/argument
   schemas (`experience.*` provisional) and exact plugin-error-to-host error mapping.
4. How `getSessionMcpConfig` should relate to the original Hindsight `/mcp` config (we
   keep `relayMcpEnabled=false` as legacy toggle and proxy upstream tools in relay mode),
   and whether Worker sessions use the relay proxy or the legacy Hindsight MCP config.
5. Upstream proxy authorization policy: tool-name read/write classification is
   provisional (conservative default requires bank write for unknown tools); confirm
   exact Hindsight tool list/scopes.
6. Retain host entry / metadata contract (if host later sends ownership metadata, extend
   through the adapter; currently ownership is fixed from trusted context + Provider
   config + resolved Bank + write scope).
7. Whether user may switch mode while current mode is `bot` (we currently reject
   `MODE_SWITCH_UNAUTHORIZED`, allowing only main Bot to switch bot→human and only user to
   switch human→bot, per task requirement).
