import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  buildExperienceTags,
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  experienceDocumentId,
  type ExperienceOwnershipContext
} from './experience-acceptance.js'
import {
  DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS,
  DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS,
  HINDSIGHT_SINGLE_BANK_TOOL_NAMES
} from './experience-mcp-server.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import { createMemoryOutboxStorage } from './hindsight-outbox-storage.js'
import type { MemoryScopeContext } from './memory-provider-spi.js'
import type { HindsightOutboxStorage } from './hindsight-turn-outbox.js'
import {
  createMockHostTrustedContext,
  HOST_V1_BOT_PERMISSIONS,
  HOST_V1_USER_PERMISSIONS,
  type MockHostV1Context
} from './testing/mock-experience-host.js'
import {
  createMockHostRelay,
  MOCK_MIRROR_HEADERS,
  mockHostV1ToMemoryScopeContext,
  type MockMcpResponse
} from './testing/mock-host-relay.js'

const TARGET_BOT = 'bot-main'
const OTHER_BOT = 'bot-other'
const PROJECT = 'proj-alpha'
const WORKTREE = 'W1'
const RUN = 'R1'
const DISPATCH = 'D1'
const ADMIN_TOKEN = 'admin-token-redacted'
const TOPIC = 'S08-CALLABLE-TOPIC'
const USER_ACCEPT = { kind: 'user' as const, id: 'user-accept' }
const WORKER_CALLER = { kind: 'worker' as const, id: 'worker-codex-d1' }
const RELAY_OPTIONS = {
  relayAuth: { bindSessionId: true, bindDispatchId: true }
} as const

const EXPECTED_HINDSIGHT_TOOL_ACCESS: Record<string, 'read' | 'write'> = {
  retain: 'write',
  sync_retain: 'write',
  recall: 'read',
  reflect: 'read',
  list_mental_models: 'read',
  search_mental_models: 'read',
  get_mental_model: 'read',
  create_mental_model: 'write',
  update_mental_model: 'write',
  delete_mental_model: 'write',
  refresh_mental_model: 'write',
  clear_mental_model: 'write',
  list_directives: 'read',
  create_directive: 'write',
  delete_directive: 'write',
  list_memories: 'read',
  get_memory: 'read',
  update_memory: 'write',
  invalidate_memory: 'write',
  list_documents: 'read',
  get_document: 'read',
  delete_document: 'write',
  list_operations: 'read',
  get_operation: 'read',
  cancel_operation: 'write',
  list_tags: 'read',
  get_bank: 'read',
  update_bank: 'write',
  delete_bank: 'write',
  clear_memories: 'write',
  get_page_tree: 'read',
  search_pages: 'read',
  get_page: 'read',
  create_page_folder: 'write',
  create_page: 'write',
  update_page_node: 'write',
  delete_page_node: 'write'
}

const DEFAULT_CALLABLE_NAMES = [
  'experience.list',
  'experience.getMode',
  'experience.decide',
  'experience.promote',
  'experience.discard',
  'experience.setMode',
  'recall',
  'retain'
]

function bankFor(botId: string): string {
  return `orca::bot::${botId}`
}

function trusted(
  overrides: Parameters<typeof createMockHostTrustedContext>[0] = {}
): MockHostV1Context {
  return createMockHostTrustedContext({
    botId: TARGET_BOT,
    caller: { kind: 'bot', id: TARGET_BOT },
    permissions: { ...HOST_V1_BOT_PERMISSIONS },
    ...overrides
  })
}

function workerTrusted(
  overrides: Parameters<typeof createMockHostTrustedContext>[0] = {}
): MockHostV1Context {
  return createMockHostTrustedContext({
    botId: TARGET_BOT,
    caller: WORKER_CALLER,
    permissions: { ...HOST_V1_BOT_PERMISSIONS },
    ...overrides
  })
}

