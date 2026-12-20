import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  CHAT_ISOLATION_DENIED_TAG,
  ChatIsolationError,
  DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS,
  DEFAULT_RELAY_AUTH_HEADER,
  HindsightMemoryProvider,
  buildReadFilter,
  isVisibleToIsolation,
  isolationObservationScopes,
  isolationRetainTags,
  nonOwnerIsolationTag,
  resolveChatIsolation,
  runBeforeTurnFallbackChain,
  sharedChannelIsolationTag,
  type HindsightHttpClient,
  type MemoryChatVisibility,
  type MemoryScopeContext,
  type MemoryScopePermissions
} from './index.js'
import {
  createMockHostTrustedContext,
  type MockHostV1Context
} from './testing/mock-experience-host.js'
import {
  createMockHostRelay,
  type MockMcpResponse
} from './testing/mock-host-relay.js'

const BOT = 'reviewer'
const BANK = `orca::bot::${BOT}`
const RELAY_OPTIONS = {
  relayAuth: {
    headerName: DEFAULT_RELAY_AUTH_HEADER,
    bindSessionId: true,
    bindDispatchId: true
  }
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function restrictedPermissions(sessionScratch: 'rw' | 'ro' | 'none' = 'rw'): MemoryScopePermissions {
  return {
    botPrivate: 'none',
    botProject: 'none',
    projectShared: 'none',
    sessionScratch
  }
}

function ownerPermissions(): MemoryScopePermissions {
  return {
    botPrivate: 'rw',
    botProject: 'rw',
    projectShared: 'ro',
    sessionScratch: 'rw'
  }
}

function baseScope(overrides: Partial<MemoryScopeContext> = {}): MemoryScopeContext {
  return {
    botId: BOT,
    botName: 'Reviewer',
    actorId: 'actor-1',
    projectKey: 'orca-app',
    projectName: 'Orca App',
    sessionId: 'sess-42',
    lineageRootId: 'sess-42',
    sessionRole: 'bot-chat',
    permissions: ownerPermissions(),
    ...overrides
  }
}

function sharedChannelScope(
  overrides: Partial<MemoryScopeContext> = {}
): MemoryScopeContext {
  return baseScope({
    chatVisibility: 'shared-channel',
    isSharedChannel: true,
    externalWorkspaceId: 'T1',
    externalChannelId: 'C1',
    requesterId: 'U2',
    isOwnerRequester: false,
    permissions: restrictedPermissions('rw'),
    ...overrides
  })
}

function nonOwnerScope(overrides: Partial<MemoryScopeContext> = {}): MemoryScopeContext {
  return baseScope({
    chatVisibility: 'non-owner',
    isSharedChannel: false,
    externalWorkspaceId: 'T1',
    externalChannelId: 'C1',
    requesterId: 'U2',
    isOwnerRequester: false,
    permissions: restrictedPermissions('rw'),
    ...overrides
  })
}

function mockChatScope(
  overrides: Parameters<typeof createMockHostTrustedContext>[0] = {}
): MockHostV1Context {
  return createMockHostTrustedContext({
    botId: BOT,
    caller: { kind: 'bot', id: BOT },
    permissions: restrictedPermissions('rw'),
    chatVisibility: 'shared-channel',
    isSharedChannel: true,
    externalWorkspaceId: 'T1',
    externalChannelId: 'C1',
    requesterId: 'U2',
    isOwnerRequester: false,
    ...overrides
  })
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

function errorPayload(res: MockMcpResponse): { code: string; message: string } {
  const { payload, isError } = toolResult(res)
  expect(payload.ok).toBe(false)
  expect(isError).toBe(true)
  return payload.error as { code: string; message: string }
}

function toolNames(res: MockMcpResponse): string[] {
  const result = (res.json as Record<string, unknown>).result as Record<string, unknown>
  return ((result.tools as { name: string }[] | undefined) ?? []).map((tool) => tool.name)
}

describe('shared-channel and non-owner memory isolation', () => {
  let server: MockHindsightServer
  let endpoint: string
  let providers: HindsightMemoryProvider[] = []

  beforeEach(async () => {
    server = new MockHindsightServer()
    endpoint = await server.start()
    providers = []
  })

  afterEach(async () => {
    for (const provider of providers) {
      await provider.closeExperienceMcpServer()
    }
    await server.stop()
  })

  function makeProvider(
    options: Partial<ConstructorParameters<typeof HindsightMemoryProvider>[0]> = {}
  ): HindsightMemoryProvider {
    const provider = new HindsightMemoryProvider({
      adminConfig: { endpoint },
      ...options
    })
    providers.push(provider)
    return provider
  }

  function pushMemory(
    documentId: string,
    content: string,
    tags: string[],
    metadata: Record<string, string> = {}
  ): void {
    const bank = server.banks.get(BANK)
    if (!bank) {
      throw new Error(`Expected seeded bank ${BANK}`)
    }
    bank.memories.push({
      id: `seed-${bank.memories.length + 1}-${documentId}`,
      content,
      documentId,
      tags,
      metadata
    })
  }

  async function ensureBank(provider: HindsightMemoryProvider): Promise<void> {
    await provider.client.ensureMemoryBank(BANK)
  }

  it('declares sharedChannelIsolation capability in descriptor and plugin manifest', () => {
    const provider = makeProvider()
    expect(provider.descriptor.capabilities).toMatchObject({
      sharedChannelIsolation: true
    })

    const manifestPath = resolve(import.meta.dirname, '../orca-plugin.json')
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isRecord(manifest) || !isRecord(manifest.contributes)) {
      throw new Error('Expected manifest object with contributes')
    }
    const providersField = Array.isArray(manifest.contributes.memoryProviders)
      ? manifest.contributes.memoryProviders.filter(isRecord)
      : []
    const [descriptor] = providersField
    expect((descriptor.capabilities as Record<string, unknown>).sharedChannelIsolation).toBe(true)
  })

  it('keeps private-home baseline isolation unchanged', () => {
    const ctx = baseScope({ chatVisibility: 'private-home' })
    const legacyCtx = baseScope()
    for (const candidate of [ctx, legacyCtx]) {
      expect(resolveChatIsolation(candidate)).toEqual({ kind: 'baseline' })
      expect(isolationRetainTags(candidate)).toEqual(['scope:private', 'project:orca-app'])
      expect(isolationObservationScopes(candidate)).toEqual([['project:orca-app']])

      const filter = buildReadFilter(candidate)
      expect(filter.tag_groups).toBeDefined()
      expect(filter.tags).toEqual(['project:orca-app'])
      expect(filter.isolationTag).toBeUndefined()
      expect(isVisibleToIsolation(['scope:private', 'project:orca-app'], filter)).toBe(true)
      expect(isVisibleToIsolation(['scope:private', 'project:orca-app', 'wip'], filter)).toBe(false)
    }
  })

  it('keeps private-home beforeTurn/afterTurn baseline behavior intact', async () => {
    const provider = makeProvider()
    await ensureBank(provider)
    pushMemory('owner-doc', 'Private owner convention: freeze releases every Wednesday', [
      'scope:private',
      'project:orca-app'
    ])

    const turn = await provider.beforeTurn({
      ctx: baseScope({ chatVisibility: 'private-home' }),
      userText: 'freeze releases',
      timeoutMs: 1000
    })
    expect(turn?.formattedContext).toContain('freeze releases every Wednesday')

    const ctx = baseScope({ chatVisibility: 'private-home', sessionId: 'sess-private-home' })
    await provider.afterTurn({
      ctx,
      turnId: 't-home-1',
      messages: [{ role: 'user', text: 'Private home turn freeze releases' }],
      outcome: 'completed'
    })
    const memories = server.banks.get(BANK)?.memories ?? []
    const retained = memories.find((memory) => memory.content.includes('Private home turn'))
    expect(retained?.tags).toEqual(['scope:private', 'project:orca-app'])
    expect(retained?.observationScopes).toEqual([['project:orca-app']])
  })

  it('computes deterministic, domain-separated isolation tags', () => {
    const chA = sharedChannelIsolationTag('T1', 'C1')
    const chARepeat = sharedChannelIsolationTag('T1', 'C1')
    const chB = sharedChannelIsolationTag('T1', 'C2')
    const chOtherWorkspace = sharedChannelIsolationTag('T2', 'C1')
    expect(chA).toMatch(/^shared-ch:[0-9a-f]{24}$/)
    expect(chA).toBe(chARepeat)
    expect(chA).not.toBe(chB)
    expect(chA).not.toBe(chOtherWorkspace)

    const u2 = nonOwnerIsolationTag('T1', 'C1', 'U2')
    const u3 = nonOwnerIsolationTag('T1', 'C1', 'U3')
    expect(u2).toMatch(/^nonowner:[0-9a-f]{24}$/)
    expect(u2).not.toBe(u3)
    expect(u2).not.toBe(chA)
  })

  it('fails closed for unknown visibility, missing identity, invalid verification and sessionScratch none', () => {
    const unknownVisibility = sharedChannelScope({
      chatVisibility: 'unknown',
      isSharedChannel: false,
      isOwnerRequester: false,
      permissions: restrictedPermissions('none')
    })
    expect(resolveChatIsolation(unknownVisibility).kind).toBe('fail-closed')

    const invalidVisibility = sharedChannelScope({
      chatVisibility: 'public' as MemoryChatVisibility
    })
    expect(resolveChatIsolation(invalidVisibility).kind).toBe('fail-closed')

    for (const missing of [
      sharedChannelScope({ externalWorkspaceId: undefined }),
      sharedChannelScope({ externalChannelId: undefined }),
      sharedChannelScope({ requesterId: undefined }),
      nonOwnerScope({ requesterId: '   ' })
    ]) {
      expect(resolveChatIsolation(missing).kind).toBe('fail-closed')
    }

    expect(resolveChatIsolation(sharedChannelScope({ permissions: restrictedPermissions('none') })).kind).toBe(
      'fail-closed'
    )
    expect(
      resolveChatIsolation(
        sharedChannelScope({
          permissions: { botPrivate: 'none', botProject: 'none', projectShared: 'none', sessionScratch: undefined as never }
        })
      ).kind
    ).toBe('fail-closed')

    // Unverified shared-channel / non-owner flags fail closed.
    expect(resolveChatIsolation(sharedChannelScope({ isSharedChannel: false })).kind).toBe(
      'fail-closed'
    )
    expect(resolveChatIsolation(sharedChannelScope({ isOwnerRequester: undefined })).kind).toBe(
      'fail-closed'
    )
    expect(
      resolveChatIsolation(nonOwnerScope({ isOwnerRequester: true })).kind
    ).toBe('fail-closed')
    expect(
      resolveChatIsolation(nonOwnerScope({ isSharedChannel: true })).kind
    ).toBe('fail-closed')

    // Permissions botPrivate none without any chat visibility also fails closed.
    expect(
      resolveChatIsolation(
        baseScope({
          chatVisibility: undefined,
          permissions: restrictedPermissions('rw')
        })
      ).kind
    ).toBe('fail-closed')

    expect(isolationRetainTags(unknownVisibility)).toEqual([CHAT_ISOLATION_DENIED_TAG])
    expect(isolationObservationScopes(unknownVisibility)).toEqual([[CHAT_ISOLATION_DENIED_TAG]])
    const filter = buildReadFilter(unknownVisibility)
    expect(filter.denyAll).toBe(true)
    expect(isVisibleToIsolation([CHAT_ISOLATION_DENIED_TAG], filter)).toBe(false)
    expect(isVisibleToIsolation(['scope:private', 'project:orca-app'], filter)).toBe(false)
  })

  it('isolates verified shared-channel writes, recall and reflect to the channel tag only', async () => {
    const provider = makeProvider()
    await ensureBank(provider)
    const channelA = sharedChannelIsolationTag('T1', 'C1')
    const channelB = sharedChannelIsolationTag('T1', 'C2')
    const ownerTag = sharedChannelIsolationTag('T2', 'C1')

    pushMemory('owner-secret', 'owner-secret freeze release plan', [
      'scope:private',
      'project:orca-app'
    ])
    pushMemory('wip-secret', 'wip-secret worktree scratch', [
      'scope:private',
      'wip',
      'run:R1',
      'worktree:W1:R1'
    ])
    pushMemory('ch-a-doc', 'channel-a memory visible only here', [channelA])
    pushMemory('ch-b-doc', 'channel-b memory visible only here', [channelB])
    pushMemory('other-ws-doc', 'other-workspace channel memory', [ownerTag])

    const ctxA = sharedChannelScope({ sessionId: 'sess-ch-a' })
    const ctxB = sharedChannelScope({ externalChannelId: 'C2', sessionId: 'sess-ch-b' })

    const beforeA = await provider.beforeTurn({
      ctx: ctxA,
      userText: 'channel',
      timeoutMs: 1000
    })
    expect(beforeA?.formattedContext).toContain('channel-a memory visible only here')
    expect(beforeA?.formattedContext).not.toContain('owner-secret')
    expect(beforeA?.formattedContext).not.toContain('wip-secret')
    expect(beforeA?.formattedContext).not.toContain('channel-b memory')
    expect(beforeA?.formattedContext).not.toContain('other-workspace')

    const recalledA = await provider.recall({ ctx: ctxA, query: 'channel-a' })
    expect(recalledA.items.some((item) => item.content.includes('channel-a memory'))).toBe(true)
    for (const item of recalledA.items) {
      expect(item.content).not.toContain('owner-secret')
      expect(item.content).not.toContain('wip-secret')
      expect(item.content).not.toContain('channel-b memory')
      expect(item.content).not.toContain('other-workspace')
      expect(item.metadata?.tags).toEqual([channelA])
    }

    // Caller-supplied tags must not widen restricted reads.
    const forcedTags = await provider.recall({
      ctx: ctxA,
      query: 'owner-secret',
      tags: ['scope:private', 'project:orca-app']
    })
    expect(forcedTags.items.length).toBeGreaterThan(0)
    for (const item of forcedTags.items) {
      expect(item.content).not.toContain('owner-secret')
      expect(item.metadata?.tags).toEqual([channelA])
    }

    // Channel B cannot read channel A memories.
    const recalledB = await provider.recall({ ctx: ctxB, query: 'channel-a' })
    expect(recalledB.items.some((item) => item.content.includes('channel-a memory'))).toBe(false)
    for (const item of recalledB.items) {
      expect(item.content).not.toContain('channel-a memory')
      expect(item.content).not.toContain('owner-secret')
    }
    const beforeB = await provider.beforeTurn({
      ctx: ctxB,
      userText: 'channel',
      timeoutMs: 1000
    })
    expect(beforeB?.formattedContext ?? '').not.toContain('channel-a memory')
    expect(beforeB?.formattedContext ?? '').not.toContain('owner-secret')

    // afterTurn writes only the channel tag + channel observation scope.
    await provider.afterTurn({
      ctx: ctxA,
      turnId: 't-ch-1',
      messages: [{ role: 'user', text: 'Remember CHANNEL-A-TURN-MARKER' }],
      outcome: 'completed'
    })
    const turnMemory = (server.banks.get(BANK)?.memories ?? []).find((memory) =>
      memory.content.includes('CHANNEL-A-TURN-MARKER')
    )
    expect(turnMemory).toBeDefined()
    expect(turnMemory?.tags).toEqual([channelA])
    expect(turnMemory?.observationScopes).toEqual([[channelA]])
    expect(turnMemory?.metadata.scope).toBeUndefined()
    expect(turnMemory?.metadata.projectKey).toBeUndefined()
    expect(turnMemory?.metadata.runId).toBeUndefined()
    expect(turnMemory?.metadata.batchTag).toBeUndefined()
    expect(turnMemory?.metadata.chatVisibility).toBe('shared-channel')
    for (const forbidden of ['scope:private', 'project:orca-app', 'wip', 'worktree:W1', 'run:R1']) {
      expect(turnMemory?.tags).not.toContain(forbidden)
    }

    // Explicit write uses the same channel domain.
    const written = await provider.write({
      ctx: ctxA,
      content: 'Shared channel explicit write'
    })
    expect(written.id?.startsWith(`${channelA}::note::`)).toBe(true)
    const writtenMemory = (server.banks.get(BANK)?.memories ?? []).find((memory) =>
      memory.content.includes('Shared channel explicit write')
    )
    expect(writtenMemory?.tags).toEqual([channelA])
    expect(writtenMemory?.observationScopes).toEqual([[channelA]])
    expect(writtenMemory?.metadata.scope).toBeUndefined()
    expect(writtenMemory?.metadata.projectKey).toBeUndefined()

    // Channel A never sees channel B's explicit write, and vice versa.
    await provider.write({ ctx: ctxB, content: 'Channel B exclusive note' })
    const recalledAAfterB = await provider.recall({ ctx: ctxA, query: 'Channel B exclusive' })
    expect(recalledAAfterB.items.some((item) => item.content.includes('Channel B exclusive'))).toBe(
      false
    )
    const recalledBAfterB = await provider.recall({ ctx: ctxB, query: 'Channel B exclusive' })
    expect(recalledBAfterB.items.some((item) => item.content.includes('Channel B exclusive'))).toBe(
      true
    )
    expect(recalledBAfterB.items.some((item) => item.content.includes('channel-a memory'))).toBe(
      false
    )
  })

  it('isolates verified non-owner chats per requester without exposing owner memory', async () => {
    const provider = makeProvider()
    await ensureBank(provider)
    const u2Tag = nonOwnerIsolationTag('T1', 'C1', 'U2')
    const u3Tag = nonOwnerIsolationTag('T1', 'C1', 'U3')

    pushMemory('owner-secret', 'owner-secret non-owner hidden content', [
      'scope:private',
      'project:orca-app'
    ])
    pushMemory('u2-doc', 'requester-u2 private direct note', [u2Tag])
    pushMemory('u3-doc', 'requester-u3 private direct note', [u3Tag])

    const ctxU2 = nonOwnerScope({ requesterId: 'U2', sessionId: 'sess-u2' })
    const ctxU3 = nonOwnerScope({ requesterId: 'U3', sessionId: 'sess-u3' })

    const beforeU2 = await provider.beforeTurn({
      ctx: ctxU2,
      userText: 'note',
      timeoutMs: 1000
    })
    expect(beforeU2?.formattedContext).toContain('requester-u2 private direct note')
    expect(beforeU2?.formattedContext).not.toContain('requester-u3')
    expect(beforeU2?.formattedContext).not.toContain('owner-secret')

    const recalledU2 = await provider.recall({ ctx: ctxU2, query: 'note' })
    expect(recalledU2.items.some((item) => item.content.includes('requester-u2'))).toBe(true)
    expect(recalledU2.items.some((item) => item.content.includes('requester-u3'))).toBe(false)
    expect(recalledU2.items.some((item) => item.content.includes('owner-secret'))).toBe(false)
    for (const item of recalledU2.items) {
      expect(item.metadata?.tags).toEqual([u2Tag])
    }

    const recalledU3 = await provider.recall({ ctx: ctxU3, query: 'note' })
    expect(recalledU3.items.some((item) => item.content.includes('requester-u2'))).toBe(false)
    expect(recalledU3.items.some((item) => item.content.includes('owner-secret'))).toBe(false)

    const writtenU2 = await provider.write({
      ctx: ctxU2,
      content: 'U2 requester direct write'
    })
    expect(writtenU2.id?.startsWith(`${u2Tag}::note::`)).toBe(true)
    const writtenU2Memory = (server.banks.get(BANK)?.memories ?? []).find((memory) =>
      memory.content.includes('U2 requester direct write')
    )
    expect(writtenU2Memory?.tags).toEqual([u2Tag])
    expect(writtenU2Memory?.observationScopes).toEqual([[u2Tag]])
    expect(writtenU2Memory?.metadata.scope).toBeUndefined()
    expect(writtenU2Memory?.metadata.projectKey).toBeUndefined()

    const ctxU2RecallU3 = await provider.recall({ ctx: ctxU3, query: 'U2 requester direct write' })
    expect(ctxU2RecallU3.items.some((item) => item.content.includes('U2 requester direct write'))).toBe(
      false
    )

    // Shared-channel tag domain is distinct from non-owner requester domains.
    const shared = sharedChannelScope({ requesterId: 'U2' })
    const recalledShared = await provider.recall({ ctx: shared, query: 'note' })
    expect(recalledShared.items.some((item) => item.content.includes('requester-u2'))).toBe(false)
    expect(recalledShared.items.some((item) => item.content.includes('owner-secret'))).toBe(false)

    await provider.afterTurn({
      ctx: ctxU2,
      turnId: 't-u2-1',
      messages: [{ role: 'user', text: 'Remember REQUESTER-U2-TURN' }],
      outcome: 'completed'
    })
    const u2TurnMemory = (server.banks.get(BANK)?.memories ?? []).find((memory) =>
      memory.content.includes('REQUESTER-U2-TURN')
    )
    expect(u2TurnMemory?.tags).toEqual([u2Tag])
    expect(u2TurnMemory?.observationScopes).toEqual([[u2Tag]])
  })

  it('fail-closed contexts skip beforeTurn/afterTurn and reject recall/write/forget/browse without HTTP calls', async () => {
    const provider = makeProvider()
    await ensureBank(provider)

    const cases: MemoryScopeContext[] = [
      sharedChannelScope({
        chatVisibility: 'unknown',
        isSharedChannel: false,
        isOwnerRequester: false,
        permissions: restrictedPermissions('none')
      }),
      sharedChannelScope({ externalWorkspaceId: undefined }),
      sharedChannelScope({ externalChannelId: undefined }),
      sharedChannelScope({ requesterId: undefined }),
      nonOwnerScope({ requesterId: '  ' }),
      sharedChannelScope({ permissions: restrictedPermissions('none') }),
      sharedChannelScope({ isSharedChannel: false }),
      sharedChannelScope({ isOwnerRequester: undefined }),
      nonOwnerScope({ isOwnerRequester: true }),
      baseScope({ permissions: restrictedPermissions('rw') })
    ]

    for (const ctx of cases) {
      const requestsBefore = server.requests.length
      const memoriesBefore = server.banks.get(BANK)?.memories.length ?? 0

      const turn = await provider.beforeTurn({ ctx, userText: 'anything', timeoutMs: 500 })
      expect(turn).toBeNull()
      expect(await provider.recall({ ctx, query: 'anything' })).toEqual({ items: [] })
      await provider.afterTurn({
        ctx,
        turnId: `t-fail-${requestsBefore}`,
        messages: [{ role: 'user', text: 'must not write' }],
        outcome: 'completed'
      })
      await expect(provider.write({ ctx, content: 'must not write' })).rejects.toBeInstanceOf(
        ChatIsolationError
      )
      await expect(provider.forget({ ctx, queryOrUri: 'anything' })).rejects.toBeInstanceOf(
        ChatIsolationError
      )
      await expect(provider.browse({ ctx })).rejects.toBeInstanceOf(ChatIsolationError)

      expect(server.requests.length).toBe(requestsBefore)
      expect(server.banks.get(BANK)?.memories.length ?? 0).toBe(memoriesBefore)
    }
  })

  it('fails closed for private-home when the host sets botPrivate none', async () => {
    const ctx = sharedChannelScope({
      chatVisibility: 'private-home',
      permissions: restrictedPermissions('rw')
    })
    expect(resolveChatIsolation(ctx).kind).toBe('fail-closed')
    expect(isolationRetainTags(ctx)).toEqual([CHAT_ISOLATION_DENIED_TAG])
    expect(isolationObservationScopes(ctx)).toEqual([[CHAT_ISOLATION_DENIED_TAG]])
    expect(buildReadFilter(ctx).denyAll).toBe(true)

    const provider = makeProvider()
    await ensureBank(provider)
    const requestsBefore = server.requests.length
    const memoriesBefore = server.banks.get(BANK)?.memories.length ?? 0

    expect(await provider.beforeTurn({ ctx, userText: 'anything', timeoutMs: 500 })).toBeNull()
    expect(await provider.recall({ ctx, query: 'anything' })).toEqual({ items: [] })
    await provider.afterTurn({
      ctx,
      turnId: 't-private-home-none',
      messages: [{ role: 'user', text: 'must not write' }],
      outcome: 'completed'
    })
    await expect(provider.write({ ctx, content: 'must not write' })).rejects.toBeInstanceOf(
      ChatIsolationError
    )
    expect(server.requests.length).toBe(requestsBefore)
    expect(server.banks.get(BANK)?.memories.length ?? 0).toBe(memoriesBefore)
  })

  it('skips bank-wide pages in the fallback chain for restricted chat filters', async () => {
    const filter = buildReadFilter(sharedChannelScope())
    const tag = sharedChannelIsolationTag('T1', 'C1')
    let reflectText: string | null = 'restricted reflect'
    const searchPages = vi.fn(async () => {
      throw new Error('pages must not be queried in restricted chats')
    })
    const reflect = vi.fn(async () => ({
      text: reflectText,
      based_on: { memories: [] }
    }))
    const recall = vi.fn(async () => ({
      results: [{ text: 'shared channel memory', tags: [tag] }]
    }))
    const client = { searchPages, reflect, recall } as unknown as HindsightHttpClient

    const reflectOutcome = await runBeforeTurnFallbackChain({
      client,
      bankId: BANK,
      filter,
      userText: 'hello',
      mode: 'auto',
      defaultTimeoutMs: 500
    })
    expect(reflectOutcome.result?.strategyUsed).toBe('reflect')
    expect(searchPages).not.toHaveBeenCalled()
    expect(reflect).toHaveBeenCalledTimes(1)

    // When reflect yields no text, the chain goes straight to recall.
    reflectText = null
    const recallOutcome = await runBeforeTurnFallbackChain({
      client,
      bankId: BANK,
      filter,
      userText: 'hello',
      mode: 'auto',
      defaultTimeoutMs: 500
    })
    expect(recallOutcome.result?.strategyUsed).toBe('recall')
    expect(recall).toHaveBeenCalledTimes(1)
    expect(searchPages).not.toHaveBeenCalled()

    // Pages mode also bypasses pages and uses recall only in restricted chats.
    const pagesOutcome = await runBeforeTurnFallbackChain({
      client,
      bankId: BANK,
      filter,
      userText: 'hello',
      mode: 'pages',
      defaultTimeoutMs: 500
    })
    expect(pagesOutcome.result?.strategyUsed).toBe('recall')
    expect(searchPages).not.toHaveBeenCalled()
  })

  it('honors sessionScratch ro: reads allowed, writes rejected, no afterTurn persistence', async () => {
    const provider = makeProvider()
    await ensureBank(provider)
    const channelA = sharedChannelIsolationTag('T1', 'C1')
    pushMemory('ch-a-doc', 'channel-a ro readable memory', [channelA])
    pushMemory('owner-secret', 'owner-secret hidden in ro', [
      'scope:private',
      'project:orca-app'
    ])

    const ctxRo = sharedChannelScope({
      permissions: restrictedPermissions('ro'),
      sessionId: 'sess-ch-ro'
    })
    expect(resolveChatIsolation(ctxRo)).toMatchObject({
      kind: 'shared-channel',
      canRead: true,
      canWrite: false
    })

    const before = await provider.beforeTurn({
      ctx: ctxRo,
      userText: 'channel',
      timeoutMs: 1000
    })
    expect(before?.formattedContext).toContain('channel-a ro readable memory')
    expect(before?.formattedContext).not.toContain('owner-secret')

    const recalled = await provider.recall({ ctx: ctxRo, query: 'channel-a' })
    expect(recalled.items.some((item) => item.content.includes('channel-a ro readable'))).toBe(true)
    expect(recalled.items.some((item) => item.content.includes('owner-secret'))).toBe(false)

    const requestsBefore = server.requests.length
    const memoriesBefore = server.banks.get(BANK)?.memories.length ?? 0
    await expect(provider.write({ ctx: ctxRo, content: 'ro write must fail' })).rejects.toThrow(
      /sessionScratch only allows read/
    )
    await provider.afterTurn({
      ctx: ctxRo,
      turnId: 't-ro-1',
      messages: [{ role: 'user', text: 'ro afterTurn must not write' }],
      outcome: 'completed'
    })
    expect(server.requests.length).toBe(requestsBefore)
    expect(server.banks.get(BANK)?.memories.length ?? 0).toBe(memoriesBefore)

    const relay = await createMockHostRelay(
      makeProvider({ relayMcp: RELAY_OPTIONS }),
      mockChatScope({
        permissions: restrictedPermissions('ro'),
        sessionId: 'sess-ch-ro-mcp'
      })
    )
    expect(relay.config.toolOperations).toEqual([
      { name: 'recall', access: 'read', scope: 'sessionScratch' }
    ])
    expect(toolNames(await relay.listTools()).sort()).toEqual(['recall'])
    const deniedRetain = errorPayload(
      await relay.callTool('retain', { content: 'ro mcp write must fail' })
    )
    expect(deniedRetain.code).toBe('PERMISSION_DENIED')
  })

  it('restricted relay declares sessionScratch toolOperations, overrides caller read filters, and blocks forged identity args and experience tools', async () => {
    const provider = makeProvider({ relayMcp: RELAY_OPTIONS })
    const channelA = sharedChannelIsolationTag('T1', 'C1')
    const relay = await createMockHostRelay(provider, mockChatScope({ sessionId: 'sess-mcp-1' }))

    const operations = relay.config.toolOperations ?? []
    expect(operations.length).toBeGreaterThan(0)
    for (const operation of operations) {
      expect(operation.scope).toBe('sessionScratch')
      expect(['recall', 'reflect', 'retain']).toContain(operation.name)
    }
    expect(operations).toEqual(
      expect.arrayContaining([
        { name: 'recall', access: 'read', scope: 'sessionScratch' },
        { name: 'retain', access: 'write', scope: 'sessionScratch' }
      ])
    )
    expect(operations.some((operation) => operation.name.startsWith('experience.'))).toBe(false)

    expect(toolNames(await relay.listTools()).sort()).toEqual(['recall', 'retain'])

    // Caller-supplied read tags are replaced with the trusted channel tag filter.
    const recallRes = toolResult(
      await relay.callTool('recall', {
        query: 'anything',
        tags: ['scope:private', 'project:orca-app'],
        tags_match: 'any'
      })
    )
    const recallArgs = recallRes.payload.args as Record<string, unknown>
    expect(recallArgs.tags).toEqual([channelA])
    expect(recallArgs.tags_match).toBe('any_strict')
    expect(recallArgs.tag_groups).toBeUndefined()

    // Retain is forced into the channel tag + observation scope domain.
    const retainRes = toolResult(
      await relay.callTool('retain', {
        content: 'Shared channel MCP note',
        tags: ['scope:private', 'project:orca-app', 'wip'],
        observation_scopes: [['scope:private']],
        document_id: 'forged-doc-id',
        metadata: {
          scope: 'private',
          projectKey: 'proj-alpha',
          runId: 'R1',
          dispatchId: 'D1',
          custom: 'kept'
        }
      })
    )
    const retainArgs = retainRes.payload.args as Record<string, unknown>
    expect(retainArgs.tags).toEqual([channelA])
    expect(retainArgs.observation_scopes).toEqual([[channelA]])
    expect(String(retainArgs.document_id).startsWith(`${channelA}::`)).toBe(true)
    const metadata = retainArgs.metadata as Record<string, unknown>
    expect(metadata.scope).toBeUndefined()
    expect(metadata.projectKey).toBeUndefined()
    expect(metadata.runId).toBeUndefined()
    expect(metadata.dispatchId).toBeUndefined()
    expect(metadata.providerId).toBeUndefined()
    expect(metadata.bankId).toBeUndefined()
    expect(metadata.source).toBe('orca')
    expect(metadata.botId).toBe(BOT)
    expect(metadata.chatVisibility).toBe('shared-channel')
    expect(metadata.custom).toBe('kept')

    const stored = (server.banks.get(BANK)?.memories ?? []).find((memory) =>
      memory.content.includes('Shared channel MCP note')
    )
    expect(stored).toBeDefined()
    expect(stored?.tags).toEqual([channelA])
    expect(String(stored?.documentId).startsWith(`${channelA}::`)).toBe(true)

    // Experience acceptance / cross-project tools are denied in restricted chat.
    const acceptanceDenied = errorPayload(await relay.callTool('experience.list', {}))
    expect(acceptanceDenied.code).toBe('PERMISSION_DENIED')

    // Client/MCP arguments can never forge trusted chat identity fields.
    const mcpRequestsBefore = server.mcpRequests.length
    for (const forged of [
      { chatVisibility: 'private-home' },
      { isSharedChannel: false },
      { isOwnerRequester: true },
      { externalWorkspaceId: 'T-other' },
      { externalChannelId: 'C-other' },
      { requesterId: 'owner' },
      { CHATVISIBILITY: 'private-home' }
    ]) {
      const forgedError = errorPayload(
        await relay.callTool('recall', { query: 'anything', ...forged })
      )
      expect(forgedError.code).toBe('INVALID_REQUEST')
    }
    expect(server.mcpRequests.length).toBe(mcpRequestsBefore)
  })

  it('exposes reflect as sessionScratch read tool in restricted relay when configured', async () => {
    const provider = makeProvider({
      relayMcp: {
        ...RELAY_OPTIONS,
        toolOperations: [
          ...DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS,
          { name: 'reflect', access: 'read', scope: 'botPrivate' }
        ]
      }
    })
    const channelA = sharedChannelIsolationTag('T1', 'C1')
    const relay = await createMockHostRelay(provider, mockChatScope({ sessionId: 'sess-mcp-reflect' }))

    expect(relay.config.toolOperations).toEqual(
      expect.arrayContaining([
        { name: 'reflect', access: 'read', scope: 'sessionScratch' },
        { name: 'recall', access: 'read', scope: 'sessionScratch' },
        { name: 'retain', access: 'write', scope: 'sessionScratch' }
      ])
    )
    for (const operation of relay.config.toolOperations ?? []) {
      expect(operation.scope).toBe('sessionScratch')
    }

    const reflectRes = toolResult(
      await relay.callTool('reflect', {
        query: 'anything',
        tags: ['scope:private'],
        tag_groups: [{ tags: ['scope:private'], match: 'any_strict' }]
      })
    )
    const reflectArgs = reflectRes.payload.args as Record<string, unknown>
    expect(reflectArgs.tags).toEqual([channelA])
    expect(reflectArgs.tags_match).toBe('any_strict')
    expect(reflectArgs.tag_groups).toBeUndefined()
  })

  it('denies MCP access for fail-closed scopes and returns no toolOperations', async () => {
    const provider = makeProvider({ relayMcp: RELAY_OPTIONS })
    const failClosedScope = mockChatScope({
      chatVisibility: 'unknown',
      isSharedChannel: false,
      isOwnerRequester: false,
      permissions: restrictedPermissions('none'),
      sessionId: 'sess-mcp-fail-closed'
    })
    const relay = await createMockHostRelay(provider, failClosedScope)
    expect(relay.config.toolOperations).toEqual([])
    expect(toolNames(await relay.listTools())).toEqual([])

    const denied = errorPayload(await relay.callTool('recall', { query: 'anything' }))
    expect(denied.code).toBe('PERMISSION_DENIED')
    const deniedWrite = errorPayload(await relay.callTool('retain', { content: 'must not write' }))
    expect(deniedWrite.code).toBe('PERMISSION_DENIED')

    // Missing mirror identity fields with a restricted scope still fail closed.
    const missingIdentityScope = mockChatScope({
      externalWorkspaceId: undefined,
      sessionId: 'sess-mcp-missing-identity'
    })
    const missingRelay = await createMockHostRelay(provider, missingIdentityScope)
    expect(missingRelay.config.toolOperations).toEqual([])
    expect(
      errorPayload(await missingRelay.callTool('recall', { query: 'anything' })).code
    ).toBe('PERMISSION_DENIED')
  })

  it('decodes URI-encoded special-character chat identity headers and rejects tampered mirrors', async () => {
    const provider = makeProvider({ relayMcp: RELAY_OPTIONS })
    const specialScope = mockChatScope({
      chatVisibility: 'non-owner',
      isSharedChannel: false,
      isOwnerRequester: false,
      externalWorkspaceId: '团队 A/1',
      externalChannelId: '频道 #2+%',
      requesterId: '用户@example.com/测试',
      sessionId: 'sess-mcp-uri',
      worktreeId: '分支/W1',
      branch: 'feat/共享隔离'
    })
    const relay = await createMockHostRelay(provider, specialScope)
    expect(relay.config.toolOperations?.length).toBeGreaterThan(0)
    expect(
      relay.config.toolOperations?.every(
        (operation) => operation.scope === 'sessionScratch'
      )
    ).toBe(true)

    // HTTP headers are ByteStrings, so host scope JSON carries non-ASCII values as
    // \uXXXX escapes while the mirror identity headers are URI-encoded UTF-8.
    const asciiScopeJson = JSON.stringify(specialScope).replace(
      /[\u007f-\uffff]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    )
    const identityHeaders = {
      'x-orca-memory-chat-visibility': encodeURIComponent('non-owner'),
      'x-orca-memory-is-shared-channel': encodeURIComponent('false'),
      'x-orca-memory-is-owner-requester': encodeURIComponent('false'),
      'x-orca-memory-external-workspace-id': encodeURIComponent('团队 A/1'),
      'x-orca-memory-external-channel-id': encodeURIComponent('频道 #2+%'),
      'x-orca-memory-requester-id': encodeURIComponent('用户@example.com/测试')
    }

    // Percent-encoded identity mirror headers are safely decoded and matched,
    // proving the decoded Chinese/special values reach the restricted tool list.
    const listed = await relay.request('tools/list', {}, {
      scope: asciiScopeJson,
      headers: identityHeaders
    })
    expect(listed.status).toBe(200)
    expect(toolNames(listed).sort()).toEqual(['recall', 'retain'])

    const recalledRes = await relay.request(
      'tools/call',
      {
        name: 'recall',
        arguments: { query: 'anything', tags: ['scope:private'] }
      },
      { scope: asciiScopeJson, headers: identityHeaders }
    )
    const recalled = toolResult(recalledRes)
    const args = recalled.payload.args as Record<string, unknown>
    expect(args.tags).toEqual([
      nonOwnerIsolationTag('团队 A/1', '频道 #2+%', '用户@example.com/测试')
    ])
    expect(args.tags_match).toBe('any_strict')

    // Malformed percent-encoding in a mirror header is rejected.
    const decodeError = errorPayload(
      await relay.request(
        'tools/call',
        { name: 'recall', arguments: { query: 'anything' } },
        {
          scope: asciiScopeJson,
          headers: {
            ...identityHeaders,
            'x-orca-memory-external-channel-id': '%E0%A4%A'
          }
        }
      )
    )
    expect(decodeError.code).toBe('INVALID_HOST_CONTEXT')

    // Mirror conflict with the authoritative scope JSON is rejected.
    const mismatch = errorPayload(
      await relay.request(
        'tools/call',
        { name: 'recall', arguments: { query: 'anything' } },
        {
          scope: asciiScopeJson,
          headers: {
            ...identityHeaders,
            'x-orca-memory-requester-id': encodeURIComponent('someone-else')
          }
        }
      )
    )
    expect(mismatch.code).toBe('INVALID_HOST_CONTEXT')
  })
})
