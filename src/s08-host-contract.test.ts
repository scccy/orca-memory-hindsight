import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import { MemorySessionMcpConfigSchema } from './contracts/memory-providers/memory-provider-schemas.js'
import {
  buildExperienceTags,
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  EXPERIENCE_ACCEPTANCE_STORAGE_KEY,
  experienceDocumentId,
  type ExperienceOwnershipContext
} from './experience-acceptance.js'
import {
  DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS,
  DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS,
  EXPERIENCE_MCP_TOOL_NAMES,
  SUPPORTED_MCP_PROTOCOL_VERSIONS
} from './experience-mcp-server.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import { createMemoryOutboxStorage } from './hindsight-outbox-storage.js'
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
  MockHostRelay,
  mockHostV1ToMemoryScopeContext,
  type MockHostRelayGrant,
  type MockMcpResponse
} from './testing/mock-host-relay.js'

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
const ADMIN_TOKEN = 'admin-token-redacted'
const RELAY_OPTIONS = {
  relayAuth: {
    bindSessionId: true,
    bindDispatchId: true
  }
} as const
const OLD_TOOL_NAMES = DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS.map((operation) => operation.name)
const READ_OLD_TOOL_NAMES = DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS.filter(
  (operation) => operation.access === 'read'
).map((operation) => operation.name)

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
  contentText?: string
} {
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  expect(json.error).toBeUndefined()
  const result = json.result as Record<string, unknown>
  expect(result).toBeDefined()
  const content = Array.isArray(result.content) ? result.content : []
  const first = content[0] as Record<string, unknown> | undefined
  const contentText = first && typeof first.text === 'string' ? first.text : undefined
  const payload =
    (result.structuredContent as Record<string, unknown> | undefined) ??
    (contentText ? (JSON.parse(contentText) as Record<string, unknown>) : {})
  return { result, payload, isError: Boolean(result.isError), contentText }
}

function okPayload(res: MockMcpResponse): Record<string, unknown> {
  const { payload, isError } = toolResult(res)
  expect(payload.ok).toBe(true)
  expect(isError).toBe(false)
  return payload
}

function errorPayload(res: MockMcpResponse): {
  code: string
  message: string
  documentId?: string
} {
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
  expect(res.status).toBe(200)
  const json = res.json as Record<string, unknown>
  const result = json.result as Record<string, unknown>
  const tools = Array.isArray(result?.tools) ? (result.tools as { name: string }[]) : []
  return tools.map((tool) => tool.name).sort()
}

