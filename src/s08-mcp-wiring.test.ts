import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import { projectKnowledgeBankId } from './bank-scope.js'
import {
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  buildExperienceTags,
  experienceDocumentId,
  type ExperienceModeSwitchPolicy,
  type ExperienceOwnershipContext
} from './experience-acceptance.js'
import {
  DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS,
  DEFAULT_RELAY_AUTH_HEADER,
  EXPERIENCE_MCP_TOOL_NAMES,
  SUPPORTED_MCP_PROTOCOL_VERSIONS
} from './experience-mcp-server.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import { createMemoryOutboxStorage } from './hindsight-outbox-storage.js'
import type { HindsightOutboxStorage } from './hindsight-turn-outbox.js'
import type { MemoryProviderResolvedAuth } from './memory-provider-spi.js'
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
import {
  createPluginWorkerApiTables,
  createPluginWorkerOrcaApi
} from './testing/plugin-worker-host.js'
import activateWorker, { deactivate, getActiveProvider } from './worker.js'

const TARGET_BOT = 'bot-main'
const OTHER_BOT = 'bot-other'
const PROJECT = 'proj-alpha'
const WORKTREE = 'W1'
const RUN = 'R1'
const DISPATCH = 'D1'
const USER_ACCEPT: { kind: 'user'; id: string } = { kind: 'user', id: 'user-accept' }
const WORKER_CALLER: { kind: 'worker'; id: string } = {
  kind: 'worker',
  id: 'worker-codex-d1'
}
const TOPIC = 'S08-MCP-TOPIC'
const ADMIN_TOKEN = 'admin-token-redacted'
const RELAY_OPTIONS = {
  relayAuth: {
    headerName: DEFAULT_RELAY_AUTH_HEADER,
    bindSessionId: true,
    bindDispatchId: true
  }
} as const
const OLD_TOOL_NAMES = DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS.map((operation) => operation.name)

function bankFor(botId: string): string {
  return `orca::bot::${botId}`
}

function trusted(overrides: Parameters<typeof createMockHostTrustedContext>[0] = {}): MockHostV1Context {
  return createMockHostTrustedContext({
    botId: TARGET_BOT,
    caller: { kind: 'bot', id: TARGET_BOT },
    permissions: { ...HOST_V1_BOT_PERMISSIONS },
    ...overrides
  })
}

