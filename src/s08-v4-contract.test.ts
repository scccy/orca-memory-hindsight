import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  experienceDocumentId,
  type ExperienceOwnershipContext
} from './experience-acceptance.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import { createMemoryOutboxStorage } from './hindsight-outbox-storage.js'
import type { MemoryScopeContext } from './memory-provider-spi.js'
import {
  createMockHostTrustedContext,
  HOST_V1_BOT_PERMISSIONS,
  type MockHostV1Context
} from './testing/mock-experience-host.js'
import {
  MockHostRelay,
  mockHostV1ToMemoryScopeContext,
  type MockMcpResponse
} from './testing/mock-host-relay.js'

const TARGET_BOT = 'bot-main'
const PROJECT = 'proj-alpha'
const WORKTREE = 'W1'
const ADMIN_TOKEN = 'admin-token-redacted'
const BOT_KEY = 'bot-key-secret-xyz'
const INTERNAL_SECRET = 'internal-header-secret-789'
const WORKER_CALLER: { kind: 'worker'; id: string } = {
  kind: 'worker',
  id: 'worker-codex-d1'
}
const RELAY_OPTIONS = {
  relayAuth: {
    bindSessionId: true,
    bindDispatchId: true
  }
} as const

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

function ownershipOf(
  scope: MockHostV1Context,
  providerId = DEFAULT_EXPERIENCE_PROVIDER_ID
): ExperienceOwnershipContext {
  return {
    providerId,
    targetBotId: scope.botId,
    ...(scope.projectKey !== undefined ? { projectKey: scope.projectKey } : {}),
    ...(scope.worktreeId !== undefined ? { worktreeId: scope.worktreeId } : {}),
    runId: scope.runId ?? 'R1',
    dispatchId: scope.dispatchId ?? 'D1'
  }
}

function toolNames(res: MockMcpResponse): string[] {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  const result = json.result as Record<string, unknown>
  const tools = Array.isArray(result?.tools) ? (result.tools as { name: string }[]) : []
  return tools.map((tool) => tool.name).sort()
}

function toolResult(res: MockMcpResponse): {
  payload: Record<string, unknown>
  isError: boolean
  contentText?: string
} {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  const content = Array.isArray(result.content) ? result.content : []
  const first = content[0] as Record<string, unknown> | undefined
  const contentText = first && typeof first.text === 'string' ? first.text : undefined
  const payload =
    (result.structuredContent as Record<string, unknown> | undefined) ??
    (contentText ? (JSON.parse(contentText) as Record<string, unknown>) : {})
  return { payload, isError: Boolean(result.isError), contentText }
}

function errorCode(res: MockMcpResponse): string {
  const { payload, isError } = toolResult(res)
  expect(payload.ok).toBe(false)
  expect(isError).toBe(true)
  return (payload.error as { code: string }).code
}

function okPayload(res: MockMcpResponse): Record<string, unknown> {
  const { payload, isError } = toolResult(res)
  expect(payload.ok).toBe(true)
  expect(isError).toBe(false)
  return payload
}

function memoryPostRequests(server: MockHindsightServer): number {
  return server.requests.filter(
    (request) => request.method === 'POST' && request.path.endsWith('/memories')
  ).length
}