function ownershipOf(scope: MockHostV1Context): ExperienceOwnershipContext {
  return {
    providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
    targetBotId: scope.botId,
    ...(scope.projectKey !== undefined ? { projectKey: scope.projectKey } : {}),
    ...(scope.worktreeId !== undefined ? { worktreeId: scope.worktreeId } : {}),
    runId: scope.runId ?? RUN,
    dispatchId: scope.dispatchId ?? DISPATCH
  }
}

function docIdFor(scope: MockHostV1Context, experienceId: string): string {
  return experienceDocumentId(ownershipOf(scope), experienceId)
}

function toolNames(res: MockMcpResponse): string[] {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  const tools = Array.isArray(result?.tools) ? result.tools : []
  return tools
    .map((tool) => (tool as Record<string, unknown>).name)
    .filter((name): name is string => typeof name === 'string')
    .sort()
}

function toolErrorCode(res: MockMcpResponse): string {
  if (res.status !== 200) {
    const json = (res.json ?? {}) as Record<string, unknown>
    return String(json.reason ?? json.error ?? res.status)
  }
  const json = res.json as Record<string, unknown>
  if (json.error) {
    const error = json.error as Record<string, unknown>
    const data = error.data as Record<string, unknown> | undefined
    return String(data?.code ?? error.message ?? error.code)
  }
  const result = json.result as Record<string, unknown> | undefined
  if (result?.isError) {
    const content = Array.isArray(result.content) ? result.content : []
    const first = content[0] as Record<string, unknown> | undefined
    const payload =
      (result.structuredContent as Record<string, unknown> | undefined) ??
      (first && typeof first.text === 'string'
        ? (JSON.parse(first.text) as Record<string, unknown>)
        : {})
    const error = payload.error as Record<string, unknown> | undefined
    return String(error?.code ?? 'ERROR')
  }
  return 'OK'
}

function upstreamText(res: MockMcpResponse): Record<string, unknown> {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  expect(result?.isError ?? false).toBe(false)
  const content = Array.isArray(result?.content) ? result.content : []
  const first = content[0] as Record<string, unknown> | undefined
  expect(typeof first?.text).toBe('string')
  return JSON.parse(String(first?.text)) as Record<string, unknown>
}

function okPayload(res: MockMcpResponse): Record<string, unknown> {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  expect(result?.isError).toBe(false)
  const payload =
    (result?.structuredContent as Record<string, unknown> | undefined) ?? {}
  expect(payload.ok).toBe(true)
  return payload
}

function historylessCtx(scope: MockHostV1Context): MemoryScopeContext {
  const base = mockHostV1ToMemoryScopeContext(scope)
  return {
    ...base,
    sessionId: 'historyless-callable-session',
    lineageRootId: 'historyless-callable-session',
    sessionRole: 'bot-chat'
  }
}

function storedDocument(server: MockHindsightServer, bankId: string, documentId: string) {
  const bank = server.banks.get(bankId)
  return [...(bank?.memories ?? []), ...(bank?.pendingMemories ?? [])].find(
    (memory) => memory.documentId === documentId
  )
}