function userTrusted(
  overrides: Parameters<typeof createMockHostTrustedContext>[0] = {}
): MockHostV1Context {
  return createMockHostTrustedContext({
    botId: TARGET_BOT,
    caller: USER_ACCEPT,
    permissions: { ...HOST_V1_USER_PERMISSIONS },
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
    runId: scope.runId ?? RUN,
    dispatchId: scope.dispatchId ?? DISPATCH
  }
}

function toolResult(res: MockMcpResponse): {
  result: Record<string, unknown>
  payload: Record<string, unknown>
  isError: boolean
} {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  expect(result).toBeDefined()
  const content = Array.isArray(result.content) ? result.content : []
  const first = content[0] as Record<string, unknown> | undefined
  const payload =
    (result.structuredContent as Record<string, unknown> | undefined) ??
    (first && typeof first.text === 'string'
      ? (JSON.parse(first.text) as Record<string, unknown>)
      : {})
  return { result, payload, isError: Boolean(result.isError) }
}

function okPayload(res: MockMcpResponse): Record<string, unknown> {
  const { payload, isError } = toolResult(res)
  expect(payload.ok).toBe(true)
  expect(isError).toBe(false)
  return payload
}

function errorPayload(res: MockMcpResponse): { code: string; message: string; documentId?: string } {
  const { payload, isError } = toolResult(res)
  expect(payload.ok).toBe(false)
  expect(isError).toBe(true)
  return payload.error as { code: string; message: string; documentId?: string }
}

function rpcError(res: MockMcpResponse): { code: number; message: string; data?: unknown } {
  const json = res.json as Record<string, unknown>
  expect(json.result).toBeUndefined()
  return json.error as { code: number; message: string; data?: unknown }
}

function toolNames(res: MockMcpResponse): string[] {
  const result = (res.json as Record<string, unknown>).result as Record<string, unknown>
  return ((result.tools as { name: string }[] | undefined) ?? []).map((tool) => tool.name)
}

function seedExperience(
  server: MockHindsightServer,
  scope: MockHostV1Context,
  experienceId: string,
  content: string,
  options: {
    bankId?: string
    providerId?: string
    pending?: boolean
  } = {}
): string {
  const ownership = ownershipOf(scope, options.providerId ?? DEFAULT_EXPERIENCE_PROVIDER_ID)
  const bankId = options.bankId ?? bankFor(scope.botId)
  const documentId = experienceDocumentId(ownership, experienceId)
  const tags = buildExperienceTags({
    ...ownership,
    bankId,
    scope: 'private'
  })
  server.seedDocument(bankId, { documentId, content, tags, pending: options.pending })
  return documentId
}

function patchRequests(server: MockHindsightServer) {
  return server.requests.filter((r) => r.method === 'PATCH' && r.path.includes('/documents/'))
}

function memoryPostRequests(server: MockHindsightServer) {
  return server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/memories'))
}

function knowledgeBankRequests(server: MockHindsightServer) {
  return server.requests.filter((r) => r.path.startsWith('/v1/default/knowledge-banks'))
}

function tagsOfDocument(
  server: MockHindsightServer,
  bankId: string,
  documentId: string
): string[] | undefined {
  const bank = server.banks.get(bankId)
  const memory = [...(bank?.memories ?? []), ...(bank?.pendingMemories ?? [])].find(
    (m) => m.documentId === documentId
  )
  return memory?.tags
}

function knowledgeSnapshot(server: MockHindsightServer): string {
  return JSON.stringify({
    knowledgeBanks: [...server.knowledgeBanks.entries()],
    bankLinks: [...server.banks.entries()].map(([id, state]) => [id, state.knowledgeBanks])
  })
}

function recalledMarkers(
  result: { items?: { content: string }[] } | { formattedContext?: string }
): string[] {
  const value = result as { items?: { content: string }[]; formattedContext?: string }
  const text =
    Array.isArray(value.items)
      ? value.items.map((item) => item.content).join('\n')
      : value.formattedContext ?? ''
  return ['JIA', 'YI', 'BING', 'DING', 'OLD']
    .filter((marker) => text.includes(`S08-MCP-${marker}`))
    .sort()
}

describe('S08 HTTP MCP relay wiring and real retain ownership', () => {
  let server: MockHindsightServer
  let storage: ReturnType<typeof createMemoryOutboxStorage>
  let provider: HindsightMemoryProvider
  let providers: HindsightMemoryProvider[]

  function makeProvider(options: {
    providerId?: string
    storage?: HindsightOutboxStorage
    botConfig?: { memoryBankId?: string; botKey?: string }
    relayMcp?: boolean | Record<string, unknown>
    modeSwitch?: ExperienceModeSwitchPolicy
  } = {}): HindsightMemoryProvider {
    const created = new HindsightMemoryProvider({
      adminConfig: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN },
      ...(options.providerId !== undefined ? { providerId: options.providerId } : {}),
      ...(options.storage ? { acceptanceStorage: options.storage } : { acceptanceStorage: storage }),
      ...(options.botConfig ? { botConfig: options.botConfig } : {}),
      ...(options.modeSwitch !== undefined ? { modeSwitch: options.modeSwitch } : {}),
      relayMcp: (options.relayMcp ?? RELAY_OPTIONS) as never
    })
    providers.push(created)
    return created
  }

  async function attachRelay(
    scope: MockHostV1Context,
    target: HindsightMemoryProvider = provider
  ): Promise<MockHostRelay> {
    return createMockHostRelay(target, scope)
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

  it('S08-MCP initialize and tools/list: relay-authenticated MCP entry exposes the six acceptance tools, host-only config, and old Hindsight tool pass-through', async () => {
    const scope = trusted()
    const relay = await attachRelay(scope)

    expect(relay.config.transport).toBe('http')
    expect(relay.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
    expect(relay.url).toContain('/mcp/experience')
    const headerNames = Object.keys(relay.config.headers ?? {})
    expect(headerNames).toEqual([DEFAULT_RELAY_AUTH_HEADER])
    expect(DEFAULT_RELAY_AUTH_HEADER).toBe('authorization')
    const relayHeaderValue = relay.config.headers?.[DEFAULT_RELAY_AUTH_HEADER] ?? ''
    expect(relayHeaderValue).toMatch(/^Bearer [A-Za-z0-9_-]{32,}$/)
    expect(relayHeaderValue).not.toContain(ADMIN_TOKEN)
    expect(relay.config.headers?.['x-orca-bot-key']).toBeUndefined()
    expect(relay.config.toolOperations).toHaveLength(8)

    const init = await relay.initialize()
    expect(init.status).toBe(200)
    const initResult = (init.json as Record<string, unknown>).result as Record<string, unknown>
    expect(SUPPORTED_MCP_PROTOCOL_VERSIONS).toContain(initResult.protocolVersion)
    expect(initResult.serverInfo).toMatchObject({ name: expect.any(String) })
    expect(initResult.capabilities).toMatchObject({ tools: expect.any(Object) })

    const notification = await relay.sendNotification('notifications/initialized', {})
    expect([200, 202]).toContain(notification.status)

    const listed = await relay.listTools()
    expect(listed.status).toBe(200)
    const result = (listed.json as Record<string, unknown>).result as Record<string, unknown>
    const tools = result.tools as { name: string; inputSchema?: Record<string, unknown> }[]
    const names = tools.map((tool) => tool.name).sort()
    for (const name of [
      'experience.list',
      'experience.decide',
      'experience.promote',
      'experience.getMode'
    ]) {
      expect(names).toContain(name)
    }
    expect(names).not.toContain('experience.setMode')
    expect(names).toEqual(
      [
        'experience.list',
        'experience.decide',
        'experience.promote',
        'experience.discard',
        'experience.getMode',
        ...OLD_TOOL_NAMES
      ].sort()
    )
    for (const tool of tools.filter((t) => EXPERIENCE_MCP_TOOL_NAMES.includes(t.name as never))) {
      expect(tool.inputSchema?.type).toBe('object')
      expect(tool.inputSchema?.additionalProperties).toBe(false)
    }

    const upstreamCall = await relay.callTool('recall', { query: 'retained topic' })
    expect(upstreamCall.status).toBe(200)
    const upstreamResult = (upstreamCall.json as Record<string, unknown>).result as Record<
      string,
      unknown
    >
    const upstreamText = String(
      ((upstreamResult.content as { text?: string }[] | undefined)?.[0]?.text) ?? ''
    )
    expect(upstreamText).toContain('"upstream":true')
    expect(upstreamText).toContain('"tool":"recall"')
    expect(upstreamText).toContain(bankFor(TARGET_BOT))

    const upstreamRequest = server.mcpRequests[server.mcpRequests.length - 1]
    expect(upstreamRequest.path).toBe(`/mcp/${encodeURIComponent(bankFor(TARGET_BOT))}/`)
    expect(upstreamRequest.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`)
    expect(JSON.stringify(upstreamRequest.headers)).not.toContain(relayHeaderValue)

    // Legacy context without caller/dispatch cannot call acceptance tools but
    // ordinary Hindsight proxy tools remain usable (preserves legal read/write).
    const legacyScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: null,
      runId: null,
      dispatchId: null
    })
    const legacyRelay = await attachRelay(legacyScope)
    const legacyAcceptance = await legacyRelay.callTool('experience.list', {})
    const legacyError = errorPayload(legacyAcceptance)
    expect(legacyError.code).toBe('INVALID_HOST_CONTEXT')
    const legacyProxy = await legacyRelay.callTool('retain', { content: 'legacy turn' })
    expect(legacyProxy.status).toBe(200)
    const legacyProxyResult = (legacyProxy.json as Record<string, unknown>).result as Record<
      string,
      unknown
    >
    expect(String((legacyProxyResult.content as { text?: string }[])[0]?.text)).toContain(
      '"tool":"retain"'
    )

    // Toggle: with relay MCP disabled the legacy Hindsight MCP config remains.
    const legacyConfigProvider = new HindsightMemoryProvider({
      adminConfig: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN },
      acceptanceStorage: storage
    })
    providers.push(legacyConfigProvider)
    const legacyConfig = await legacyConfigProvider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect(legacyConfig?.url).toBe(
      `${server.baseUrl}/mcp/${encodeURIComponent(bankFor(TARGET_BOT))}/`
    )
    expect(legacyConfig?.headers?.authorization).toBe(`Bearer ${ADMIN_TOKEN}`)
  })

  it('S08-MCP relay auth rejects direct, missing, wrong, forged, rotated, and revoked credentials with zero side effects', async () => {
    const scope = trusted()
    const relay = await attachRelay(scope)
    const handleSpy = vi.spyOn(provider.experienceAcceptance, 'handleHostCall')
    const initialHindsightRequests = server.requests.length

    // Direct HTTP request to the loopback entry without a relay credential,
    // even with a self-forged scope header.
    const direct = await fetch(relay.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-orca-memory-scope': JSON.stringify(scope)
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'experience.list', arguments: {} } })
    })
    expect([401, 403]).toContain(direct.status)
    expect(handleSpy).not.toHaveBeenCalled()
    expect(server.requests.length).toBe(initialHindsightRequests)

    for (const relayOverride of ['omit', 'wrong', 'forged'] as const) {
      const res = await relay.callTool('experience.list', {}, { relay: relayOverride })
      expect([401, 403]).toContain(res.status)
      expect((res.json as Record<string, unknown>).result).toBeUndefined()
      const error = rpcError(res)
      expect(error.code).toBeLessThan(0)
      expect(handleSpy).not.toHaveBeenCalled()
    }
    for (const relayOverride of ['omit', 'wrong', 'forged'] as const) {
      const res = await relay.initialize({ relay: relayOverride })
      expect([401, 403]).toContain(res.status)
      expect(handleSpy).not.toHaveBeenCalled()
    }
    expect(server.requests.length).toBe(initialHindsightRequests)

    // Rotation invalidates the old session credential.
    const oldConfig = relay.config
    const rotated = provider.rotateSessionMcpCredential(scope.sessionId)
    expect(rotated).not.toBeNull()
    expect(rotated!.token).not.toBe(relayHeaderValueOf(oldConfig))
    const stale = await relay.listTools()
    expect([401, 403]).toContain(stale.status)
    expect(handleSpy).not.toHaveBeenCalled()
    const rotatedRelay = new (relay.constructor as typeof MockHostRelay)(
      {
        ...oldConfig,
        headers: { [rotated!.headerName]: rotated!.headerValue }
      },
      scope
    )
    const fresh = await rotatedRelay.listTools()
    expect(fresh.status).toBe(200)
    // tools/list validates the trusted scope at the relay entry without a
    // business handleHostCall invocation.
    expect(handleSpy).not.toHaveBeenCalled()
    expect(server.requests.length).toBe(initialHindsightRequests)

    // Revocation invalidates the current credential.
    const revoked = provider.revokeSessionMcpCredential(scope.sessionId)
    expect(revoked).toBe(true)
    const callsBeforeRevoked = handleSpy.mock.calls.length
    const rejected = await rotatedRelay.callTool('experience.list', {})
    expect([401, 403]).toContain(rejected.status)
    expect(handleSpy).toHaveBeenCalledTimes(callsBeforeRevoked)
    expect(server.requests.length).toBe(initialHindsightRequests)

    // The host-only relay credential never reaches Hindsight.
    const postRevoked = await attachRelay(scope)
    await postRevoked.callTool('experience.list', {})
    const currentToken = relayHeaderValueOf(postRevoked.config)
    for (const request of server.requests) {
      expect(JSON.stringify(request.headers)).not.toContain(currentToken)
    }
  })

  it('S08-MCP scope header policy: main header authoritative, mirror compared, mirror mismatch rejected, missing mirror accepted by default', async () => {
    const scope = trusted()
    const relay = await attachRelay(scope)
    const handleSpy = vi.spyOn(provider.experienceAcceptance, 'handleHostCall')
    const requestsBefore = server.requests.length

    const mismatch = await relay.callTool('experience.list', {}, { mirror: 'mismatch' })
    const mismatchError = errorPayload(mismatch)
    expect(mismatchError.code).toBe('INVALID_HOST_CONTEXT')
    expect(handleSpy).not.toHaveBeenCalled()
    expect(server.requests.length).toBe(requestsBefore)

    const rawMirror = await relay.callTool('experience.list', {}, { mirror: 'raw' })
    expect(okPayload(rawMirror).items).toEqual([])

    const noMirror = await relay.callTool('experience.list', {}, { mirror: 'omit' })
    expect(okPayload(noMirror).items).toEqual([])

    // Main header that is not valid JSON is rejected before handleHostCall.
    const badMain = await relay.rawPost(
      JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'experience.list', arguments: {} } }),
      { scope: '{bad-json' }
    )
    const badMainError = errorPayload(badMain)
    expect(badMainError.code).toBe('INVALID_HOST_CONTEXT')
  })

  it('S08-MCP rejects missing caller, worker, unauthorized Bot, revoked/no-permission user, old dispatch, and missing dispatch fields with zero business calls', async () => {
    const handleSpy = vi.spyOn(provider.experienceAcceptance, 'handleHostCall')

    // Missing trusted caller: entry rejects before handleHostCall.
    const missingCallerScope = trusted({ caller: null })
    const missingCallerRelay = await attachRelay(missingCallerScope)
    let beforeRequests = server.requests.length
    let beforeCalls = handleSpy.mock.calls.length
    const missingCaller = await missingCallerRelay.callTool('experience.list', {})
    expect(errorPayload(missingCaller).code).toBe('INVALID_HOST_CONTEXT')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
    expect(server.requests.length).toBe(beforeRequests)

    // Worker caller: all five acceptance tools rejected at entry.
    const workerScope = trusted({ caller: WORKER_CALLER })
    const workerRelay = await attachRelay(workerScope)
    beforeRequests = server.requests.length
    beforeCalls = handleSpy.mock.calls.length
    for (const [tool, args] of [
      ['experience.list', {}],
      ['experience.getMode', {}],
      ['experience.decide', { documentId: 'doc-x', decision: 'accept' }],
      ['experience.promote', {}],
      ['experience.setMode', { mode: 'human' }]
    ] as const) {
      const res = await workerRelay.callTool(tool, args)
      expect(errorPayload(res).code).toBe('CALLER_UNAUTHORIZED')
    }
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
    expect(server.requests.length).toBe(beforeRequests)

    // Unauthorized Bot (not the dispatch-main Bot).
    const otherBotScope = trusted({
      caller: { kind: 'bot', id: OTHER_BOT }
    })
    const otherBotRelay = await attachRelay(otherBotScope)
    beforeRequests = server.requests.length
    beforeCalls = handleSpy.mock.calls.length
    expect(errorPayload(await otherBotRelay.callTool('experience.list', {})).code).toBe(
      'CALLER_UNAUTHORIZED'
    )
    expect(
      errorPayload(
        await otherBotRelay.callTool('experience.decide', {
          documentId: 'doc-x',
          decision: 'accept'
        })
      ).code
    ).toBe('DECIDER_UNAUTHORIZED')
    expect(
      errorPayload(await otherBotRelay.callTool('experience.promote', {})).code
    ).toBe('DECIDER_UNAUTHORIZED')
    expect(
      errorPayload(await otherBotRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
    expect(server.requests.length).toBe(beforeRequests)

    // Revoked user (no bank permissions) and read-only user cannot review.
    const revokedScope = userTrusted({
      permissions: {
        botPrivate: 'none',
        botProject: 'none',
        projectShared: 'ro',
        sessionScratch: 'none'
      }
    })
    const revokedRelay = await attachRelay(revokedScope)
    beforeRequests = server.requests.length
    beforeCalls = handleSpy.mock.calls.length
    expect(errorPayload(await revokedRelay.callTool('experience.list', {})).code).toBe(
      'PERMISSION_DENIED'
    )
    expect(
      errorPayload(
        await revokedRelay.callTool('experience.setMode', { mode: 'human' })
      ).code
    ).toBe('PERMISSION_DENIED')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
    expect(server.requests.length).toBe(beforeRequests)

    const readOnlyUserScope = userTrusted({
      permissions: {
        botPrivate: 'ro',
        botProject: 'ro',
        projectShared: 'ro',
        sessionScratch: 'none'
      }
    })
    const readOnlyRelay = await attachRelay(readOnlyUserScope)
    beforeCalls = handleSpy.mock.calls.length
    expect(
      errorPayload(
        await readOnlyRelay.callTool('experience.decide', {
          documentId: 'doc-x',
          decision: 'accept'
        })
      ).code
    ).toBe('PERMISSION_DENIED')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)

    // Missing dispatch fields (legacy context) cannot be used for acceptance.
    const missingDispatchScope = trusted({ dispatchId: null, runId: null })
    const missingDispatchRelay = await attachRelay(missingDispatchScope)
    beforeRequests = server.requests.length
    beforeCalls = handleSpy.mock.calls.length
    expect(
      errorPayload(await missingDispatchRelay.callTool('experience.list', {})).code
    ).toBe('INVALID_HOST_CONTEXT')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
    expect(server.requests.length).toBe(beforeRequests)

    // Old dispatch scope with a relay credential bound to D1 is rejected at
    // the entry before handleHostCall or any Hindsight request.
    const oldDispatchScope = trusted({ runId: 'R0', dispatchId: 'D0' })
    beforeRequests = server.requests.length
    beforeCalls = handleSpy.mock.calls.length
    const oldDispatchResult = await relayWithScope(provider, trusted(), oldDispatchScope, (r) =>
      r.callTool('experience.list', {})
    )
    expect(errorPayload(oldDispatchResult).code).toBe('INVALID_HOST_CONTEXT')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
    expect(server.requests.length).toBe(beforeRequests)

    // Strict business argument validation: extra identity/dispatch/mode fields
    // are rejected before handleHostCall.
    const validRelay = await attachRelay(trusted())
    beforeCalls = handleSpy.mock.calls.length
    const extraArgs = errorPayload(
      await validRelay.callTool('experience.decide', {
        documentId: 'doc-x',
        decision: 'accept',
        caller: { kind: 'user', id: 'forged-user' },
        dispatchId: 'D0',
        targetBotId: OTHER_BOT,
        permissions: { botPrivate: 'rw', botProject: 'rw' }
      })
    )
    expect(extraArgs.code).toBe('INVALID_REQUEST')
    expect(handleSpy).toHaveBeenCalledTimes(beforeCalls)
  })

  it('S08-MCP upstream Hindsight proxy verifies trusted scope permissions and rejects unauthorized forwarding', async () => {
    // Other Bot cannot forward ordinary proxy calls either.
    const otherBotRelay = await attachRelay(trusted({ caller: { kind: 'bot', id: OTHER_BOT } }))
    let beforeMcp = server.mcpRequests.length
    expect(
      errorPayload(await otherBotRelay.callTool('recall', { query: 'x' })).code
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(beforeMcp)

    // Revoked user has no bank permission at all: zero forwarding.
    const revokedRelay = await attachRelay(
      userTrusted({
        permissions: {
          botPrivate: 'none',
          botProject: 'none',
          projectShared: 'ro',
          sessionScratch: 'none'
        }
      })
    )
    beforeMcp = server.mcpRequests.length
    expect(
      errorPayload(await revokedRelay.callTool('recall', { query: 'x' })).code
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(beforeMcp)

    // Authenticated user callers may only use listed acceptance operations,
    // not generic upstream read/write proxy tools.
    const readOnlyRelay = await attachRelay(
      userTrusted({
        permissions: {
          botPrivate: 'ro',
          botProject: 'ro',
          projectShared: 'ro',
          sessionScratch: 'none'
        }
      })
    )
    beforeMcp = server.mcpRequests.length
    expect(
      errorPayload(await readOnlyRelay.callTool('retain', { content: 'x' })).code
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(beforeMcp)
    expect(
      errorPayload(await readOnlyRelay.callTool('recall', { query: 'x' })).code
    ).toBe('CALLER_UNAUTHORIZED')
    expect(server.mcpRequests.length).toBe(beforeMcp)

    // A Worker may still use legal Hindsight read/write tools with current
    // permissions, while its acceptance tools stay rejected.
    const workerRelay = await attachRelay(trusted({ caller: WORKER_CALLER }))
    beforeMcp = server.mcpRequests.length
    const workerRecall = await workerRelay.callTool('recall', { query: 'x' })
    expect(workerRecall.status).toBe(200)
    expect((workerRecall.json as Record<string, unknown>).error).toBeUndefined()
    expect(server.mcpRequests.length).toBe(beforeMcp + 1)

    // Relay credential bound to D1 cannot be reused with an old D0 scope for
    // proxy calls either.
    const oldDispatchScope = trusted({ runId: 'R0', dispatchId: 'D0' })
    beforeMcp = server.mcpRequests.length
    const oldDispatchResult = await relayWithScope(provider, trusted(), oldDispatchScope, (r) =>
      r.callTool('recall', { query: 'old dispatch' })
    )
    expect(errorPayload(oldDispatchResult).code).toBe('INVALID_HOST_CONTEXT')
    expect(server.mcpRequests.length).toBe(beforeMcp)
  })

  it('S08-MCP setMode authorization: only an authenticated user with independent trusted configuration permission may switch modes; Bot/Worker/read-only rejected and mode cannot be bypassed', async () => {
    const jia = seedExperience(server, trusted(), 'jia', `${TOPIC} S08-MCP-JIA 甲`)
    const yi = seedExperience(server, trusted(), 'yi', `${TOPIC} S08-MCP-YI 乙`)
    const switchingProvider = makeProvider({
      modeSwitch: { allowedUserIds: [USER_ACCEPT.id] },
      storage: createMemoryOutboxStorage()
    })
    const botRelay = await attachRelay(trusted(), switchingProvider)
    const userRelay = await attachRelay(userTrusted(), switchingProvider)
    const workerRelay = await attachRelay(trusted({ caller: WORKER_CALLER }), switchingProvider)
    const otherBotRelay = await attachRelay(
      trusted({ caller: { kind: 'bot', id: OTHER_BOT } }),
      switchingProvider
    )
    const noConfigUserRelay = await attachRelay(userTrusted())
    const handleSpy = vi.spyOn(switchingProvider.experienceAcceptance, 'handleHostCall')

    expect(okPayload(await botRelay.callTool('experience.getMode', {})).mode).toBe('bot')
    const requestsBefore = server.requests.length

    // Without independent trusted configuration permission, even an
    // authenticated user cannot switch modes.
    expect(
      errorPayload(await noConfigUserRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(okPayload(await botRelay.callTool('experience.getMode', {})).mode).toBe('bot')

    // Bot (even dispatch-main Bot), Worker and other Bot cannot switch modes
    // regardless of configuration.
    let callsBefore = handleSpy.mock.calls.length
    expect(
      errorPayload(await botRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(
      errorPayload(await botRelay.callTool('experience.setMode', { mode: 'bot' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(
      errorPayload(await workerRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('CALLER_UNAUTHORIZED')
    expect(
      errorPayload(await otherBotRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length).toBe(requestsBefore)

    // Read-only authenticated user lacks write permission.
    const readOnlyRelay = await attachRelay(
      userTrusted({
        permissions: {
          botPrivate: 'ro',
          botProject: 'ro',
          projectShared: 'ro',
          sessionScratch: 'none'
        }
      }),
      switchingProvider
    )
    expect(
      errorPayload(await readOnlyRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('PERMISSION_DENIED')

    // The allowlisted user with write permission can switch in both directions.
    const toHuman = okPayload(await userRelay.callTool('experience.setMode', { mode: 'human' }))
    expect(toHuman.mode).toBe('human')
    expect(okPayload(await botRelay.callTool('experience.getMode', {})).mode).toBe('human')
    expect(toolNames(await userRelay.listTools())).toEqual(
      expect.arrayContaining(['experience.decide', 'experience.promote', 'experience.setMode'])
    )

    callsBefore = handleSpy.mock.calls.length
    expect(
      errorPayload(await botRelay.callTool('experience.setMode', { mode: 'bot' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(
      errorPayload(
        await userRelay.callTool('experience.setMode', {
          mode: 'bot',
          caller: { kind: 'bot', id: TARGET_BOT },
          targetBotId: OTHER_BOT
        })
      ).code
    ).toBe('INVALID_REQUEST')
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(
      errorPayload(await botRelay.callTool('experience.decide', { documentId: jia, decision: 'accept' })).code
    ).toBe('DECIDER_UNAUTHORIZED')
    expect(server.requests.length).toBe(requestsBefore)
    const stateAfterBotAttempt = okPayload(await userRelay.callTool('experience.list', {}))
    expect(stateAfterBotAttempt.mode).toBe('human')
    expect(
      (stateAfterBotAttempt.items as { documentId: string; decision: string }[]).find(
        (item) => item.documentId === jia
      )?.decision
    ).toBe('unselected')

    const userAccepted = okPayload(
      await userRelay.callTool('experience.decide', { documentId: jia, decision: 'accept' })
    )
    expect((userAccepted.item as { decision: string }).decision).toBe('accepted')

    const toBot = okPayload(await userRelay.callTool('experience.setMode', { mode: 'bot' }))
    expect(toBot.mode).toBe('bot')
    expect(
      errorPayload(await userRelay.callTool('experience.decide', { documentId: jia, decision: 'reject' })).code
    ).toBe('DECIDER_UNAUTHORIZED')
    expect(
      (okPayload(await botRelay.callTool('experience.decide', { documentId: yi, decision: 'accept' })).item as {
        decision: string
      }).decision
    ).toBe('accepted')
  })

  it('S08-MCP real retain ownership and authorized D1 flow: write/afterTurn -> candidate list -> decide -> partial promote -> retry -> history-less recall -> project KB unchanged', async () => {
    const scope = trusted()
    const botRelay = await attachRelay(scope)
    const kbId = projectKnowledgeBankId(PROJECT)
    server.knowledgeBanks.set(kbId, [
      { document_id: 'kb-doc-1', text: 'existing project knowledge', filename: 'kb.md', tags: [] }
    ])
    const kbBank = server.banks.get(bankFor(TARGET_BOT)) ?? {
      name: bankFor(TARGET_BOT),
      knowledgeBanks: [],
      memories: [],
      pendingMemories: [],
      pages: []
    }
    kbBank.knowledgeBanks = [kbId]
    server.banks.set(bankFor(TARGET_BOT), kbBank)

    const ctx = mockHostV1ToMemoryScopeContext(scope)
    const writeResult = await provider.write({
      ctx,
      content: `${TOPIC} S08-MCP-JIA 真实 retain 写入`,
      title: '保留资格经历甲'
    })
    expect(writeResult.ok).toBe(true)
    const jia = writeResult.id ?? ''
    const prefix = experienceDocumentId(ownershipOf(scope), '')
    expect(jia.startsWith(prefix)).toBe(true)
    expect(jia).not.toBe(experienceDocumentId(ownershipOf(scope), ''))

    const storedJia = server.banks.get(bankFor(TARGET_BOT))?.memories.find((m) => m.documentId === jia)
    expect(storedJia).toBeDefined()
    expect(storedJia!.tags).toEqual(
      expect.arrayContaining([
        'wip',
        'scope:private',
        `provider:${DEFAULT_EXPERIENCE_PROVIDER_ID}`,
        `bot:${TARGET_BOT}`,
        `bank:${bankFor(TARGET_BOT)}`,
        `worktree:${WORKTREE}:${RUN}`,
        `run:${RUN}`,
        `dispatch:${DISPATCH}`
      ])
    )
    expect(storedJia!.metadata).toMatchObject({
      source: 'orca',
      providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
      botId: TARGET_BOT,
      bankId: bankFor(TARGET_BOT),
      scope: 'private',
      runId: RUN,
      dispatchId: DISPATCH,
      worktreeId: WORKTREE
    })

    // Real afterTurn retain path also fixes ownership and marks the pending
    // experience with wip so it is invisible until accepted/promoted.
    await provider.afterTurn({
      ctx,
      turnId: 'turn-yi',
      messages: [{ role: 'user', text: `${TOPIC} S08-MCP-YI afterTurn 经历乙` }],
      outcome: 'success'
    })
    const memoriesAfterTurn = server.banks.get(bankFor(TARGET_BOT))?.memories ?? []
    const yiMemory = memoriesAfterTurn.find((m) => m.content.includes('S08-MCP-YI'))
    expect(yiMemory).toBeDefined()
    const yi = yiMemory!.documentId
    expect(yi).toContain(`experience::${DEFAULT_EXPERIENCE_PROVIDER_ID}::${TARGET_BOT}::`)
    expect(yiMemory!.tags).toEqual(
      expect.arrayContaining([
        'wip',
        'scope:private',
        `provider:${DEFAULT_EXPERIENCE_PROVIDER_ID}`,
        `bot:${TARGET_BOT}`,
        `bank:${bankFor(TARGET_BOT)}`,
        `worktree:${WORKTREE}:${RUN}`,
        `run:${RUN}`,
        `dispatch:${DISPATCH}`
      ])
    )
    expect(memoryPostRequests(server)).toHaveLength(2)

    const bing = seedExperience(server, scope, 'bing', `${TOPIC} S08-MCP-BING 拒绝经历`)
    const ding = seedExperience(server, scope, 'ding', `${TOPIC} S08-MCP-DING 未选经历`)
    const oldOwnership = ownershipOf(scope)
    const actualOld = experienceDocumentId(
      { ...oldOwnership, dispatchId: 'D0', runId: 'R0' },
      'old'
    )
    // Seed a real old-run document in the same bank so it must be excluded.
    server.seedDocument(bankFor(TARGET_BOT), {
      documentId: actualOld,
      content: `${TOPIC} S08-MCP-OLD 旧运行记录`,
      tags: buildExperienceTags({
        ...oldOwnership,
        runId: 'R0',
        dispatchId: 'D0',
        bankId: bankFor(TARGET_BOT),
        scope: 'private'
      })
    })
    const listed = okPayload(await botRelay.callTool('experience.list', {}))
    const ids = (listed.items as { documentId: string }[]).map((item) => item.documentId)
    expect(ids).toEqual(expect.arrayContaining([jia, yi, bing, ding]))
    expect(ids).not.toContain(actualOld)
    expect(ids).toHaveLength(4)

    expect(
      okPayload(await botRelay.callTool('experience.decide', { documentId: jia, decision: 'accept' }))
        .item
    ).toMatchObject({ documentId: jia, decision: 'accepted', promotion: 'pending' })
    expect(
      okPayload(await botRelay.callTool('experience.decide', { documentId: yi, decision: 'accept' }))
        .item
    ).toMatchObject({ documentId: yi, decision: 'accepted', promotion: 'pending' })
    expect(
      okPayload(await botRelay.callTool('experience.decide', { documentId: bing, decision: 'reject' }))
        .item
    ).toMatchObject({ documentId: bing, decision: 'rejected', promotion: 'not_applicable' })
    expect(errorPayload(await botRelay.callTool('experience.decide', { documentId: actualOld, decision: 'accept' })).code).toBe(
      'OWNERSHIP_MISMATCH'
    )

    const kbBefore = knowledgeSnapshot(server)
    const postsBeforePromotion = memoryPostRequests(server).length
    const patchesBefore = patchRequests(server).length

    server.behavior.failDocumentTagPatchForDocIds.add(yi)
    const firstPromote = okPayload(await botRelay.callTool('experience.promote', {}))
    expect(firstPromote.hasFailures).toBe(true)
    expect(firstPromote.allAcceptedPromoted).toBe(false)
    const firstItems = firstPromote.items as {
      documentId: string
      decision: string
      promotion: string
      promotionError?: string
    }[]
    expect(firstItems.map((item) => item.documentId)).toEqual([jia, yi].sort())
    expect(firstItems.find((item) => item.documentId === jia)).toMatchObject({
      decision: 'accepted',
      promotion: 'promoted'
    })
    const failedYi = firstItems.find((item) => item.documentId === yi)
    expect(failedYi?.promotion).toBe('failed')
    expect(failedYi?.promotionError).toMatch(/500|document patch failed/i)
    expect(patchRequests(server).length).toBe(patchesBefore + 2)
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), jia)).not.toContain('wip')
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), jia)).not.toContain(`run:${RUN}`)
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), jia)).not.toContain(`worktree:${WORKTREE}`)
    for (const untouched of [yi, bing, ding, actualOld]) {
      expect(tagsOfDocument(server, bankFor(TARGET_BOT), untouched)).toContain('wip')
    }

    const afterPartial = okPayload(await botRelay.callTool('experience.list', {}))
    const afterPartialById = new Map(
      (afterPartial.items as { documentId: string; decision: string; promotion: string; promotionError?: string }[]).map(
        (item) => [item.documentId, item]
      )
    )
    expect(afterPartialById.has(jia)).toBe(false)
    expect(afterPartialById.get(yi)).toMatchObject({
      decision: 'accepted',
      promotion: 'failed'
    })
    expect(afterPartialById.get(yi)?.promotionError).toMatch(/500|document patch failed/i)
    expect(afterPartialById.get(bing)?.decision).toBe('rejected')
    expect(afterPartialById.get(ding)?.decision).toBe('unselected')

    const historyless = {
      ...mockHostV1ToMemoryScopeContext(
        trusted({ runId: null, dispatchId: null, isMainWorktree: true })
      ),
      sessionId: 'historyless-topic-session',
      lineageRootId: 'historyless-topic-session'
    }
    const partialRecall = await provider.recall({
      ctx: historyless,
      query: TOPIC,
      maxItems: 20
    })
    expect(recalledMarkers(partialRecall)).toEqual(['JIA'])
    expect(knowledgeSnapshot(server)).toBe(kbBefore)
    expect(knowledgeBankRequests(server)).toHaveLength(0)
    expect(memoryPostRequests(server)).toHaveLength(postsBeforePromotion)
    expect(
      server.requests.some(
        (r) => r.method === 'PATCH' && (r.path.endsWith('/config') || r.path.includes('knowledge-banks'))
      )
    ).toBe(false)

    // Restart with the same storage, clear the injected failure, retry.
    const restarted = makeProvider()
    const restartedRelay = await attachRelay(scope, restarted)
    server.behavior.failDocumentTagPatchForDocIds.clear()
    const restartedList = okPayload(await restartedRelay.callTool('experience.list', {}))
    const restartedYi = (restartedList.items as { documentId: string; decision: string; promotion: string }[]).find(
      (item) => item.documentId === yi
    )
    expect(restartedYi).toMatchObject({ decision: 'accepted', promotion: 'failed' })
    expect(
      (restartedList.items as { documentId: string; decision: string }[]).find(
        (item) => item.documentId === bing
      )?.decision
    ).toBe('rejected')
    expect(
      (restartedList.items as { documentId: string; decision: string }[]).find(
        (item) => item.documentId === ding
      )?.decision
    ).toBe('unselected')

    const patchesBeforeRetry = patchRequests(server).length
    const retry = okPayload(await restartedRelay.callTool('experience.promote', {}))
    expect(retry.hasFailures).toBe(false)
    expect(retry.allAcceptedPromoted).toBe(true)
    expect(patchRequests(server).length).toBe(patchesBeforeRetry + 1)
    expect(patchRequests(server)[patchesBeforeRetry].body).toEqual({
      remove_tags: [
        'wip',
        `run:${RUN}`,
        `worktree:${WORKTREE}:${RUN}`,
        `worktree:${WORKTREE}`
      ],
      add_tags: [`project:${PROJECT}`],
      observation_scopes: [[`project:${PROJECT}`]]
    })
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), yi)).not.toContain('wip')
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), yi)).toEqual(
      expect.arrayContaining([
        'scope:private',
        `provider:${DEFAULT_EXPERIENCE_PROVIDER_ID}`,
        `bot:${TARGET_BOT}`,
        `bank:${bankFor(TARGET_BOT)}`,
        `project:${PROJECT}`,
        `dispatch:${DISPATCH}`
      ])
    )

    const fullRecall = await provider.recall({
      ctx: historyless,
      query: TOPIC,
      maxItems: 20
    })
    expect(recalledMarkers(fullRecall)).toEqual(['JIA', 'YI'])
    expect(knowledgeSnapshot(server)).toBe(kbBefore)
    expect(knowledgeBankRequests(server)).toHaveLength(0)
    expect(memoryPostRequests(server)).toHaveLength(postsBeforePromotion)

    // Another Bot's recall cannot see these private experiences.
    const otherBotContext = mockHostV1ToMemoryScopeContext(
      trusted({ caller: { kind: 'bot', id: OTHER_BOT } })
    )
    const otherRecall = await provider.recall({
      ctx: {
        ...otherBotContext,
        botId: OTHER_BOT,
        sessionId: 'historyless-other-bot',
        lineageRootId: 'historyless-other-bot'
      },
      query: TOPIC,
      maxItems: 20
    })
    expect(recalledMarkers(otherRecall)).toEqual([])

    // Third promote is idempotent: no extra PATCH, no new document, same recall.
    const patchesBeforeRepeat = patchRequests(server).length
    const repeated = okPayload(await restartedRelay.callTool('experience.promote', {}))
    expect(repeated.allAcceptedPromoted).toBe(true)
    expect(patchRequests(server).length).toBe(patchesBeforeRepeat)
    expect(memoryPostRequests(server)).toHaveLength(postsBeforePromotion)
    expect(recalledMarkers(await provider.recall({ ctx: historyless, query: TOPIC, maxItems: 20 }))).toEqual([
      'JIA',
      'YI'
    ])

    // Rejected and unselected items remain wip, never promoted.
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), bing)).toContain('wip')
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), ding)).toContain('wip')
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), actualOld)).toContain('wip')
    expect(knowledgeSnapshot(server)).toBe(kbBefore)
  })

  it('S08-MCP provider and bank ownership fixed at retain cannot drift across Provider or Bank switch', async () => {
    const providerA = makeProvider({ providerId: 'provider-a' })
    const scope = trusted()
    const relayA = await attachRelay(scope, providerA)
    const ctx = mockHostV1ToMemoryScopeContext(scope)
    const write = await providerA.write({
      ctx,
      content: `${TOPIC} S08-MCP-DRIFT provider a retained experience`
    })
    const docId = write.id ?? ''
    expect(docId.startsWith(experienceDocumentId(ownershipOf(scope, 'provider-a'), ''))).toBe(true)
    const memory = server.banks.get(bankFor(TARGET_BOT))?.memories.find((m) => m.documentId === docId)
    expect(memory?.tags).toContain('provider:provider-a')

    const listedA = okPayload(await relayA.callTool('experience.list', {}))
    expect((listedA.items as { documentId: string }[]).map((i) => i.documentId)).toEqual([docId])
    expect(okPayload(await relayA.callTool('experience.decide', { documentId: docId, decision: 'accept' })).item).toMatchObject({
      documentId: docId,
      decision: 'accepted'
    })

    const patchesBefore = patchRequests(server).length
    const providerB = makeProvider({ providerId: 'provider-b' })
    const relayB = await attachRelay(scope, providerB)
    expect(okPayload(await relayB.callTool('experience.list', {})).items).toEqual([])
    expect(
      errorPayload(await relayB.callTool('experience.decide', { documentId: docId, decision: 'accept' })).code
    ).toBe('OWNERSHIP_MISMATCH')
    expect(okPayload(await relayB.callTool('experience.promote', {})).items).toEqual([])
    expect(patchRequests(server).length).toBe(patchesBefore)
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), docId)).toContain('wip')

    const reassigned = makeProvider({
      providerId: 'provider-a',
      botConfig: { memoryBankId: 'bank-reassigned' }
    })
    const relayReassigned = await attachRelay(scope, reassigned)
    expect(okPayload(await relayReassigned.callTool('experience.list', {})).items).toEqual([])
    expect(
      errorPayload(
        await relayReassigned.callTool('experience.decide', { documentId: docId, decision: 'accept' })
      ).code
    ).toBe('NOT_READY')
    expect(okPayload(await relayReassigned.callTool('experience.promote', {})).items).toEqual([])
    expect(patchRequests(server).length).toBe(patchesBefore)
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), docId)).toContain('wip')

    const promoted = okPayload(await relayA.callTool('experience.promote', {}))
    expect(promoted.allAcceptedPromoted).toBe(true)
    expect(patchRequests(server).length).toBe(patchesBefore + 1)
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), docId)).not.toContain('wip')
    expect(tagsOfDocument(server, bankFor(TARGET_BOT), docId)).toEqual(
      expect.arrayContaining([
        'provider:provider-a',
        `bot:${TARGET_BOT}`,
        `bank:${bankFor(TARGET_BOT)}`,
        `dispatch:${DISPATCH}`
      ])
    )
    const repeated = okPayload(await relayA.callTool('experience.promote', {}))
    expect(repeated.allAcceptedPromoted).toBe(true)
    expect(patchRequests(server).length).toBe(patchesBefore + 1)
  })

  it('S08-MCP worker wiring starts the relay entry, injects trusted providerId, exposes only relay headers, and closes on deactivate', async () => {
    const tables = createPluginWorkerApiTables()
    const secretStore = new Map<string, string>()
    const orca = createPluginWorkerOrcaApi({
      tables,
      grantedCapabilities: ['storage:own', 'secrets:own', 'settings:own'],
      log: () => undefined,
      postToPanels: () => undefined,
      hostCall: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN } }
        }
        if (method === 'secrets.get') {
          const key = typeof params === 'object' && params !== null ? String((params as Record<string, unknown>).key ?? '') : ''
          return { value: secretStore.get(key) ?? null }
        }
        if (method === 'secrets.set') {
          const record = (params ?? {}) as Record<string, unknown>
          secretStore.set(String(record.key ?? ''), String(record.value ?? ''))
          return {}
        }
        if (method === 'storage.get' || method === 'storage.set' || method === 'storage.delete' || method === 'storage.keys') {
          return {}
        }
        return {}
      }
    })

    try {
      await activateWorker(orca)
      const active = getActiveProvider()
      expect(active).not.toBeNull()
      expect(active!.providerId).toBe('hindsight')
      expect(tables.memoryProviders.get('hindsight')).toBe(active)

      const scope = trusted()
      const config = await active!.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(scope))
      expect(config?.transport).toBe('http')
      expect(config?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
      expect(Object.keys(config?.headers ?? {})).toEqual([DEFAULT_RELAY_AUTH_HEADER])
      expect(config?.headers?.[DEFAULT_RELAY_AUTH_HEADER]).toMatch(/^Bearer [A-Za-z0-9_-]{32,}$/)
      expect(JSON.stringify(config?.headers ?? {})).not.toContain(ADMIN_TOKEN)

      const relay = new MockHostRelay(config!, scope)
      const listed = await relay.listTools()
      const result = (listed.json as Record<string, unknown>).result as Record<string, unknown>
      const names = (result.tools as { name: string }[]).map((tool) => tool.name).sort()
      expect(names).toEqual(
        [
          'experience.list',
          'experience.decide',
          'experience.promote',
          'experience.discard',
          'experience.getMode',
          ...OLD_TOOL_NAMES
        ].sort()
      )
      expect(names).not.toContain('experience.setMode')
      expect(names.some((name) => name.startsWith('hindsight.'))).toBe(false)
      expect(relay.url).toBe(config?.url)

      const url = config!.url!
      await deactivate()
      expect(getActiveProvider()).toBeNull()
      await expect(
        fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })
        })
      ).rejects.toThrow()
    } finally {
      await deactivate()
    }
  })
})

function relayHeaderValueOf(config: { headers?: Record<string, string> }): string {
  return (
    config.headers?.[DEFAULT_RELAY_AUTH_HEADER] ??
    Object.values(config.headers ?? {})[0] ??
    ''
  )
}

async function relayWithScope(
  provider: HindsightMemoryProvider,
  credentialScope: MockHostV1Context,
  requestScope: MockHostV1Context,
  run: (relay: MockHostRelay) => Promise<MockMcpResponse>
): Promise<MockMcpResponse> {
  const relay = await createMockHostRelay(provider, credentialScope)
  return run(new (relay.constructor as typeof MockHostRelay)(relay.config, requestScope))
}
