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
  DEFAULT_RELAY_AUTH_HEADER,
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
  MockHostRelay,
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
const TOPIC = 'S08-ACTIVE-TOPIC'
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

function storedMemories(
  server: MockHindsightServer,
  bankId: string
): { documentId: string; content: string; tags: string[]; metadata: Record<string, string> }[] {
  const bank = server.banks.get(bankId)
  return [...(bank?.memories ?? []), ...(bank?.pendingMemories ?? [])]
}

function findDocument(server: MockHindsightServer, bankId: string, documentId: string) {
  return storedMemories(server, bankId).find((m) => m.documentId === documentId)
}

function storedMarkers(server: MockHindsightServer, bankId: string): string[] {
  return storedMemories(server, bankId)
    .flatMap((m) => ['JIA', 'YI', 'BING', 'OLD', 'LEGACY'].filter((marker) => m.content.includes(`${TOPIC} ${marker}`)))
    .sort()
}

function upstreamText(res: MockMcpResponse): Record<string, unknown> {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  expect(result?.isError).not.toBe(true)
  const content = Array.isArray(result?.content) ? result.content : []
  const first = content[0] as Record<string, unknown> | undefined
  expect(typeof first?.text).toBe('string')
  return JSON.parse(String(first?.text)) as Record<string, unknown>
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

function okPayload(res: MockMcpResponse): Record<string, unknown> {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  expect(result?.isError).toBe(false)
  const content = Array.isArray(result?.content) ? result.content : []
  const first = content[0] as Record<string, unknown> | undefined
  const payload =
    (result?.structuredContent as Record<string, unknown> | undefined) ??
    (first && typeof first.text === 'string'
      ? (JSON.parse(first.text) as Record<string, unknown>)
      : {})
  expect(payload.ok).toBe(true)
  return payload
}

function historylessCtx(scope: MockHostV1Context): MemoryScopeContext {
  const base = mockHostV1ToMemoryScopeContext(scope)
  return {
    ...base,
    sessionId: 'historyless-active-write-session',
    lineageRootId: 'historyless-active-write-session',
    sessionRole: 'bot-chat'
  }
}

function baselineHistorylessCtx(): MemoryScopeContext {
  return historylessCtx(
    trusted({ runId: null, dispatchId: null, isMainWorktree: true })
  )
}

function patchRequests(server: MockHindsightServer) {
  return server.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/documents/'))
}

function knowledgeBankRequests(server: MockHindsightServer) {
  return server.requests.filter((r) => r.path.startsWith('/v1/default/knowledge-banks'))
}

function knowledgeSnapshot(server: MockHindsightServer): string {
  return JSON.stringify({
    knowledgeBanks: [...server.knowledgeBanks.entries()],
    bankLinks: [...server.banks.entries()].map(([id, state]) => [id, state.knowledgeBanks])
  })
}

function recallMarkers(result: { items?: { content: string }[] }): string[] {
  const text = (result.items ?? []).map((item) => item.content).join('\n')
  return ['JIA', 'YI', 'BING', 'OLD', 'LEGACY']
    .filter((marker) => text.includes(`${TOPIC} ${marker}`))
    .sort()
}

describe('S08 active MCP write: real Hindsight tool names and owned pending candidates', () => {
  let server: MockHindsightServer
  let storage: ReturnType<typeof createMemoryOutboxStorage>
  let provider: HindsightMemoryProvider
  let providers: HindsightMemoryProvider[]

  function makeProvider(
    options: {
      storage?: HindsightOutboxStorage
    } = {}
  ): HindsightMemoryProvider {
    const created = new HindsightMemoryProvider({
      adminConfig: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN },
      acceptanceStorage: options.storage ?? storage,
      relayMcp: RELAY_OPTIONS as never
    })
    providers.push(created)
    return created
  }

  beforeEach(async () => {
    server = new MockHindsightServer()
    await server.start()
    storage = createMemoryOutboxStorage()
    providers = []
    provider = makeProvider()
  })

  afterEach(async () => {
    for (const p of providers) {
      await p.closeExperienceMcpServer()
    }
    await server.stop()
  })

  it('S08-ACTIVE-WRITE real unprefixed tool catalog and default callable table replace provisional prefixed names', () => {
    const catalog = [...HINDSIGHT_SINGLE_BANK_TOOL_NAMES]
    expect(catalog).toHaveLength(37)
    expect(catalog.sort()).toEqual(Object.keys(EXPECTED_HINDSIGHT_TOOL_ACCESS).sort())
    for (const name of catalog) {
      expect(name.startsWith('hindsight.')).toBe(false)
    }
    const hindsightOps = DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS.map((operation) => ({
      ...operation
    }))
    expect(hindsightOps).toHaveLength(2)
    for (const operation of hindsightOps) {
      expect(operation.name.startsWith('hindsight.')).toBe(false)
      expect(operation.scope).toBe('botPrivate')
      expect(operation.access).toBe(EXPECTED_HINDSIGHT_TOOL_ACCESS[operation.name])
    }
    expect(hindsightOps).toEqual([
      { name: 'recall', access: 'read', scope: 'botPrivate' },
      { name: 'retain', access: 'write', scope: 'botPrivate' }
    ])
    expect(DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS).toHaveLength(8)
    for (const operation of DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS) {
      expect(operation.name.startsWith('hindsight.')).toBe(false)
    }
    expect(DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS).toEqual(
      expect.arrayContaining([
        { name: 'recall', access: 'read', scope: 'botPrivate' },
        { name: 'retain', access: 'write', scope: 'botPrivate' },
        { name: 'experience.list', access: 'read', scope: 'botPrivate' },
        { name: 'experience.getMode', access: 'read', scope: 'botPrivate' },
        { name: 'experience.decide', access: 'write', scope: 'botPrivate' },
        { name: 'experience.promote', access: 'write', scope: 'botPrivate' },
        { name: 'experience.discard', access: 'write', scope: 'botPrivate' },
        { name: 'experience.setMode', access: 'write', scope: 'botPrivate' }
      ])
    )
    const defaultNames = DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS.map(
      (operation) => operation.name
    )
    for (const forbidden of [
      'sync_retain',
      'reflect',
      'list_documents',
      'update_memory',
      'invalidate_memory',
      'delete_bank',
      'clear_memories'
    ]) {
      expect(defaultNames).not.toContain(forbidden)
    }
  })

  it('S08-ACTIVE-WRITE relay tools/call retain (explicit and generated ID) creates original-dispatch candidates that follow list/decide/promote/recall rules', async () => {
    const bank = bankFor(TARGET_BOT)
    const mainScope = trusted()
    const workerScope = workerTrusted()
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const workerRelay = await createMockHostRelay(provider, workerScope)
    const config = await provider.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(mainScope))
    expect(config?.headers?.authorization).toMatch(/^Bearer /)
    const configOperationNames = (
      (config as Record<string, unknown>).toolOperations as { name: string }[]
    ).map((operation) => operation.name)
    expect(configOperationNames).toEqual(expect.arrayContaining(['recall', 'retain']))
    expect(configOperationNames).not.toContain('sync_retain')
    expect(JSON.stringify(config)).not.toContain('hindsight.')

    // Seed unrelated old-dispatch and legacy documents for candidate-isolation checks.
    const oldDoc = 'old-run-doc'
    server.seedDocument(bank, {
      documentId: oldDoc,
      content: `${TOPIC} OLD old dispatch`,
      tags: [
        'scope:private',
        `project:${PROJECT}`,
        `worktree:${WORKTREE}`,
        'run:R0',
        'dispatch:D0',
        'wip'
      ]
    })
    const legacyScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: null,
      runId: null,
      dispatchId: null
    })
    const legacyRelay = await createMockHostRelay(provider, legacyScope)
    const legacyRes = await legacyRelay.callTool('retain', {
      content: `${TOPIC} LEGACY legacy unowned write`,
      tags: ['legacy:tag'],
      metadata: { legacy: 'yes' },
      document_id: 'legacy-doc'
    })
    expect(upstreamText(legacyRes)).toMatchObject({ upstream: true, tool: 'retain' })
    const legacyCall = server.mcpRequests[server.mcpRequests.length - 1]
    const legacyArgs = ((legacyCall.body as Record<string, unknown>).params as Record<string, unknown>)
      .arguments as Record<string, unknown>
    expect(legacyArgs).toEqual({
      content: `${TOPIC} LEGACY legacy unowned write`,
      tags: ['legacy:tag'],
      metadata: { legacy: 'yes' },
      document_id: 'legacy-doc'
    })
    const legacyStored = findDocument(server, bank, 'legacy-doc')
    expect(legacyStored?.tags).toEqual(['legacy:tag'])

    const knowledgeBefore = knowledgeSnapshot(server)
    const postMemoriesBefore = server.requests.filter(
      (r) => r.method === 'POST' && r.path.endsWith('/memories')
    ).length

    // 1) Active MCP retain by an authorized Worker with trusted D1 scope.
    const doc1 = docIdFor(workerScope, 'active-retain-1')
    const retainRes = await workerRelay.callTool('retain', {
      content: `${TOPIC} JIA active retain content`,
      context: 'review-topic',
      tags: ['custom:keep', 'wip', 'provider:spoofed', 'run:R9'],
      metadata: { custom: 'yes', providerId: 'spoofed', runId: 'R9' },
      document_id: 'active-retain-1'
    })
    const retainPayload = upstreamText(retainRes)
    expect(retainPayload).toMatchObject({ upstream: true, tool: 'retain' })
    const retainCall = server.mcpRequests[server.mcpRequests.length - 1]
    expect(retainCall.path).toBe(`/mcp/${encodeURIComponent(bank)}/`)
    expect(retainCall.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`)
    expect(JSON.stringify(retainCall.headers)).not.toContain(
      mainRelay.config.headers?.authorization?.slice('Bearer '.length) ?? 'unused-token'
    )
    expect(retainCall.headers['x-orca-memory-scope']).toBeUndefined()
    const retainBody = retainCall.body as Record<string, unknown>
    const retainParams = retainBody.params as Record<string, unknown>
    expect(retainParams.name).toBe('retain')
    const retainArgs = retainParams.arguments as Record<string, unknown>
    const expectedOwnershipTags = buildExperienceTags({
      ...ownershipOf(workerScope),
      bankId: bank,
      scope: 'private'
    })
    const injectedTags = retainArgs.tags as string[]
    expect(retainArgs.content).toBe(`${TOPIC} JIA active retain content`)
    expect(retainArgs.context).toBe('review-topic')
    expect(injectedTags).toContain('custom:keep')
    for (const tag of expectedOwnershipTags) {
      expect(injectedTags).toContain(tag)
    }
    expect(injectedTags).not.toContain('provider:spoofed')
    expect(injectedTags).not.toContain('run:R9')
    expect(retainArgs.document_id).toBe(doc1)
    expect(retainArgs.metadata).toMatchObject({
      source: 'orca',
      botId: TARGET_BOT,
      providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
      bankId: bank,
      scope: 'private',
      projectKey: PROJECT,
      worktreeId: WORKTREE,
      runId: RUN,
      dispatchId: DISPATCH,
      custom: 'yes'
    })
    const storedJia = findDocument(server, bank, doc1)
    expect(storedJia?.content).toBe(`${TOPIC} JIA active retain content`)
    expect(storedJia?.tags).toEqual(expect.arrayContaining(expectedOwnershipTags))
    expect(storedJia?.metadata.providerId).toBe(DEFAULT_EXPERIENCE_PROVIDER_ID)
    expect(storedJia?.metadata.runId).toBe(RUN)
    expect(storedJia?.metadata.dispatchId).toBe(DISPATCH)

    // 2) Second active MCP retain that will be rejected.
    const doc2 = docIdFor(workerScope, 'active-retain-2')
    await workerRelay.callTool('retain', {
      content: `${TOPIC} YI active retain rejected`,
      document_id: 'active-retain-2'
    })
    expect(findDocument(server, bank, doc2)?.tags).toEqual(
      expect.arrayContaining(expectedOwnershipTags)
    )

    // 3) retain without document_id gets a generated independent experience:: ID.
    const generatedRes = await workerRelay.callTool('retain', {
      content: `${TOPIC} BING active generated-id retain`
    })
    expect(upstreamText(generatedRes)).toMatchObject({
      upstream: true,
      tool: 'retain'
    })
    const bingStored = storedMemories(server, bank).find((m) =>
      m.content.includes(`${TOPIC} BING`)
    )
    expect(bingStored).toBeDefined()
    const doc3 = bingStored!.documentId
    expect(doc3).toMatch(
      /^experience::hindsight::bot-main::proj-alpha::W1::R1::D1::[A-Za-z0-9-]+$/
    )
    expect(bingStored!.tags).toEqual(expect.arrayContaining(expectedOwnershipTags))
    expect(bingStored!.metadata.providerId).toBe(DEFAULT_EXPERIENCE_PROVIDER_ID)

    const listed = okPayload(await mainRelay.callTool('experience.list', {}))
    const items = listed.items as {
      documentId: string
      writeStatus: string
      decision: string
      promotion: string
      ownership: Record<string, unknown>
    }[]
    const candidateIds = items.map((item) => item.documentId)
    expect(candidateIds).toEqual(expect.arrayContaining([doc1, doc2, doc3]))
    expect(candidateIds).toHaveLength(3)
    expect(candidateIds).not.toContain(oldDoc)
    expect(candidateIds).not.toContain('legacy-doc')
    for (const item of items) {
      expect(item.writeStatus).toBe('complete')
      expect(item.ownership).toMatchObject({
        providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
        botId: TARGET_BOT,
        bankId: bank,
        scope: 'private',
        projectKey: PROJECT,
        worktreeId: WORKTREE,
        runId: RUN,
        dispatchId: DISPATCH
      })
    }

    expect(
      (
        okPayload(
          await mainRelay.callTool('experience.decide', {
            documentId: doc1,
            decision: 'accept'
          })
        ).item as Record<string, unknown>
      ).decision
    ).toBe('accepted')
    expect(
      (
        okPayload(
          await mainRelay.callTool('experience.decide', {
            documentId: doc2,
            decision: 'reject'
          })
        ).item as Record<string, unknown>
      ).decision
    ).toBe('rejected')

    const promoted = okPayload(await mainRelay.callTool('experience.promote', {}))
    expect(promoted).toMatchObject({
      ok: true,
      hasFailures: false,
      allAcceptedPromoted: true
    })
    expect(
      (promoted.items as { documentId: string }[]).map((item) => item.documentId)
    ).toEqual([doc1])
    const patchAfter = patchRequests(server).at(-1)
    expect(patchAfter?.path).toBe(
      `/v1/default/banks/${encodeURIComponent(bank)}/documents/${encodeURIComponent(doc1)}`
    )
    expect((patchAfter?.body as Record<string, unknown>).remove_tags).toEqual([
      'wip',
      `run:${RUN}`,
      `worktree:${WORKTREE}:${RUN}`,
      `worktree:${WORKTREE}`
    ])
    expect((patchAfter?.body as Record<string, unknown>).add_tags).toEqual([
      `project:${PROJECT}`
    ])
    expect((patchAfter?.body as Record<string, unknown>).observation_scopes).toEqual([
      [`project:${PROJECT}`]
    ])
    const promotedTags = findDocument(server, bank, doc1)?.tags ?? []
    expect(promotedTags).not.toContain('wip')
    expect(promotedTags).not.toContain(`run:${RUN}`)
    expect(promotedTags).not.toContain(`worktree:${WORKTREE}`)
    expect(promotedTags).toEqual(
      expect.arrayContaining([
        'scope:private',
        `provider:${DEFAULT_EXPERIENCE_PROVIDER_ID}`,
        `bot:${TARGET_BOT}`,
        `bank:${bank}`,
        `project:${PROJECT}`,
        `dispatch:${DISPATCH}`
      ])
    )
    expect(findDocument(server, bank, doc2)?.tags).toContain('wip')
    expect(findDocument(server, bank, doc3)?.tags).toContain('wip')
    expect(findDocument(server, bank, oldDoc)?.tags).toContain('wip')

    const recalled = await provider.recall({
      ctx: baselineHistorylessCtx(),
      query: TOPIC,
      maxItems: 20
    })
    expect(recallMarkers(recalled)).toEqual(['JIA'])
    expect(storedMarkers(server, bank)).toEqual(['BING', 'JIA', 'LEGACY', 'OLD', 'YI'])

    expect(knowledgeBankRequests(server)).toEqual([])
    expect(knowledgeSnapshot(server)).toBe(knowledgeBefore)
    expect(
      server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/memories')).length
    ).toBe(postMemoriesBefore)
    expect(JSON.stringify(config)).not.toContain(ADMIN_TOKEN)
    expect(server.mcpRequests.some((r) => r.path.includes('knowledge-banks'))).toBe(false)
  })

  it('S08-ACTIVE-WRITE missing or untrusted context, wrong permissions, spoofed names, and other dispatch/run never forward or write', async () => {
    const bank = bankFor(TARGET_BOT)
    const mainScope = trusted()
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const workerScope = workerTrusted()
    const workerRelay = await createMockHostRelay(provider, workerScope)
    const docsBefore = storedMemories(server, bank).length
    const mcpBefore = server.mcpRequests.length
    const requestsBefore = server.requests.length

    // Provisional prefixed names are not part of the whitelist and never reach upstream.
    const spied = vi.spyOn(provider.experienceAcceptance, 'handleHostCall')
    for (const provisional of ['hindsight.recall', 'hindsight.retain']) {
      const res = await mainRelay.callTool(provisional, { content: 'x', query: 'x' })
      expect(toolErrorCode(res)).toBe('UNSUPPORTED_OPERATION')
    }
    expect(spied).not.toHaveBeenCalled()
    expect(server.mcpRequests.length).toBe(mcpBefore)
    expect(server.requests.length).toBe(requestsBefore)
    expect(storedMemories(server, bank).length).toBe(docsBefore)

    // Missing caller while dispatch fields are present -> rejected, no forwarding/writes.
    const missingCallerScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: null
    })
    const missingCallerRelay = await createMockHostRelay(provider, missingCallerScope)
    const missingCallerRes = await missingCallerRelay.callTool('retain', {
      content: `${TOPIC} JIA should-not-write`
    })
    expect(toolErrorCode(missingCallerRes)).toBe('INVALID_HOST_CONTEXT')
    expect(server.mcpRequests.length).toBe(mcpBefore)
    expect(server.requests.length).toBe(requestsBefore)
    expect(storedMemories(server, bank).length).toBe(docsBefore)

    // Partial dispatch fields -> rejected.
    const partialDispatchScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: WORKER_CALLER,
      permissions: { ...HOST_V1_BOT_PERMISSIONS },
      dispatchId: null
    })
    const partialRelay = await createMockHostRelay(provider, partialDispatchScope)
    const partialRes = await partialRelay.callTool('retain', {
      content: `${TOPIC} JIA partial-dispatch`
    })
    expect(toolErrorCode(partialRes)).toBe('INVALID_HOST_CONTEXT')
    expect(server.mcpRequests.length).toBe(mcpBefore)
    expect(server.requests.length).toBe(requestsBefore)

    // Authenticated user cannot use generic upstream write tools by default.
    const userScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: USER_ACCEPT,
      permissions: { ...HOST_V1_USER_PERMISSIONS }
    })
    const userRelay = await createMockHostRelay(provider, userScope)
    const userRes = await userRelay.callTool('retain', {
      content: `${TOPIC} JIA user-denied`
    })
    expect(toolErrorCode(userRes)).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(mcpBefore)

    // Read-only permission cannot write retain but can read recall; sync_retain
    // is not in the default callable table at all.
    const readOnlyScope = trusted({
      permissions: {
        botPrivate: 'ro',
        botProject: 'none',
        projectShared: 'none',
        sessionScratch: 'none'
      }
    })
    const readOnlyRelay = await createMockHostRelay(provider, readOnlyScope)
    let readOnlyMcpBefore = server.mcpRequests.length
    expect(
      toolErrorCode(
        await readOnlyRelay.callTool('retain', { content: `${TOPIC} JIA readonly` })
      )
    ).toBe('PERMISSION_DENIED')
    expect(
      toolErrorCode(
        await readOnlyRelay.callTool('sync_retain', { content: `${TOPIC} JIA readonly sync` })
      )
    ).toBe('UNSUPPORTED_OPERATION')
    expect(server.mcpRequests.length).toBe(readOnlyMcpBefore)
    await readOnlyRelay.callTool('recall', { query: 'x' })
    expect(server.mcpRequests.length).toBe(readOnlyMcpBefore + 1)

    // Other Bot caller cannot write through the main Bot's bank.
    const otherBotScope = trusted({ caller: { kind: 'bot', id: OTHER_BOT } })
    const otherBotRelay = await createMockHostRelay(provider, otherBotScope)
    const otherBotMcpBefore = server.mcpRequests.length
    expect(
      toolErrorCode(await otherBotRelay.callTool('retain', { content: `${TOPIC} JIA other-bot` }))
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(otherBotMcpBefore)

    // Altering scope to another run/dispatch with the same relay credential is rejected.
    const alteredScope = workerTrusted({ runId: 'R2', dispatchId: 'D2' })
    const alteredMcpBefore = server.mcpRequests.length
    const alteredRes = await workerRelay.callTool(
      'retain',
      { content: `${TOPIC} JIA other-dispatch` },
      { scope: alteredScope }
    )
    expect(toolErrorCode(alteredRes)).toBe('INVALID_HOST_CONTEXT')
    expect(server.mcpRequests.length).toBe(alteredMcpBefore)

    // Direct HTTP without relay credential is rejected before any scope parsing/forwarding.
    const direct = await fetch(workerRelay.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orca-memory-scope': JSON.stringify(workerScope)
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'retain', arguments: { content: `${TOPIC} JIA direct` } }
      })
    })
    expect([401, 403]).toContain(direct.status)
    expect(server.mcpRequests.length).toBe(alteredMcpBefore)
    expect(server.requests.length).toBe(requestsBefore)
    expect(storedMemories(server, bank).length).toBe(docsBefore)

    // Real default callable names remain available (recall/retain); sync_retain,
    // management tools and provisional prefixed names do not list.
    const config = await provider.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(mainScope))
    expect(config?.headers?.authorization).toMatch(/^Bearer /)
    const listedNames = (
      (
        (await mainRelay.listTools()).json as Record<string, unknown>
      ).result as Record<string, unknown>
    ).tools as { name: string }[]
    const names = listedNames.map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['recall', 'retain']))
    expect(names).not.toContain('sync_retain')
    expect(names).not.toContain('delete_bank')
    expect(names.some((name) => name.startsWith('hindsight.'))).toBe(false)
    expect(DEFAULT_RELAY_AUTH_HEADER).toBe('authorization')
    expect(spied).not.toHaveBeenCalled()
  })

  it('S08-ACTIVE-WRITE partial promotion failure and retry on active-written candidates stays idempotent and recall contains only accepted items', async () => {
    const bank = bankFor(TARGET_BOT)
    const mainScope = trusted()
    const workerScope = workerTrusted()
    const mainRelay = await createMockHostRelay(provider, mainScope)
    const workerRelay = await createMockHostRelay(provider, workerScope)

    const docA = docIdFor(workerScope, 'active-partial-a')
    const docB = docIdFor(workerScope, 'active-partial-b')
    await workerRelay.callTool('retain', {
      content: `${TOPIC} JIA active partial accepted`,
      document_id: 'active-partial-a'
    })
    await workerRelay.callTool('retain', {
      content: `${TOPIC} YI active partial accepted`,
      document_id: 'active-partial-b'
    })
    const acceptedIds = [docA, docB]
    for (const documentId of acceptedIds) {
      okPayload(
        await mainRelay.callTool('experience.decide', { documentId, decision: 'accept' })
      )
    }
    server.behavior.failDocumentTagPatchForDocIds.add(docB)
    const firstPromote = okPayload(await mainRelay.callTool('experience.promote', {}))
    expect(firstPromote.hasFailures).toBe(true)
    expect(firstPromote.allAcceptedPromoted).toBe(false)
    const firstItems = firstPromote.items as { documentId: string; promotion: string }[]
    expect(firstItems.find((i) => i.documentId === docA)?.promotion).toBe('promoted')
    expect(firstItems.find((i) => i.documentId === docB)?.promotion).toBe('failed')
    expect(findDocument(server, bank, docA)?.tags).not.toContain('wip')
    expect(findDocument(server, bank, docB)?.tags).toContain('wip')
    expect(recallMarkers(await provider.recall({ ctx: baselineHistorylessCtx(), query: TOPIC }))).toEqual([
      'JIA'
    ])
    expect((await mainRelay.callTool('experience.list', {})).status).toBe(200)
    const listAfterFail = okPayload(await mainRelay.callTool('experience.list', {}))
    const listItems = listAfterFail.items as { documentId: string; decision: string; promotion: string }[]
    expect(
      listItems.find((item) => item.documentId === docB)
    ).toMatchObject({ decision: 'accepted', promotion: 'failed' })

    server.behavior.failDocumentTagPatchForDocIds.delete(docB)
    const patchesBeforeRetry = patchRequests(server).length
    const retry = okPayload(await mainRelay.callTool('experience.promote', {}))
    expect(retry).toMatchObject({ ok: true, hasFailures: false, allAcceptedPromoted: true })
    expect(
      (retry.items as { documentId: string }[]).map((item) => item.documentId)
    ).toEqual(acceptedIds)
    expect(patchRequests(server).length).toBe(patchesBeforeRetry + 1)
    expect(findDocument(server, bank, docB)?.tags).not.toContain('wip')
    expect(recallMarkers(await provider.recall({ ctx: baselineHistorylessCtx(), query: TOPIC }))).toEqual([
      'JIA',
      'YI'
    ])

    const patchesAfterRetry = patchRequests(server).length
    const docsAfterRetry = storedMemories(server, bank).length
    const secondPromote = okPayload(await mainRelay.callTool('experience.promote', {}))
    expect(secondPromote).toMatchObject({ hasFailures: false, allAcceptedPromoted: true })
    expect(
      (secondPromote.items as { documentId: string }[]).map((item) => item.documentId)
    ).toEqual(acceptedIds)
    expect(patchRequests(server).length).toBe(patchesAfterRetry)
    expect(storedMemories(server, bank).length).toBe(docsAfterRetry)
    expect(
      recallMarkers(await provider.recall({ ctx: baselineHistorylessCtx(), query: TOPIC }))
    ).toEqual(['JIA', 'YI'])
  })
})