describe('S08 callable policy: discovered catalog vs default callable whitelist', () => {
  let server: MockHindsightServer
  let storage: ReturnType<typeof createMemoryOutboxStorage>
  let providers: HindsightMemoryProvider[]

  function makeProvider(
    options: {
      storage?: HindsightOutboxStorage
      relay?: Record<string, unknown>
    } = {}
  ): HindsightMemoryProvider {
    const created = new HindsightMemoryProvider({
      adminConfig: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN },
      acceptanceStorage: options.storage ?? storage,
      relayMcp: { ...RELAY_OPTIONS, ...(options.relay ?? {}) } as never
    })
    providers.push(created)
    return created
  }

  beforeEach(async () => {
    server = new MockHindsightServer()
    await server.start()
    storage = createMemoryOutboxStorage()
    providers = []
  })

  afterEach(async () => {
    for (const provider of providers) {
      await provider.closeExperienceMcpServer()
    }
    await server.stop()
  })

  it('S08-CALLABLE catalog 37 is separate from default callable table (5 experience.* + recall/retain)', async () => {
    expect(HINDSIGHT_SINGLE_BANK_TOOL_NAMES).toHaveLength(37)
    expect([...HINDSIGHT_SINGLE_BANK_TOOL_NAMES].sort()).toEqual(
      Object.keys(EXPECTED_HINDSIGHT_TOOL_ACCESS).sort()
    )
    for (const name of HINDSIGHT_SINGLE_BANK_TOOL_NAMES) {
      expect(name.startsWith('hindsight.')).toBe(false)
    }
    expect(DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS).toEqual([
      { name: 'recall', access: 'read', scope: 'botPrivate' },
      { name: 'retain', access: 'write', scope: 'botPrivate' }
    ])
    expect(DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS).toHaveLength(8)
    expect(DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS).toEqual(
      DEFAULT_CALLABLE_NAMES.map((name) => ({
        name,
        access: name === 'experience.list' || name === 'experience.getMode' || name === 'recall'
          ? 'read'
          : 'write',
        scope: 'botPrivate'
      }))
    )
    const defaultNames = DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS.map((op) => op.name)
    for (const forbidden of [
      'sync_retain',
      'delete_bank',
      'clear_memories',
      'update_bank',
      'delete_document',
      'invalidate_memory',
      'update_memory',
      'create_page',
      'reflect',
      'hindsight.recall',
      'hindsight.retain'
    ]) {
      expect(defaultNames).not.toContain(forbidden)
    }

    const provider = makeProvider()
    const mainScope = trusted()
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const config = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(mainScope)
    )
    const configNames = (
      (config as Record<string, unknown>).toolOperations as { name: string }[]
    ).map((op) => op.name)
    expect(configNames).toEqual(DEFAULT_CALLABLE_NAMES)
    expect(JSON.stringify(config)).not.toContain('hindsight.')

    const names = toolNames(await mainRelay.listTools())
    expect(names).toEqual([
      'experience.decide',
      'experience.discard',
      'experience.getMode',
      'experience.list',
      'experience.promote',
      'recall',
      'retain'
    ])
    expect(names).not.toContain('sync_retain')
    expect(names).not.toContain('delete_bank')

    const mcpBefore = server.mcpRequests.length
    const requestsBefore = server.requests.length
    for (const toolName of [
      'sync_retain',
      'delete_bank',
      'clear_memories',
      'update_memory',
      'invalidate_memory',
      'create_page',
      'hindsight.recall',
      'hindsight.retain'
    ]) {
      expect(
        toolErrorCode(
          await mainRelay.callTool(toolName, {
            content: `${TOPIC} JIA forbidden`,
            query: 'x'
          })
        )
      ).toBe('UNSUPPORTED_OPERATION')
    }
    expect(server.mcpRequests.length).toBe(mcpBefore)
    expect(server.requests.length).toBe(requestsBefore)
  })

  it('S08-CALLABLE management tools stay hidden and rejected even when a config lists them without explicit management permission', async () => {
    const provider = makeProvider({
      relay: {
        toolOperations: [
          ...DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS,
          { name: 'delete_bank', access: 'write', scope: 'botPrivate' },
          { name: 'clear_memories', access: 'write', scope: 'botPrivate' }
        ]
      }
    })
    const mainScope = trusted()
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const config = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(mainScope)
    )
    const configNames = (
      (config as Record<string, unknown>).toolOperations as { name: string }[]
    ).map((op) => op.name)
    expect(configNames).toEqual(DEFAULT_CALLABLE_NAMES)
    const names = toolNames(await mainRelay.listTools())
    expect(names).not.toContain('delete_bank')
    expect(names).not.toContain('clear_memories')

    const mcpBefore = server.mcpRequests.length
    const requestsBefore = server.requests.length
    for (const toolName of ['delete_bank', 'clear_memories']) {
      const res = await mainRelay.callTool(toolName, {
        bank_id: bankFor(OTHER_BOT)
      })
      expect(toolErrorCode(res)).toBe('UNSUPPORTED_OPERATION')
    }
    expect(server.mcpRequests.length).toBe(mcpBefore)
    expect(server.requests.length).toBe(requestsBefore)
  })

  it('S08-CALLABLE sync_retain requires explicit trusted configuration and then injects the same ownership as retain', async () => {
    const defaultProvider = makeProvider()
    const workerScope = workerTrusted()
    const defaultWorkerRelay = await createMockHostRelay(defaultProvider, workerScope)
    const mcpBefore = server.mcpRequests.length
    expect(
      toolErrorCode(
        await defaultWorkerRelay.callTool('sync_retain', {
          content: `${TOPIC} BING default sync-denied`
        })
      )
    ).toBe('UNSUPPORTED_OPERATION')
    expect(server.mcpRequests.length).toBe(mcpBefore)

    const optInProvider = makeProvider({
      relay: { allowSyncRetain: true }
    })
    const config = await optInProvider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(trusted())
    )
    const configNames = (
      (config as Record<string, unknown>).toolOperations as { name: string; access: string }[]
    )
    expect(configNames.map((op) => op.name)).toEqual([
      ...DEFAULT_CALLABLE_NAMES,
      'sync_retain'
    ])
    expect(configNames.find((op) => op.name === 'sync_retain')?.access).toBe('write')

    const workerRelay = await createMockHostRelay(optInProvider, workerScope)
    const names = toolNames(await workerRelay.listTools())
    expect(names).toEqual(['recall', 'retain', 'sync_retain'])
    const res = await workerRelay.callTool('sync_retain', {
      content: `${TOPIC} BING opt-in sync`
    })
    expect(upstreamText(res)).toMatchObject({ upstream: true, tool: 'sync_retain' })
    const bank = bankFor(TARGET_BOT)
    const stored = [...(server.banks.get(bank)?.memories ?? [])].find((memory) =>
      memory.content.includes(`${TOPIC} BING opt-in sync`)
    )
    expect(stored).toBeDefined()
    expect(stored!.documentId).toMatch(
      /^experience::hindsight::bot-main::proj-alpha::W1::R1::D1::[A-Za-z0-9-]+$/
    )
    const expectedTags = buildExperienceTags({
      ...ownershipOf(workerScope),
      bankId: bank,
      scope: 'private'
    })
    expect(stored!.tags).toEqual(expect.arrayContaining(expectedTags))
    expect(stored!.metadata.providerId).toBe(DEFAULT_EXPERIENCE_PROVIDER_ID)
    expect(stored!.metadata.runId).toBe(RUN)
    expect(stored!.metadata.dispatchId).toBe(DISPATCH)

    const readOnlyScope = workerTrusted({
      runId: 'R9',
      dispatchId: 'D9',
      permissions: {
        ...HOST_V1_BOT_PERMISSIONS,
        botPrivate: 'ro',
        botProject: 'ro'
      }
    })
    const readOnlyRelay = await createMockHostRelay(optInProvider, readOnlyScope)
    const readOnlyNames = toolNames(await readOnlyRelay.listTools())
    expect(readOnlyNames).not.toContain('sync_retain')
    expect(readOnlyNames).not.toContain('retain')
    const mcpBeforeReadOnly = server.mcpRequests.length
    for (const toolName of ['sync_retain', 'retain']) {
      expect(
        toolErrorCode(
          await readOnlyRelay.callTool(toolName, {
            content: `${TOPIC} BING read-only denied`
          })
        )
      ).toBe('PERMISSION_DENIED')
    }
    expect(server.mcpRequests.length).toBe(mcpBeforeReadOnly)
  })

  it('S08-CALLABLE upstream exposing only unprefixed recall/retain works for discovery, call and response', async () => {
    server.behavior.mcpToolsCatalog = ['recall', 'retain']
    const provider = makeProvider()
    const mainScope = trusted()
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const mainNames = toolNames(await mainRelay.listTools())
    expect(mainNames).toEqual([
      'experience.decide',
      'experience.discard',
      'experience.getMode',
      'experience.list',
      'experience.promote',
      'recall',
      'retain'
    ])
    expect(mainNames.some((name) => name.startsWith('hindsight.'))).toBe(false)
    expect(mainNames).not.toContain('sync_retain')

    const recallRes = await mainRelay.callTool('recall', { query: 'topic' })
    const recallPayload = upstreamText(recallRes)
    expect(recallPayload).toMatchObject({ upstream: true, tool: 'recall' })
    const recallCall = server.mcpRequests.at(-1)
    expect(
      ((recallCall?.body as Record<string, unknown>)?.params as Record<string, unknown>)?.name
    ).toBe('recall')

    const workerScope = workerTrusted()
    const workerRelay = await createMockHostRelay(provider, workerScope)
    const workerNames = toolNames(await workerRelay.listTools())
    expect(workerNames).toEqual(['recall', 'retain'])
    const docId = docIdFor(workerScope, 'only-unprefixed-1')
    const retainRes = await workerRelay.callTool('retain', {
      content: `${TOPIC} JIA only unprefixed`,
      document_id: 'only-unprefixed-1'
    })
    expect(upstreamText(retainRes)).toMatchObject({ upstream: true, tool: 'retain' })
    const retainCall = server.mcpRequests.at(-1)
    expect(
      ((retainCall?.body as Record<string, unknown>)?.params as Record<string, unknown>)?.name
    ).toBe('retain')
    expect(storedDocument(server, bankFor(TARGET_BOT), docId)?.tags).toEqual(
      expect.arrayContaining(
        buildExperienceTags({
          ...ownershipOf(workerScope),
          bankId: bankFor(TARGET_BOT),
          scope: 'private'
        })
      )
    )
    for (const request of server.mcpRequests) {
      const body = request.body as Record<string, unknown>
      if (body.method === 'tools/call') {
        const toolName = (body.params as Record<string, unknown>)?.name
        expect(['recall', 'retain']).toContain(toolName)
      }
    }

    const optInProvider = makeProvider({
      relay: { allowSyncRetain: true }
    })
    const optInRelay = await createMockHostRelay(
      optInProvider,
      workerTrusted({ runId: 'R8', dispatchId: 'D8' })
    )
    expect(toolNames(await optInRelay.listTools())).toEqual(['recall', 'retain'])
  })

  it('S08-CALLABLE active Worker retain without afterTurn becomes a released main Bot candidate; forged/other dispatch/unauthorized stay out', async () => {
    const provider = makeProvider()
    const bank = bankFor(TARGET_BOT)
    const mainScope = trusted({ caller: { kind: 'bot', id: TARGET_BOT } })
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const workerScope = workerTrusted()
    const workerRelay = await createMockHostRelay(provider, workerScope)
    const afterTurnSpy = vi.spyOn(provider, 'afterTurn')

    const d2Doc = 'other-dispatch-doc'
    server.seedDocument(bank, {
      documentId: d2Doc,
      content: `${TOPIC} D2 other dispatch`,
      tags: [
        'scope:private',
        `provider:${DEFAULT_EXPERIENCE_PROVIDER_ID}`,
        `bot:${TARGET_BOT}`,
        `bank:${bank}`,
        `project:${PROJECT}`,
        `worktree:${WORKTREE}`,
        `run:${RUN}`,
        'dispatch:D2',
        'wip'
      ]
    })

    const docJia = docIdFor(workerScope, 'released-main-jia')
    const retainRes = await workerRelay.callTool('retain', {
      content: `${TOPIC} JIA released main path`,
      document_id: 'released-main-jia'
    })
    expect(upstreamText(retainRes)).toMatchObject({ upstream: true, tool: 'retain' })
    expect(afterTurnSpy).not.toHaveBeenCalled()
    expect(
      server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/memories'))
    ).toHaveLength(0)

    const listed = okPayload(await mainRelay.callTool('experience.list', {}))
    const items = listed.items as { documentId: string; ownership: Record<string, unknown> }[]
    expect(items.map((item) => item.documentId)).toEqual([docJia])
    expect(items[0]?.ownership).toMatchObject({
      providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
      botId: TARGET_BOT,
      bankId: bank,
      runId: RUN,
      dispatchId: DISPATCH
    })

    const mcpBeforeForged = server.mcpRequests.length
    const requestsBeforeForged = server.requests.length
    const forgedScope = await mainRelay.callTool(
      'experience.list',
      {},
      { scope: workerTrusted({ runId: 'R2', dispatchId: 'D2' }) }
    )
    expect(toolErrorCode(forgedScope)).toBe('INVALID_HOST_CONTEXT')
    const forgedMirror = await mainRelay.callTool(
      'experience.list',
      {},
      { headers: { [MOCK_MIRROR_HEADERS.dispatchId]: 'D2' } }
    )
    expect(toolErrorCode(forgedMirror)).toBe('INVALID_HOST_CONTEXT')
    expect(server.mcpRequests.length).toBe(mcpBeforeForged)
    expect(server.requests.length).toBe(requestsBeforeForged)

    const otherBotScope = trusted({ caller: { kind: 'bot', id: OTHER_BOT } })
    const otherBotRelay = await createMockHostRelay(provider, otherBotScope)
    expect(
      toolErrorCode(await otherBotRelay.callTool('experience.list', {}))
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(mcpBeforeForged)
    expect(server.requests.length).toBe(requestsBeforeForged)

    const userScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: USER_ACCEPT,
      permissions: { ...HOST_V1_USER_PERMISSIONS }
    })
    const userRelay = await createMockHostRelay(provider, userScope)
    expect(
      toolErrorCode(
        await userRelay.callTool('experience.decide', {
          documentId: docJia,
          decision: 'accept'
        })
      )
    ).toBe('DECIDER_UNAUTHORIZED')
    expect(
      toolErrorCode(
        await userRelay.callTool('retain', {
          content: `${TOPIC} JIA user-denied`
        })
      )
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(mcpBeforeForged)

    const accepted = okPayload(
      await mainRelay.callTool('experience.decide', {
        documentId: docJia,
        decision: 'accept'
      })
    )
    expect((accepted.item as Record<string, unknown>).decision).toBe('accepted')
    const promoted = okPayload(await mainRelay.callTool('experience.promote', {}))
    expect(promoted).toMatchObject({
      ok: true,
      hasFailures: false,
      allAcceptedPromoted: true
    })
    expect(
      (promoted.items as { documentId: string }[]).map((item) => item.documentId)
    ).toEqual([docJia])
    expect(storedDocument(server, bank, docJia)?.tags).not.toContain('wip')
    expect(storedDocument(server, bank, d2Doc)?.tags).toContain('wip')
    const afterList = okPayload(await mainRelay.callTool('experience.list', {}))
    expect(
      (afterList.items as { documentId: string }[]).map((item) => item.documentId)
    ).not.toContain(d2Doc)
    expect(
      (afterList.items as { documentId: string }[]).map((item) => item.documentId)
    ).not.toContain(docJia)

    const recalled = await provider.recall({
      ctx: historylessCtx(mainScope),
      query: TOPIC,
      maxItems: 20
    })
    const text = (recalled.items ?? []).map((item) => item.content).join('\n')
    expect(text).toContain(`${TOPIC} JIA`)
    expect(text).not.toContain(`${TOPIC} D2`)
    expect(
      server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/memories'))
    ).toHaveLength(0)
  })
})