function seedExperience(
  server: MockHindsightServer,
  scope: MockHostV1Context,
  experienceId: string,
  content: string,
  options: {
    bankId?: string
    providerId?: string
    ownershipScope?: MockHostV1Context
  } = {}
): string {
  const ownership = ownershipOf(options.ownershipScope ?? scope, options.providerId)
  const bankId = options.bankId ?? bankFor(scope.botId)
  const documentId = experienceDocumentId(ownership, experienceId)
  const tags = buildExperienceTags({
    ...ownership,
    bankId,
    scope: 'private'
  })
  server.seedDocument(bankId, { documentId, content, tags })
  return documentId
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

function pendingExperienceError(res: MockMcpResponse): string {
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

describe('S08 host contract: relayable MCP entry, tool whitelist, mirror headers, mode policy, and single-dispatch boundary', () => {
  let server: MockHindsightServer
  let storage: ReturnType<typeof createMemoryOutboxStorage>
  let provider: HindsightMemoryProvider
  let providers: HindsightMemoryProvider[]

  function makeProvider(
    options: {
      providerId?: string
      storage?: HindsightOutboxStorage
      botConfig?: { memoryBankId?: string; botKey?: string }
      relayMcp?: boolean | Record<string, unknown>
      modeSwitch?: unknown
    } = {}
  ): HindsightMemoryProvider {
    const created = new HindsightMemoryProvider({
      adminConfig: { endpoint: server.baseUrl, adminToken: ADMIN_TOKEN },
      ...(options.providerId !== undefined ? { providerId: options.providerId } : {}),
      ...(options.storage
        ? { acceptanceStorage: options.storage }
        : { acceptanceStorage: storage }),
      ...(options.botConfig ? { botConfig: options.botConfig } : {}),
      ...(options.modeSwitch !== undefined ? { modeSwitch: options.modeSwitch } : {}),
      relayMcp: (options.relayMcp ?? RELAY_OPTIONS) as never
    } as never)
    providers.push(created)
    return created
  }

  async function attachRelay(
    scope: MockHostV1Context,
    target: HindsightMemoryProvider = provider,
    grant?: MockHostRelayGrant
  ): Promise<MockHostRelay> {
    return createMockHostRelay(target, scope, grant)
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

  it('S08-MCP-AC1 host contract: default config exposes host-only Bearer auth, complete toolOperations whitelist, stable instance endpoint/credential, and consistent MCP result frames', async () => {
    const scope = trusted()
    const config = await provider.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(scope))
    expect(config).not.toBeNull()
    expect(config?.transport).toBe('http')
    expect(config?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
    const headers = config?.headers ?? {}
    expect(Object.keys(headers)).toEqual(['authorization'])
    expect(headers.authorization).toMatch(/^Bearer [A-Za-z0-9_-]{32,}$/)
    const relayToken = headers.authorization!.slice('Bearer '.length)
    expect(relayToken).not.toContain(ADMIN_TOKEN)
    expect(JSON.stringify(config)).not.toContain(ADMIN_TOKEN)
    expect(JSON.stringify(config)).not.toContain('x-orca-bot-key')

    const operations = (config as Record<string, unknown>).toolOperations as Record<
      string,
      unknown
    >[]
    expect(operations).toEqual(DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS)
    expect(operations).toHaveLength(8)
    expect(operations).toEqual(
      expect.arrayContaining([
        { name: 'experience.list', access: 'read', scope: 'botPrivate' },
        { name: 'experience.getMode', access: 'read', scope: 'botPrivate' },
        { name: 'experience.decide', access: 'write', scope: 'botPrivate' },
        { name: 'experience.promote', access: 'write', scope: 'botPrivate' },
        { name: 'experience.discard', access: 'write', scope: 'botPrivate' },
        { name: 'experience.setMode', access: 'write', scope: 'botPrivate' },
        { name: 'recall', access: 'read', scope: 'botPrivate' },
        { name: 'retain', access: 'write', scope: 'botPrivate' }
      ])
    )
    const parsed = MemorySessionMcpConfigSchema.parse(config)
    expect((parsed as Record<string, unknown>).toolOperations).toEqual(operations)
    expect(
      (
        MemorySessionMcpConfigSchema.parse({
          transport: 'http',
          url: 'http://127.0.0.1:1234/mcp',
          toolOperations: []
        }) as Record<string, unknown>
      ).toolOperations
    ).toEqual([])
    expect(() =>
      MemorySessionMcpConfigSchema.parse({
        transport: 'http',
        url: 'http://127.0.0.1:1234/mcp',
        toolOperations: [{ name: 'x', access: 'admin' }]
      })
    ).toThrow()

    const configAgain = await provider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(scope)
    )
    expect(configAgain?.url).toBe(config?.url)
    expect(configAgain?.headers?.authorization).toBe(headers.authorization)

    const relay = new MockHostRelay(config!, scope)
    const missingAuth = await relay.listTools({ relay: 'omit' })
    expect([401, 403]).toContain(missingAuth.status)
    const wrongAuth = await relay.listTools({ relay: 'wrong' })
    expect([401, 403]).toContain(wrongAuth.status)

    const init = await relay.initialize()
    expect(init.status).toBe(200)
    const initResult = (init.json as Record<string, unknown>).result as Record<string, unknown>
    expect(SUPPORTED_MCP_PROTOCOL_VERSIONS).toContain(initResult.protocolVersion)
    expect(initResult.capabilities).toMatchObject({ tools: expect.any(Object) })
    const notification = await relay.sendNotification('notifications/initialized', {})
    expect([200, 202]).toContain(notification.status)

    const listed = await relay.listTools()
    const names = toolNames(listed)
    expect(names).toEqual(
      [
        'experience.list',
        'experience.getMode',
        'experience.decide',
        'experience.promote',
        'experience.discard',
        ...OLD_TOOL_NAMES
      ].sort()
    )
    expect(names).not.toContain('experience.setMode')

    const modeResult = await relay.callTool('experience.getMode', {})
    expect(okPayload(modeResult).mode).toBe('bot')
    const { result, payload, contentText } = toolResult(modeResult)
    expect(contentText).toBeDefined()
    expect(JSON.parse(contentText!)).toEqual(payload)
    expect(payload).toEqual(result.structuredContent)

    const unknown = await relay.request('unknown/method', {})
    expect(rpcError(unknown).code).toBe(-32601)

    const callsBeforeRejected = vi.spyOn(provider.experienceAcceptance, 'handleHostCall').mock
      .calls.length
    const requestsBefore = server.requests.length + server.mcpRequests.length
    const revoked = await relay.callTool('experience.list', {}, { relay: 'forged' })
    expect([401, 403]).toContain(revoked.status)
    expect(provider.experienceAcceptance.handleHostCall).toHaveBeenCalledTimes(
      callsBeforeRejected
    )
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)

    await provider.closeExperienceMcpServer()
    await expect(
      fetch(relay.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
      })
    ).rejects.toThrow()
  })

  it('S08-MCP-AC2 permissions: tools/list is filtered by trusted permissions and caller/mode, and tools/call rechecks before business calls', async () => {
    const handleSpy = vi.spyOn(provider.experienceAcceptance, 'handleHostCall')

    const botRelay = await attachRelay(trusted())
    expect(toolNames(await botRelay.listTools())).toEqual(
      [
        'experience.list',
        'experience.getMode',
        'experience.decide',
        'experience.promote',
        'experience.discard',
        ...OLD_TOOL_NAMES
      ].sort()
    )

    const readOnlyScope = trusted({
      permissions: {
        botPrivate: 'ro',
        botProject: 'none',
        projectShared: 'none',
        sessionScratch: 'none'
      }
    })
    const readOnlyRelay = await attachRelay(readOnlyScope)
    expect(toolNames(await readOnlyRelay.listTools())).toEqual(
      ['experience.list', 'experience.getMode', ...READ_OLD_TOOL_NAMES].sort()
    )
    let callsBefore = handleSpy.mock.calls.length
    let requestsBefore = server.requests.length + server.mcpRequests.length
    expect(
      errorPayload(
        await readOnlyRelay.callTool('experience.decide', {
          documentId: 'doc-x',
          decision: 'accept'
        })
      ).code
    ).toBe('PERMISSION_DENIED')
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(
      errorPayload(await readOnlyRelay.callTool('retain', { content: 'nope' })).code
    ).toBe('PERMISSION_DENIED')
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)
    const readOk = await readOnlyRelay.callTool('recall', { query: 'x' })
    expect(readOk.status).toBe(200)
    expect(server.mcpRequests.length).toBe(requestsBefore + 1)

    const workerRelay = await attachRelay(trusted({ caller: WORKER_CALLER }))
    expect(toolNames(await workerRelay.listTools())).toEqual(
      [...OLD_TOOL_NAMES].sort()
    )
    callsBefore = handleSpy.mock.calls.length
    requestsBefore = server.requests.length + server.mcpRequests.length
    expect(errorPayload(await workerRelay.callTool('experience.list', {})).code).toBe(
      'CALLER_UNAUTHORIZED'
    )
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)
    const workerRead = await workerRelay.callTool('recall', { query: 'x' })
    expect(workerRead.status).toBe(200)
    expect(server.mcpRequests.length).toBe(requestsBefore + 1)

    const legacyScope = createMockHostTrustedContext({
      botId: TARGET_BOT,
      caller: null,
      runId: null,
      dispatchId: null
    })
    const legacyRelay = await attachRelay(legacyScope)
    expect(toolNames(await legacyRelay.listTools())).toEqual(
      [...OLD_TOOL_NAMES].sort()
    )
    callsBefore = handleSpy.mock.calls.length
    requestsBefore = server.requests.length + server.mcpRequests.length
    expect(errorPayload(await legacyRelay.callTool('experience.list', {})).code).toBe(
      'INVALID_HOST_CONTEXT'
    )
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)
    const legacyProxy = await legacyRelay.callTool('retain', { content: 'legacy' })
    expect(legacyProxy.status).toBe(200)
    expect(server.mcpRequests.length).toBe(requestsBefore + 1)

    const missingCallerScope = trusted({ caller: null })
    const missingCallerRelay = await attachRelay(missingCallerScope)
    const missingCallerNames = toolNames(await missingCallerRelay.listTools())
    expect(missingCallerNames).toEqual([])
    callsBefore = handleSpy.mock.calls.length
    requestsBefore = server.requests.length + server.mcpRequests.length
    expect(errorPayload(await missingCallerRelay.callTool('experience.list', {})).code).toBe(
      'INVALID_HOST_CONTEXT'
    )
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)

    const otherBotScope = trusted({ caller: { kind: 'bot', id: OTHER_BOT } })
    const otherBotRelay = await attachRelay(otherBotScope)
    expect(toolNames(await otherBotRelay.listTools())).toEqual([])
    callsBefore = handleSpy.mock.calls.length
    requestsBefore = server.requests.length + server.mcpRequests.length
    expect(errorPayload(await otherBotRelay.callTool('experience.list', {})).code).toBe(
      'CALLER_UNAUTHORIZED'
    )
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)

    const readOnlyUserScope = userTrusted({
      permissions: {
        botPrivate: 'ro',
        botProject: 'ro',
        projectShared: 'ro',
        sessionScratch: 'none'
      }
    })
    const readOnlyUserRelay = await attachRelay(readOnlyUserScope)
    const readOnlyUserNames = toolNames(await readOnlyUserRelay.listTools())
    expect(readOnlyUserNames).toContain('experience.list')
    expect(readOnlyUserNames).toContain('experience.getMode')
    expect(readOnlyUserNames).not.toContain('experience.decide')
    expect(readOnlyUserNames).not.toContain('experience.setMode')
    callsBefore = handleSpy.mock.calls.length
    expect(
      errorPayload(
        await readOnlyUserRelay.callTool('experience.decide', {
          documentId: 'doc-x',
          decision: 'accept'
        })
      ).code
    ).toBe('PERMISSION_DENIED')
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)

    expect(EXPERIENCE_MCP_TOOL_NAMES).toHaveLength(6)
  })

  it('S08-MCP-AC3 mirror headers: x-orca-memory-* mirror headers are decoded and compared, conflicts/decode errors rejected, and absent fields never fabricated', async () => {
    const scope = trusted()
    const relay = await attachRelay(scope)
    const handleSpy = vi.spyOn(provider.experienceAcceptance, 'handleHostCall')

    expect(okPayload(await relay.callTool('experience.getMode', {}, { mirror: 'match' })).mode).toBe(
      'bot'
    )
    expect(okPayload(await relay.callTool('experience.getMode', {}, { mirror: 'raw' })).mode).toBe(
      'bot'
    )
    expect(okPayload(await relay.callTool('experience.getMode', {}, { mirror: 'omit' })).mode).toBe(
      'bot'
    )

    const requestsBefore = server.requests.length + server.mcpRequests.length
    const callsBefore = handleSpy.mock.calls.length
    expect(
      errorPayload(await relay.callTool('experience.getMode', {}, { mirror: 'mismatch' })).code
    ).toBe('INVALID_HOST_CONTEXT')
    expect(
      errorPayload(await relay.callTool('experience.getMode', {}, { mirror: 'decode-error' }))
        .code
    ).toBe('INVALID_HOST_CONTEXT')
    expect(
      errorPayload(
        await relay.callTool('experience.getMode', {}, {
          mirror: 'omit',
          headers: { [MOCK_MIRROR_HEADERS.worktreeId]: encodeURIComponent('W2') }
        })
      ).code
    ).toBe('INVALID_HOST_CONTEXT')
    expect(
      errorPayload(
        await relay.callTool('experience.getMode', {}, {
          mirror: 'omit',
          headers: { [MOCK_MIRROR_HEADERS.callerId]: encodeURIComponent('forged-user') }
        })
      ).code
    ).toBe('INVALID_HOST_CONTEXT')
    expect(handleSpy).toHaveBeenCalledTimes(callsBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)

    const noTreeScope = trusted({ worktreeId: null })
    const noTreeRelay = await attachRelay(noTreeScope)
    expect(okPayload(await noTreeRelay.callTool('experience.getMode', {})).mode).toBe('bot')
    const noTreeCalls = handleSpy.mock.calls.length
    expect(
      errorPayload(
        await noTreeRelay.callTool('experience.getMode', {}, {
          mirror: 'omit',
          headers: { [MOCK_MIRROR_HEADERS.worktreeId]: encodeURIComponent('W1') }
        })
      ).code
    ).toBe('INVALID_HOST_CONTEXT')
    expect(handleSpy).toHaveBeenCalledTimes(noTreeCalls)

    const unicodeScope = trusted({
      caller: { kind: 'user', id: '用户-甲' },
      permissions: { ...HOST_V1_USER_PERMISSIONS }
    })
    const baseRelay = await attachRelay(unicodeScope)
    const rawScope = JSON.stringify(unicodeScope).replace('用户-甲', '\\u7528\\u6237-\\u7532')
    expect(rawScope).not.toContain('用户-甲')
    const mirrorHeaders = {
      [MOCK_MIRROR_HEADERS.worktreeId]: encodeURIComponent(unicodeScope.worktreeId!),
      [MOCK_MIRROR_HEADERS.runId]: encodeURIComponent(unicodeScope.runId!),
      [MOCK_MIRROR_HEADERS.dispatchId]: encodeURIComponent(unicodeScope.dispatchId!),
      [MOCK_MIRROR_HEADERS.callerKind]: encodeURIComponent(unicodeScope.caller!.kind),
      [MOCK_MIRROR_HEADERS.callerId]: encodeURIComponent(unicodeScope.caller!.id)
    }
    const unicodeResult = await baseRelay.callTool(
      'experience.getMode',
      {},
      { scope: rawScope, mirror: 'omit', headers: mirrorHeaders }
    )
    expect(okPayload(unicodeResult).mode).toBe('bot')
  })

  it('S08-MCP-AC3 branch mirror header: slash and non-ASCII branch names are percent-decoded before comparison', async () => {
    const slashBranch = 'feat/memory-isolation'
    const slashScope = trusted({ branch: slashBranch })
    const slashRelay = await attachRelay(slashScope)
    expect(
      okPayload(await slashRelay.callTool('experience.getMode', {}, { mirror: 'match' })).mode
    ).toBe('bot')
    // The authoritative scope JSON carries the raw branch; the mirror header is
    // percent-encoded exactly like the Orca host's encodeURIComponent(ctx.branch).
    const encodedSlashScope = JSON.stringify(slashScope)
    expect(encodedSlashScope).toContain(slashBranch)
    const slashHeaders = {
      [MOCK_MIRROR_HEADERS.worktreeId]: encodeURIComponent(slashScope.worktreeId!),
      [MOCK_MIRROR_HEADERS.runId]: encodeURIComponent(slashScope.runId!),
      [MOCK_MIRROR_HEADERS.dispatchId]: encodeURIComponent(slashScope.dispatchId!),
      [MOCK_MIRROR_HEADERS.callerKind]: encodeURIComponent(slashScope.caller!.kind),
      [MOCK_MIRROR_HEADERS.callerId]: encodeURIComponent(slashScope.caller!.id),
      [MOCK_MIRROR_HEADERS.branch]: encodeURIComponent(slashBranch)
    }
    expect(
      okPayload(
        await slashRelay.callTool(
          'experience.getMode',
          {},
          { scope: encodedSlashScope, mirror: 'omit', headers: slashHeaders }
        )
      ).mode
    ).toBe('bot')
    // A different branch in the mirror header is still rejected.
    expect(
      errorPayload(
        await slashRelay.callTool(
          'experience.getMode',
          {},
          {
            scope: encodedSlashScope,
            mirror: 'omit',
            headers: {
              ...slashHeaders,
              [MOCK_MIRROR_HEADERS.branch]: encodeURIComponent('feat/other-branch')
            }
          }
        )
      ).code
    ).toBe('INVALID_HOST_CONTEXT')

    const cjkBranch = '功能/隔离分支'
    const cjkScope = trusted({ branch: cjkBranch })
    const cjkRelay = await attachRelay(cjkScope)
    // HTTP headers are ASCII-only, so the host scope JSON escapes non-ASCII
    // characters; parsing yields the raw branch string while the mirror header
    // stays percent-encoded.
    const cjkScopeHeader = JSON.stringify(cjkScope).replace(
      /[^\x00-\x7f]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
    )
    expect(cjkScopeHeader).not.toContain(cjkBranch)
    const cjkHeaders = {
      [MOCK_MIRROR_HEADERS.worktreeId]: encodeURIComponent(cjkScope.worktreeId!),
      [MOCK_MIRROR_HEADERS.runId]: encodeURIComponent(cjkScope.runId!),
      [MOCK_MIRROR_HEADERS.dispatchId]: encodeURIComponent(cjkScope.dispatchId!),
      [MOCK_MIRROR_HEADERS.callerKind]: encodeURIComponent(cjkScope.caller!.kind),
      [MOCK_MIRROR_HEADERS.callerId]: encodeURIComponent(cjkScope.caller!.id),
      [MOCK_MIRROR_HEADERS.branch]: encodeURIComponent(cjkBranch)
    }
    expect(
      okPayload(
        await cjkRelay.callTool(
          'experience.getMode',
          {},
          { scope: cjkScopeHeader, mirror: 'omit', headers: cjkHeaders }
        )
      ).mode
    ).toBe('bot')
  })

  it('S08-MCP-AC4 mode switch: only an authenticated user with write permission and independent trusted config permission may switch modes; Bot/Worker/unauthorized users are rejected', async () => {
    const providerNoSwitch = provider
    const providerWithSwitch = makeProvider({
      modeSwitch: { allowedUserIds: ['user-accept'] },
      storage: createMemoryOutboxStorage()
    })
    const providerAllowAll = makeProvider({
      modeSwitch: { allowAllUsers: true },
      storage: createMemoryOutboxStorage()
    })

    const noSwitchRelay = await attachRelay(userTrusted(), providerNoSwitch)
    expect(
      errorPayload(await noSwitchRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(okPayload(await noSwitchRelay.callTool('experience.getMode', {})).mode).toBe('bot')
    expect(toolNames(await noSwitchRelay.listTools())).not.toContain('experience.setMode')

    const userRelay = await attachRelay(userTrusted(), providerWithSwitch)
    expect(toolNames(await userRelay.listTools())).toContain('experience.setMode')
    expect(okPayload(await userRelay.callTool('experience.setMode', { mode: 'human' })).mode).toBe(
      'human'
    )
    expect(okPayload(await userRelay.callTool('experience.getMode', {})).mode).toBe('human')
    const humanTools = toolNames(await userRelay.listTools())
    expect(humanTools).toContain('experience.decide')
    expect(humanTools).toContain('experience.promote')
    expect(humanTools).toContain('experience.setMode')
    expect(okPayload(await userRelay.callTool('experience.setMode', { mode: 'bot' })).mode).toBe(
      'bot'
    )
    expect(okPayload(await userRelay.callTool('experience.getMode', {})).mode).toBe('bot')

    const botRelay = await attachRelay(trusted(), providerWithSwitch)
    expect(
      errorPayload(await botRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(
      errorPayload(await botRelay.callTool('experience.setMode', { mode: 'bot' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(okPayload(await botRelay.callTool('experience.getMode', {})).mode).toBe('bot')

    const allowAllBotRelay = await attachRelay(trusted(), providerAllowAll)
    expect(
      errorPayload(await allowAllBotRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')

    const workerRelay = await attachRelay(
      trusted({ caller: WORKER_CALLER }),
      providerWithSwitch
    )
    expect(
      errorPayload(await workerRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('CALLER_UNAUTHORIZED')
    expect(
      errorPayload(await workerRelay.callTool('experience.setMode', { mode: 'bot' })).code
    ).toBe('CALLER_UNAUTHORIZED')

    const otherBotRelay = await attachRelay(
      trusted({ caller: { kind: 'bot', id: OTHER_BOT } }),
      providerWithSwitch
    )
    expect(
      errorPayload(await otherBotRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')

    const otherUserRelay = await attachRelay(
      userTrusted({ caller: { kind: 'user', id: 'user-other' } }),
      providerWithSwitch
    )
    expect(
      errorPayload(await otherUserRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(okPayload(await otherUserRelay.callTool('experience.getMode', {})).mode).toBe('bot')

    const readOnlyAllowedRelay = await attachRelay(
      userTrusted({
        permissions: {
          botPrivate: 'ro',
          botProject: 'none',
          projectShared: 'none',
          sessionScratch: 'none'
        }
      }),
      providerWithSwitch
    )
    expect(
      errorPayload(await readOnlyAllowedRelay.callTool('experience.setMode', { mode: 'human' }))
        .code
    ).toBe('PERMISSION_DENIED')
    expect(okPayload(await readOnlyAllowedRelay.callTool('experience.getMode', {})).mode).toBe(
      'bot'
    )

    const allowAllUserRelay = await attachRelay(
      userTrusted({ caller: { kind: 'user', id: 'user-other' } }),
      providerAllowAll
    )
    expect(
      okPayload(await allowAllUserRelay.callTool('experience.setMode', { mode: 'human' })).mode
    ).toBe('human')
    expect(
      okPayload(await allowAllUserRelay.callTool('experience.setMode', { mode: 'bot' })).mode
    ).toBe('bot')
    const allowAllBotCalls = vi.spyOn(providerAllowAll.experienceAcceptance, 'handleHostCall')
    expect(
      errorPayload(await allowAllBotRelay.callTool('experience.setMode', { mode: 'human' })).code
    ).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(allowAllBotCalls).toHaveBeenCalledTimes(0)
    expect(okPayload(await allowAllBotRelay.callTool('experience.getMode', {})).mode).toBe('bot')
  })

  it('S08-MCP-AC5 single-dispatch grant: designated user can only use listed acceptance operations on D1; old tools, setMode, other dispatches, other principals, and other Bank/scope stay closed with zero side effects', async () => {
    const sdStorage = createMemoryOutboxStorage()
    const sdProvider = makeProvider({
      providerId: 'provider-a',
      botConfig: { memoryBankId: 'bank-a' },
      storage: sdStorage,
      relayMcp: RELAY_OPTIONS
    })
    const sdScope = createMockHostTrustedContext({
      botId: 'bot-a',
      caller: USER_ACCEPT,
      projectKey: 'proj-p-hash16',
      worktreeId: 'wt-w1',
      runId: 'run-r1',
      dispatchId: 'dispatch-d1',
      permissions: {
        botPrivate: 'rw',
        botProject: 'none',
        projectShared: 'none',
        sessionScratch: 'none'
      }
    })
    const namespaceKey = `provider-a|${server.baseUrl}|bank-a|proj-p-hash16`
    await sdStorage.set(EXPERIENCE_ACCEPTANCE_STORAGE_KEY, {
      version: 1,
      namespaces: { [namespaceKey]: { mode: 'human', decisions: {} } }
    })
    const jia = seedExperience(server, sdScope, 'jia', 'S08-SD-JIA topic', {
      bankId: 'bank-a',
      providerId: 'provider-a'
    })
    const d2Scope = createMockHostTrustedContext({
      ...sdScope,
      dispatchId: 'dispatch-d2',
      worktreeId: 'wt-w1',
      runId: 'run-r1'
    })
    const d2Doc = seedExperience(server, d2Scope, 'd2-doc', 'S08-SD-D2 topic', {
      bankId: 'bank-a',
      providerId: 'provider-a'
    })
    const bankBScope = createMockHostTrustedContext({
      ...sdScope,
      botId: 'bot-b',
      worktreeId: 'wt-w1',
      runId: 'run-r1',
      dispatchId: 'dispatch-d1'
    })
    const otherBankDoc = seedExperience(server, bankBScope, 'bank-b-doc', 'S08-SD-BANKB topic', {
      bankId: 'bank-b',
      providerId: 'provider-a'
    })
    const d4Scope = createMockHostTrustedContext({
      ...sdScope,
      worktreeId: 'wt-w2',
      runId: 'run-r4',
      dispatchId: 'dispatch-d4'
    })
    const otherPrincipalScope = createMockHostTrustedContext({
      ...sdScope,
      caller: { kind: 'user', id: 'user-other' }
    })
    const otherProjectScope = createMockHostTrustedContext({
      ...sdScope,
      projectKey: 'proj-other'
    })
    const botBScope = createMockHostTrustedContext({
      ...sdScope,
      botId: 'bot-b'
    })

    const config = await sdProvider.getSessionMcpConfig(
      mockHostV1ToMemoryScopeContext(sdScope)
    )
    expect(config).not.toBeNull()
    expect(config?.headers?.authorization).toMatch(/^Bearer [A-Za-z0-9_-]{32,}$/)
    expect(JSON.stringify(config)).not.toContain(ADMIN_TOKEN)

    const grant: MockHostRelayGrant = {
      allowedTools: [
        'experience.list',
        'experience.getMode',
        'experience.decide',
        'experience.promote'
      ],
      dispatch: { botId: 'bot-a', runId: 'run-r1', dispatchId: 'dispatch-d1' },
      principal: { kind: 'user', id: 'user-accept' }
    }
    const relay = new MockHostRelay(config!, sdScope, grant)

    const listed = okPayload(await relay.callTool('experience.list', {}))
    const items = listed.items as { documentId: string }[]
    expect(items.map((item) => item.documentId)).toEqual([jia])
    expect(items.map((item) => item.documentId)).not.toContain(d2Doc)
    expect(items.map((item) => item.documentId)).not.toContain(otherBankDoc)
    expect(okPayload(await relay.callTool('experience.getMode', {})).mode).toBe('human')
    expect(
      okPayload(
        await relay.callTool('experience.decide', {
          documentId: jia,
          decision: 'accept'
        })
      ).item
    ).toMatchObject({ documentId: jia, decision: 'accepted' })
    const promoted = okPayload(await relay.callTool('experience.promote', {}))
    expect(promoted).toMatchObject({ ok: true, hasFailures: false, allAcceptedPromoted: true })
    expect((promoted.items as { documentId: string }[]).map((i) => i.documentId)).toEqual([jia])
    expect(tagsOfDocument(server, 'bank-a', jia)).not.toContain('wip')
    expect(tagsOfDocument(server, 'bank-a', d2Doc)).toContain('wip')
    expect(tagsOfDocument(server, 'bank-b', otherBankDoc)).toContain('wip')

    const forwardedBefore = relay.forwardedCount
    const requestsBefore = server.requests.length + server.mcpRequests.length
    const deniedHostCalls: [string, Record<string, unknown>, MockHostRelayGrant?][] = [
      ['recall', { query: 'x' }],
      ['retain', { content: 'x' }],
      ['experience.setMode', { mode: 'bot' }]
    ]
    for (const [tool, args] of deniedHostCalls) {
      const denied = await relay.callTool(tool, args)
      expect(denied.status).toBe(403)
      const body = denied.json as Record<string, unknown>
      expect(body).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(String(body.reason)).toMatch(/tool_not_authorized|dispatch_not_authorized|principal_not_authorized/)
    }
    const deniedOtherDispatch = await relay.callTool(
      'experience.list',
      {},
      { scope: d4Scope }
    )
    expect(deniedOtherDispatch.status).toBe(403)
    expect((deniedOtherDispatch.json as Record<string, unknown>).reason).toBe(
      'dispatch_not_authorized'
    )
    const deniedOtherPrincipal = await relay.callTool(
      'experience.list',
      {},
      { scope: otherPrincipalScope }
    )
    expect(deniedOtherPrincipal.status).toBe(403)
    expect((deniedOtherPrincipal.json as Record<string, unknown>).reason).toBe(
      'principal_not_authorized'
    )
    expect(relay.forwardedCount).toBe(forwardedBefore)
    expect(server.requests.length + server.mcpRequests.length).toBe(requestsBefore)
    expect(relay.rejectedRequests.length).toBeGreaterThanOrEqual(5)

    // Direct plugin entry with the same relay credential and trusted scope:
    // the plugin independently enforces its own boundary (it does not rely on
    // the host relay having already intercepted a request).
    const direct = new MockHostRelay(config!, sdScope)
    const directHandleSpy = vi.spyOn(sdProvider.experienceAcceptance, 'handleHostCall')
    const directMcpBefore = server.mcpRequests.length
    const directRequestsBefore = server.requests.length
    for (const tool of ['recall', 'retain']) {
      const res = await direct.callTool(tool, { query: 'x', content: 'x' })
      const code = pendingExperienceError(res)
      expect(['CALLER_UNAUTHORIZED', 'PERMISSION_DENIED']).toContain(code)
    }
    expect(server.mcpRequests.length).toBe(directMcpBefore)
    expect(server.requests.length).toBe(directRequestsBefore)

    const setMode = await direct.callTool('experience.setMode', { mode: 'bot' })
    expect(errorPayload(setMode).code).toBe('MODE_SWITCH_UNAUTHORIZED')
    expect(okPayload(await direct.callTool('experience.getMode', {})).mode).toBe('human')

    const directCallsBefore = directHandleSpy.mock.calls.length
    for (const alteredScope of [d4Scope, d2Scope, botBScope]) {
      const beforeRequests = server.requests.length + server.mcpRequests.length
      const res = await direct.callTool('experience.list', {}, { scope: alteredScope })
      expect(pendingExperienceError(res)).toBe('INVALID_HOST_CONTEXT')
      expect(directHandleSpy).toHaveBeenCalledTimes(directCallsBefore)
      expect(server.requests.length + server.mcpRequests.length).toBe(beforeRequests)
    }

    const otherProject = await direct.callTool(
      'experience.list',
      {},
      { scope: otherProjectScope }
    )
    expect(okPayload(otherProject).items).toEqual([])
    expect(tagsOfDocument(server, 'bank-a', d2Doc)).toContain('wip')
    expect(tagsOfDocument(server, 'bank-b', otherBankDoc)).toContain('wip')
  })
})