describe('S08 host contract v4: stable config, MCP status/redaction, runtime whitelist, and write-path separation', () => {
  let server: MockHindsightServer
  let providers: HindsightMemoryProvider[]

  function makeProvider(
    options: {
      storage?: ReturnType<typeof createMemoryOutboxStorage>
      botConfig?: { memoryBankId?: string; botKey?: string }
      relayMcp?: boolean | Record<string, unknown>
      modeSwitch?: unknown
    } = {}
  ): HindsightMemoryProvider {
    const created = new HindsightMemoryProvider({
      adminConfig: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN },
      acceptanceStorage: options.storage ?? createMemoryOutboxStorage(),
      ...(options.botConfig ? { botConfig: options.botConfig } : {}),
      ...(options.modeSwitch !== undefined ? { modeSwitch: options.modeSwitch } : {}),
      relayMcp: (options.relayMcp ?? RELAY_OPTIONS) as never
    } as never)
    providers.push(created)
    return created
  }

  beforeEach(async () => {
    server = new MockHindsightServer()
    await server.start()
    providers = []
  })

  afterEach(async () => {
    for (const provider of providers) {
      await provider.closeExperienceMcpServer()
    }
    await server.stop()
  })

  it('S08-V4-S1 same-binding config resolution is stable across calls and tool invocations; explicit toolOperations is a runtime whitelist', async () => {
    const provider = makeProvider()
    const scope = trusted()
    const expectedOperations = [
      { name: 'experience.list', access: 'read', scope: 'botPrivate' },
      { name: 'experience.getMode', access: 'read', scope: 'botPrivate' },
      { name: 'experience.decide', access: 'write', scope: 'botPrivate' },
      { name: 'experience.promote', access: 'write', scope: 'botPrivate' },
      { name: 'experience.setMode', access: 'write', scope: 'botPrivate' },
      { name: 'hindsight.recall', access: 'read', scope: 'botPrivate' },
      { name: 'hindsight.retain', access: 'write', scope: 'botPrivate' }
    ]

    const config1 = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect(config1).not.toBeNull()
    expect(config1?.transport).toBe('http')
    expect(config1?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
    expect(config1?.headers?.authorization).toMatch(/^Bearer [A-Za-z0-9_-]{32,}$/)
    expect((config1 as Record<string, unknown>).toolOperations).toEqual(expectedOperations)

    const relay = new MockHostRelay(config1!, scope)
    const init = await relay.initialize()
    expect(init.status).toBe(200)
    const notification = await relay.sendNotification('notifications/initialized', {})
    expect(notification.status).toBe(202)
    expect(notification.text).toBe('')
    expect(toolNames(await relay.listTools())).toEqual(
      [
        'experience.list',
        'experience.getMode',
        'experience.decide',
        'experience.promote',
        'hindsight.recall',
        'hindsight.retain'
      ].sort()
    )
    expect(okPayload(await relay.callTool('experience.getMode', {})).mode).toBe('bot')
    await relay.callTool('hindsight.recall', { query: 'x' })

    const config2 = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect(config2).toEqual(config1)

    const rotated = await provider.rotateSessionMcpCredential(scope.sessionId)
    expect(rotated).not.toBeNull()
    expect(rotated?.headerValue).not.toBe(config1?.headers?.authorization)
    const config3 = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect(config3?.url).toBe(config1?.url)
    expect(config3?.headers?.authorization).toBe(rotated?.headerValue)
    expect((config3 as Record<string, unknown>).toolOperations).toEqual(expectedOperations)

    const emptyProvider = makeProvider({
      relayMcp: { ...RELAY_OPTIONS, toolOperations: [] }
    })
    const emptyConfig = await emptyProvider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect((emptyConfig as Record<string, unknown>).toolOperations).toEqual([])
    const emptyRelay = new MockHostRelay(emptyConfig!, scope)
    expect(toolNames(await emptyRelay.listTools())).toEqual([])
    const emptySpy = vi.spyOn(emptyProvider.experienceAcceptance, 'handleHostCall')
    const emptyBefore = server.requests.length + server.mcpRequests.length
    expect(errorCode(await emptyRelay.callTool('experience.list', {}))).toBe(
      'UNSUPPORTED_OPERATION'
    )
    expect(emptySpy).not.toHaveBeenCalled()
    expect(server.requests.length + server.mcpRequests.length).toBe(emptyBefore)

    const subsetProvider = makeProvider({
      relayMcp: {
        ...RELAY_OPTIONS,
        toolOperations: [
          { name: 'experience.list', access: 'read', scope: 'botPrivate' }
        ]
      }
    })
    const subsetConfig = await subsetProvider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect((subsetConfig as Record<string, unknown>).toolOperations).toEqual([
      { name: 'experience.list', access: 'read', scope: 'botPrivate' }
    ])
    const subsetRelay = new MockHostRelay(subsetConfig!, scope)
    expect(toolNames(await subsetRelay.listTools())).toEqual(['experience.list'])
    const subsetSpy = vi.spyOn(
      subsetProvider.experienceAcceptance,
      'handleHostCall'
    )
    const subsetBefore = server.requests.length + server.mcpRequests.length
    expect(errorCode(await subsetRelay.callTool('experience.getMode', {}))).toBe(
      'UNSUPPORTED_OPERATION'
    )
    expect(errorCode(await subsetRelay.callTool('hindsight.recall', { query: 'x' }))).toBe(
      'UNSUPPORTED_OPERATION'
    )
    expect(subsetSpy).not.toHaveBeenCalled()
    expect(server.requests.length + server.mcpRequests.length).toBe(subsetBefore)
  })

  it('S08-V4-S2 initialize/initialized statuses and proxy responses/errors never expose relay, admin, or bot secrets', async () => {
    let leakedRelayToken = ''
    let mode: 'success' | 'error' | 'httpfail' = 'success'
    let seenHeaders: Record<string, string> = {}
    const upstreamHeaders = {
      authorization: `Bearer ${ADMIN_TOKEN}`,
      'x-orca-bot-key': BOT_KEY,
      'x-internal-secret': INTERNAL_SECRET
    }
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      seenHeaders = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(
          ([key, value]) => [key.toLowerCase(), value]
        )
      )
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: unknown
        method?: string
      }
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                { name: 'hindsight.recall', inputSchema: { type: 'object' } },
                { name: 'hindsight.retain', inputSchema: { type: 'object' } }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (mode === 'success') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    leak: {
                      admin: ADMIN_TOKEN,
                      botKey: BOT_KEY,
                      internal: INTERNAL_SECRET,
                      authHeader: `Bearer ${ADMIN_TOKEN}`,
                      relay: leakedRelayToken
                    },
                    normal: 'normal-content-visible'
                  })
                }
              ]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (mode === 'error') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            error: {
              code: -32000,
              message: `upstream failure ${ADMIN_TOKEN} ${BOT_KEY} ${INTERNAL_SECRET} ${leakedRelayToken}`
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ detail: `unauthorized ${ADMIN_TOKEN}` }), {
        status: 401,
        headers: { 'content-type': 'application/json' }
      })
    })

    const provider = makeProvider({
      relayMcp: {
        ...RELAY_OPTIONS,
        upstreamMcp: {
          resolve: () => ({
            url: `${server.baseUrl}/mcp/fake/`,
            headers: upstreamHeaders
          }),
          fetchImpl: fetchImpl as unknown as typeof fetch
        }
      }
    })
    const scope = trusted()
    const config = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    const relayAuth = config?.headers?.authorization ?? ''
    leakedRelayToken = relayAuth.replace(/^Bearer\s+/i, '')
    expect(leakedRelayToken.length).toBeGreaterThan(20)
    const relay = new MockHostRelay(config!, scope)

    const init = await relay.initialize()
    expect(init.status).toBe(200)
    const notification = await relay.sendNotification('notifications/initialized', {})
    expect(notification.status).toBe(202)
    expect(notification.text).toBe('')

    const secrets = [ADMIN_TOKEN, BOT_KEY, INTERNAL_SECRET, leakedRelayToken]
    const assertNoSecrets = (res: MockMcpResponse): void => {
      for (const secret of secrets) {
        expect(res.text).not.toContain(secret)
      }
      expect(res.text).not.toContain(`Bearer ${ADMIN_TOKEN}`)
    }

    mode = 'success'
    const success = await relay.callTool('hindsight.recall', { query: 'x' })
    expect(success.status).toBe(200)
    expect(success.text).toContain('normal-content-visible')
    assertNoSecrets(success)
    expect(seenHeaders.authorization).toBe(`Bearer ${ADMIN_TOKEN}`)
    expect(seenHeaders['x-orca-bot-key']).toBe(BOT_KEY)
    expect(seenHeaders['x-internal-secret']).toBe(INTERNAL_SECRET)
    expect(JSON.stringify(seenHeaders)).not.toContain(leakedRelayToken)

    mode = 'error'
    const upstreamError = await relay.callTool('hindsight.recall', { query: 'x' })
    expect(upstreamError.status).toBe(200)
    assertNoSecrets(upstreamError)

    mode = 'httpfail'
    const upstreamHttpError = await relay.callTool('hindsight.recall', { query: 'x' })
    expect(upstreamHttpError.status).toBe(200)
    assertNoSecrets(upstreamHttpError)
    expect(upstreamHttpError.text).toContain('HTTP 401')
  })

  it('S08-V4-S3 write-path separation: native migration write stays legacy, dispatch afterTurn fixes ownership with auth.botConfig, manual recall never auto-writes', async () => {
    const provider = makeProvider()
    const migrationCtx: MemoryScopeContext = {
      botId: TARGET_BOT,
      botName: 'Bot Main',
      actorId: 'legacy-actor',
      projectKey: PROJECT,
      projectName: 'Project Alpha',
      repoRoot: '/tmp/project-alpha',
      sessionId: 'migration-session',
      lineageRootId: 'migration-session',
      sessionRole: 'tidy-up',
      permissions: {
        botPrivate: 'rw',
        botProject: 'rw',
        projectShared: 'none',
        sessionScratch: 'none'
      }
    }
    const migration = await provider.write({
      ctx: migrationCtx,
      content: 'S08-V4-MIGRATION-MARKER native migration note',
      title: 'Migration Note'
    })
    expect(migration.ok).toBe(true)
    const migrationId = migration.id ?? ''
    const defaultBank = `orca::bot::${TARGET_BOT}`
    const migrationMemory = server.banks
      .get(defaultBank)
      ?.memories.find((memory) => memory.documentId === migrationId)
    expect(migrationMemory).toBeDefined()
    expect(migrationId.startsWith('note::')).toBe(true)
    expect(migrationMemory!.tags).toEqual(['scope:private', `project:${PROJECT}`])
    expect(migrationMemory!.metadata.providerId).toBeUndefined()
    expect(migrationMemory!.metadata.bankId).toBeUndefined()
    expect(migrationMemory!.metadata.runId).toBeUndefined()
    expect(migrationMemory!.metadata.dispatchId).toBeUndefined()

    const relay = new MockHostRelay(
      (await provider.getSessionMcpConfig(
        mockHostV1ToMemoryScopeContext(trusted())
      ))!,
      trusted()
    )
    const listed = okPayload(await relay.callTool('experience.list', {}))
    expect(
      (listed.items as { documentId: string }[]).map((item) => item.documentId)
    ).not.toContain(migrationId)

    const dispatchScope = trusted({
      caller: WORKER_CALLER,
      sessionId: 'worker-session-custom',
      sessionRole: 'worker-dispatch',
      runId: 'R9',
      dispatchId: 'D9'
    })
    const dispatchCtx = mockHostV1ToMemoryScopeContext(dispatchScope)
    const customBank = 'bank-auth-custom'
    await provider.afterTurn({
      ctx: dispatchCtx,
      turnId: 'turn-v4',
      messages: [{ role: 'user', text: 'S08-V4-AFTERTURN-MARKER dispatch retain' }],
      outcome: 'success',
      auth: { botConfig: { memoryBankId: customBank } }
    })
    const customMemories = server.banks.get(customBank)?.memories ?? []
    const afterTurnMemory = customMemories.find((memory) =>
      memory.content.includes('S08-V4-AFTERTURN-MARKER')
    )
    expect(afterTurnMemory).toBeDefined()
    expect(afterTurnMemory!.documentId).toBe(
      experienceDocumentId(ownershipOf(dispatchScope), 'turn::worker-session-custom::turn-v4')
    )
    expect(afterTurnMemory!.tags).toEqual(
      expect.arrayContaining([
        'wip',
        'scope:private',
        `provider:${DEFAULT_EXPERIENCE_PROVIDER_ID}`,
        `bot:${TARGET_BOT}`,
        `bank:${customBank}`,
        `project:${PROJECT}`,
        `worktree:${WORKTREE}`,
        'run:R9',
        'dispatch:D9'
      ])
    )
    expect(afterTurnMemory!.metadata).toMatchObject({
      source: 'orca',
      providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
      botId: TARGET_BOT,
      bankId: customBank,
      scope: 'private',
      runId: 'R9',
      dispatchId: 'D9',
      worktreeId: WORKTREE
    })
    expect(
      (server.banks.get(defaultBank)?.memories ?? []).some((memory) =>
        memory.content.includes('S08-V4-AFTERTURN-MARKER')
      )
    ).toBe(false)

    const humanCtx = mockHostV1ToMemoryScopeContext(
      createMockHostTrustedContext({
        botId: TARGET_BOT,
        caller: { kind: 'user', id: 'user-accept' },
        sessionId: 'user-accept-home',
        permissions: { ...HOST_V1_BOT_PERMISSIONS }
      })
    )
    const postsBefore = memoryPostRequests(server)
    await provider.recall({ ctx: humanCtx, query: 'S08-V4' })
    expect(memoryPostRequests(server)).toBe(postsBefore)
  })
})
