# orca-memory-hindsight

Choose **one** plugin folder for the Orca host that runs your bot. Both workers use direct
recall by default and require a running Hindsight service.

| Orca host | Plugin folder | Supported scope |
| --- | --- | --- |
| [scccy/orca](https://github.com/scccy/orca) with `contributes.memoryProviders` | Repository root | Per-bot bank selection, project knowledge, worktree isolation, local retry queue |
| Build with [stablyai/orca#74239](https://github.com/stablyai/orca/pull/74239) and `botMemoryProvider` | [upstream/](upstream/) | Owner's private Home Chat, one default bank per bot |

二开版继续选择仓库根目录。在「设置 → 记忆」中设置服务地址，再为每个 Bot 选择记忆库。
包含上游 PR #74239 的构建请选择 `upstream/` 子目录。两个入口都默认直接召回，均不会自动同步编码模板。
插件不会安装或启动 Hindsight 服务。

## Install in the fork

Use a build of **scccy/orca with the `contributes.memoryProviders` extension**. The standard
Orca version number alone does not establish compatibility.

1. Start a Hindsight service accessible from the Orca host. The default URL is
   `http://127.0.0.1:8888`. On a remote host, loopback refers to that host.
2. Enable plugins in **Settings → Plugins**. Install `scccy/orca-memory-hindsight` from Git,
   or use **Development folders** and select a clean checkout containing `orca-plugin.json`.
   Review the trusted worker and its storage, settings and secrets grants. Use one installation
   source at a time. Git installs use `scccy.memory-hindsight`, while a development folder
   uses `local.memory-hindsight` with its own stored settings, keys and pending turns.
3. In **Settings → Memory**, enable Hindsight, save the endpoint and any required admin token,
   and run diagnostics. Use HTTPS for services outside a trusted local environment.
4. In the bot's **External memory** settings, select Hindsight and choose its bank. Start
   with a test bot and disposable data. Run a recall check before enabling it for work.

For a terminal install, use the CLI belonging to the **fork** on the same host:

```sh
orca plugin install scccy/orca-memory-hindsight
```

Review the requested permissions and follow the CLI's approval prompt. As an alternative you
can pin the source with `scccy/orca-memory-hindsight@<commit>`. The host loads `src/worker.ts`
directly and resolves TypeScript-style relative imports. Neither an npm install nor a local
build is required for the worker.

### Injection and bank configuration

- **Direct Recall** is the default when a bot has no saved injection strategy. A saved
  **Auto** selection still tries Reflect, then Pages, then Recall. Choose Direct Recall
  explicitly on older bots to switch. Manual mode skips automatic injection.
- **Sync coding template** (`botConfig.syncCodingTemplate`) defaults to off for new and
  existing banks. With it off, writes use the bank's own default extraction strategy.
  Enable it for a bot to apply the template on provisioning and private writes. This can
  add missions and update extraction strategies in the selected bank, including a bank
  you bound by hand. Turning it off stops future syncs and leaves past changes in place.
  Recall never applies the template.

## Test the upstream private Home Chat adapter

1. Use an Orca build containing [#74239](https://github.com/stablyai/orca/pull/74239).
   In **Settings → Plugins → Development folders**, select only the [upstream/](upstream/)
   directory and approve the trusted worker. Both files in that folder are required.
2. Set the Hindsight endpoint in plugin settings. The default is `http://127.0.0.1:8888`
   on the worker host. Remote endpoints require HTTPS. The worker reads an optional
   `adminToken` from `orca.secrets` only. This adapter has no token entry UI.
3. As the bot owner, select `local.memory-hindsight` in **Settings → Bots → Soul and
   memory → Memory plugin**. In an unshared desktop Home Chat, send a synthetic note,
   let the turn finish, then ask about it once Hindsight finishes indexing.

Orca dispatches `memory.turn` to the registered worker. It passes the bot ID and the
owner's opening text. The worker sends that text to Hindsight, using direct recall with
a 1.2 s HTTP budget within the host's 1.5 s limit and async retain with a 4.5 s budget.
Host cancellation also aborts the request. Recall is scoped to `scope:private` and excludes
`wip`. The adapter skips shared, non-owner and unverified chats on scope-aware builds
such as [#75021](https://github.com/stablyai/orca/pull/75021).

The bank is `orca::bot::<botId>`. The proposed API supplies no turn ID, so the adapter
derives a stable [document ID](https://hindsight.ai/oss/developer/api/retain#document_id)
from the bot ID and exact opening text. Repeated identical messages for the same bot
replace one document. The adapter does not start the fork's MCP relay, sync templates,
or run a local retry queue.

## Fork architecture and compatibility

Extracted from [scccy/orca#12](https://github.com/scccy/orca/pull/12), originally under
`src/packages/orca-memory-hindsight`. The source package in `125b6401da2` is unchanged through
`4c378eee024`. This repository uses local copies of the provider contracts under
`src/contracts/`, standalone ESM paths and a test-only worker harness. Keep the contracts
aligned with the fork's memory SPI when updating either side.

| Item | Value |
| --- | --- |
| Manifest | Version 2, `pluginApi: 1`, `execution: trusted-worker` |
| Plugin ID | `memory-hindsight` |
| Engine declaration | `>=1.4.307` with the fork's memory SPI |
| Provider ID | `hindsight` |

## Memory architecture

1. **L1+L2 — private/project memory (read-write)**: `Bank: orca::bot::<botId>`
   Ordinary memories follow a shared baseline (`scope:private` + `project:<projectKey>`,
   `observation_scopes: [["project:<projectKey>"]]`); development batches (worker dispatch or
   child worktree) are isolated with a per-batch tag (`worktree:<id>:<runId>` or `run:<runId>`)
   plus `wip` and `observation_scopes: [[batchTag]]`, and are promoted into the project scope on
   acceptance. Reads combine the shared baseline with the current worktree's own batch
   (so a worktree reads its own development memories and the baseline, never another
   worktree's batch or another `wip` document).
2. **L3 — project shared knowledge (read-only, native link)**: `Knowledge Bank: kb::proj::<projectKey>`
   Linked natively via `PATCH /v1/default/banks/{bank_id}/config` → `knowledge_banks`, so reflect sees
   authoritative project docs without write contamination.
3. **L4 — session staging (local)**: turn deltas are buffered in Orca plugin storage and flushed
   incrementally to the bot bank, so no fragmented per-session banks are created. The outbox survives
   worker restarts (`orca.storage`) and skips commits with zero affected git paths.

Each bot's scoped key grants access to its effective bank, which defaults to `orca::bot::<botId>`.
The relay guard rejects other private banks. Linked project knowledge banks permit reads only.

### Binding a bot to an existing Hindsight bank

`botConfigSchema[0]` is `memoryBankId` — a **dynamic-options** field
(`dynamicOptions: true`, `allowCustomValue: true`, `uniquePerBot: true`). Orca calls
`provider.listFieldOptions({ fieldKey: 'memoryBankId' })`, which lists existing banks from
`GET /v1/default/banks` (3 s timeout, empty list on failure), so the settings page offers a dropdown of
historical/known banks while still accepting a hand-typed bank id. Leaving it blank keeps the default
`orca::bot::<botId>` bank. `provisionBotKey` resolves the effective bank id from the bot's stored
config and never scans `/knowledge-banks`; linked KBs are read from the bank config instead.

## Layout

```
src/
  index.ts                  # public entry: provider, clients, contracts (types), worker helpers
  worker.ts                 # Orca plugin worker entry: activate(orca) / deactivate()
  memory-provider-spi.ts    # re-export of the Orca SPI types + plugin config types
  hindsight-provider.ts     # MemoryProvider implementation
  bank-scope.ts             # bank id scheme, dynamic field options, provisionBotKey
  bot-key-relay.ts          # scoped bot key + relay guard
  hindsight-client.ts       # banks / memories / reflect / recall / pages HTTP client
  hindsight-kb-client.ts    # knowledge bank client
  hindsight-transport.ts    # fetch + error mapping
  shared-knowledge.ts       # L3 project KB ensure/ingest/link/unlink
  session-staging.ts        # L4 turn staging and flush policy
  hindsight-turn-outbox.ts  # durable outbox accounting
  hindsight-outbox-storage.ts
  project-doc-discovery.ts  # project doc discovery for KB ingest
  provider-config-auth.ts   # admin/bot config resolution
  provider-diagnostics.ts   # getStatus diagnostics
  turn-injection.ts         # beforeTurn recall → prompt context
  hindsight-descriptor.ts   # provider descriptor (capabilities, admin/bot config schemas)
  contracts/                # standalone copies of the Orca-side contracts (no Orca imports)
  __fixtures__/             # mock Hindsight server + KB fixture (tests only)
  testing/                  # in-memory plugin host harness (tests only)
```

## Node library and development

Use Node 22.12+, 24 or 26 for development, as required by Vitest. To build the optional
Node library or run the local checks:

```sh
npm ci
npm run verify
```

The verification script type-checks the project, builds the ESM library with declarations and
runs the plugin tests. The optional Node library exports `HindsightMemoryProvider` from
`orca-memory-hindsight`, the worker from `orca-memory-hindsight/worker` and the host contract
schemas from `orca-memory-hindsight/contracts`. Only the schema library uses Zod at runtime.
The fork worker imports types and dependency-free scope constants from the contracts.

The test suite is self-contained: it starts `MockHindsightServer` on a loopback port and drives the
provider through the in-memory host harness. It performs **no** write against a real Hindsight
instance, so local runs cannot pollute production banks.

## Safety notes

- Bot keys are relay-scoped: one bot key can only act on its own bank id, with permissions carried in
  signed claims.
- Use the secret fields for admin tokens and bot keys. Pending messages can be present in ordinary
  plugin storage while waiting to be retained. Treat this storage as sensitive. Disabling the plugin
  does not erase previously retained content on the server.
- `uriGuard` is off for this provider; `nativeAclIsolation` is off because isolation is enforced by
  bank/KB scoping and the relay guard rather than native ACLs.
- `dshConflictHooks` disables the standalone `hindsight` / `hindsight-coding-agents` plugins around a
  worker turn so two memory writers cannot race on the same bank.
