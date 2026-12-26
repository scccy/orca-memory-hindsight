import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  codingBankManifest,
  DEFAULT_RETAIN_EXTRACTION_MODE,
  GIT_MISSION,
  resetCodingBankTemplateSyncCache,
  syncCodingBankTemplate
} from './coding-bank-template.js'
import {
  buildExperienceTags,
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  experienceDocumentId
} from './experience-acceptance.js'
import { HindsightHttpClient } from './hindsight-client.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import {
  buildReadFilter,
  experienceBatchTag,
  isolationObservationScopes,
  isolationRetainTags,
  resolveIsolation
} from './memory-isolation.js'
import {
  createMockHostChannel,
  createMockHostTrustedContext,
  HOST_V1_BOT_PERMISSIONS,
  HOST_V1_USER_PERMISSIONS,
  type MockHostChannel,
  type MockHostV1Context,
  type MockHostTrustedContextInput
} from './testing/mock-experience-host.js'
import {
  MockHostRelay,
  mockHostV1ToMemoryScopeContext
} from './testing/mock-host-relay.js'
import {
  createMemoryOutboxStorage,
  resolveEffectiveBankId,
  type ExperienceAcceptanceFailure,
  type HindsightOutboxStorage
} from './index.js'

const TARGET_BOT = 'bot-main'
const PROJECT = 'proj-alpha'
const WORKTREE = 'W1'
const RUN = 'R1'
const DISPATCH = 'D1'
const REVIEWER_USER = { kind: 'user' as const, id: 'user-accept' }
const WORKER_CALLER = { kind: 'worker' as const, id: 'worker-codex-d1' }

type AnyResult = { ok: true } | ExperienceAcceptanceFailure

function requireOk<T extends AnyResult>(result: T): Extract<T, { ok: true }> {
  expect(
    result.ok,
    `expected ok result, got: ${JSON.stringify((result as ExperienceAcceptanceFailure).error ?? result)}`
  ).toBe(true)
  if (!result.ok) {
    throw new Error(`unexpected failure: ${JSON.stringify(result.error)}`)
  }
  return result as Extract<T, { ok: true }>
}

function requireFailure(result: AnyResult): ExperienceAcceptanceFailure['error'] {
  expect(result.ok).toBe(false)
  if (result.ok) {
    throw new Error('expected rejection result')
  }
  return (result as ExperienceAcceptanceFailure).error
}

function bankFor(botId: string): string {
  return resolveEffectiveBankId(botId, {})
}

function trusted(overrides: MockHostTrustedContextInput = {}): MockHostV1Context {
  return createMockHostTrustedContext({
    botId: TARGET_BOT,
    projectKey: PROJECT,
    worktreeId: WORKTREE,
    runId: RUN,
    dispatchId: DISPATCH,
    permissions: { ...HOST_V1_BOT_PERMISSIONS },
    ...overrides
  })
}

function userTrusted(overrides: MockHostTrustedContextInput = {}): MockHostV1Context {
  return trusted({
    caller: REVIEWER_USER,
    permissions: { ...HOST_V1_USER_PERMISSIONS },
    ...overrides
  })
}

function ownershipOf(ctx: MockHostV1Context) {
  return {
    providerId: DEFAULT_EXPERIENCE_PROVIDER_ID,
    targetBotId: ctx.botId,
    ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
    ...(ctx.worktreeId !== undefined ? { worktreeId: ctx.worktreeId } : {}),
    runId: ctx.runId ?? RUN,
    dispatchId: ctx.dispatchId ?? DISPATCH
  }
}

describe('S08 round 3 fixes', () => {
  let server: MockHindsightServer
  let endpoint: string

  beforeEach(async () => {
    server = new MockHindsightServer()
    endpoint = await server.start()
    resetCodingBankTemplateSyncCache()
  })

  afterEach(async () => {
    await server.stop()
  })

  describe('coding bank template sync', () => {
    it('builds the official coding bank manifest additively with all five retain strategies', () => {
      const manifest = codingBankManifest(undefined, 'verbose')
      expect(manifest).toBeDefined()
      const bank = manifest!.bank as Record<string, unknown>
      const strategies = bank.retain_strategies as Record<string, Record<string, unknown>>
      expect(bank.retain_mission).toBe(GIT_MISSION)
      expect(typeof bank.reflect_mission).toBe('string')
      expect(typeof bank.observations_mission).toBe('string')
      expect(bank.enable_observations).toBe(true)
      expect(bank.retain_extraction_mode).toBe('verbose')
      expect(bank.retain_default_strategy).toBe('git')
      expect(bank.entities_allow_free_form).toBe(true)
      expect(Object.keys(strategies)).toEqual([
        'git',
        'gitlog',
        'conversation',
        'document',
        'survey'
      ])
      expect(strategies.git?.retain_extraction_mode).toBe('verbose')
      expect(strategies.survey?.retain_extraction_mode).toBe('custom')
      const labels = bank.entity_labels as Array<{ key: string; values: string[] }>
      expect(labels.map((label) => label.key)).toEqual(['knowledge'])
    })

    it('preserves operator overrides: missions, custom strategies, and existing entity labels', () => {
      const existing = {
        reflect_mission: 'custom reflect mission',
        retain_strategies: {
          git: { retain_mission: 'my git', retain_extraction_mode: 'custom' },
          conversation: { retain_mission: 'my conv', retain_extraction_mode: 'concise' }
        },
        entity_labels: [
          {
            key: 'knowledge',
            description: 'custom',
            type: 'multi-values',
            optional: true,
            tag: true,
            values: ['mine']
          }
        ]
      }
      const manifest = codingBankManifest(existing, 'verbose')
      expect(manifest).toBeDefined()
      const bank = manifest!.bank as Record<string, unknown>
      expect(bank.reflect_mission).toBeUndefined()
      expect(bank.retain_mission).toBeUndefined()
      expect(bank.retain_extraction_mode).toBeUndefined()
      expect(bank.entity_labels).toBeUndefined()
      const strategies = bank.retain_strategies as Record<string, Record<string, unknown>>
      // Custom git strategy is preserved verbatim (never overwritten with the mode).
      expect(strategies.git).toEqual({
        retain_mission: 'my git',
        retain_extraction_mode: 'custom'
      })
      // Non-custom plugin strategy follows the configured extraction mode.
      expect(strategies.conversation?.retain_extraction_mode).toBe('verbose')
      // Missing strategies are added additively.
      expect(strategies.document).toBeDefined()
      expect(strategies.survey).toBeDefined()
    })

    it('imports the template once per endpoint/bank/mode and skips knowledge banks', async () => {
      const client = new HindsightHttpClient({ endpoint })
      const bankId = bankFor(TARGET_BOT)
      await client.ensureMemoryBank(bankId, 'Main Bot', {
        syncTemplate: true,
        extractionMode: 'verbose'
      })
      const importRequests = () =>
        server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/import'))
      expect(importRequests()).toHaveLength(1)
      const body = importRequests()[0]!.body as {
        version: string
        bank: Record<string, unknown>
      }
      expect(body.version).toBe('1')
      expect(body.bank.retain_extraction_mode).toBe('verbose')
      expect(body.bank.retain_mission).toBe(GIT_MISSION)
      expect(server.banks.get(bankId)?.overrides?.retain_extraction_mode).toBe('verbose')

      // Same endpoint/bank/mode is deduped in-process.
      await client.ensureMemoryBank(bankId, 'Main Bot', {
        syncTemplate: true,
        extractionMode: 'verbose'
      })
      expect(importRequests()).toHaveLength(1)

      // A different extraction mode resyncs.
      await client.ensureMemoryBank(bankId, 'Main Bot', {
        syncTemplate: true,
        extractionMode: 'concise'
      })
      expect(importRequests()).toHaveLength(2)
      const secondBank = (
        importRequests()[1]!.body as { bank: Record<string, unknown> }
      ).bank
      // Missions were already configured on the bank, so only strategies sync.
      expect(secondBank.retain_extraction_mode).toBeUndefined()
      const secondStrategies = secondBank.retain_strategies as Record<
        string,
        Record<string, unknown>
      >
      expect(secondStrategies.git?.retain_extraction_mode).toBe(
        DEFAULT_RETAIN_EXTRACTION_MODE
      )

      const kbResult = await syncCodingBankTemplate(client, 'kb::proj::proj-alpha', 'verbose')
      expect(kbResult.status).toBe('skipped')
      expect(importRequests()).toHaveLength(2)
    })

    it('falls back to PATCH /config when the import endpoint is unavailable', async () => {
      server.behavior.bankImportApiEnabled = false
      const client = new HindsightHttpClient({ endpoint })
      await client.ensureMemoryBank('fallback-bank', 'Fallback', {
        syncTemplate: true,
        extractionMode: 'concise'
      })
      const patch = server.requests.find(
        (r) => r.method === 'PATCH' && r.path.endsWith('/config')
      )
      expect(patch).toBeDefined()
      const updates = (patch!.body as { updates: Record<string, unknown> }).updates
      expect(updates.retain_mission).toBe(GIT_MISSION)
      expect(server.banks.get('fallback-bank')?.overrides?.retain_mission).toBe(GIT_MISSION)
    })
  })

  describe('memory isolation (shared baseline + per-batch dev scopes)', () => {
    it('resolves dev batch tags for dispatch and child worktrees and baseline tags for main/base', () => {
      expect(
        resolveIsolation({ projectKey: PROJECT, worktreeId: WORKTREE, runId: RUN, dispatchId: DISPATCH })
      ).toMatchObject({ kind: 'dev', batchTag: 'worktree:W1:R1' })
      expect(resolveIsolation({ projectKey: PROJECT, runId: 'R5', dispatchId: 'D5' })).toMatchObject({
        kind: 'dev',
        batchTag: 'run:R5'
      })
      expect(
        resolveIsolation({
          projectKey: PROJECT,
          worktreeId: WORKTREE,
          isMainWorktree: false,
          branch: 'feat/x'
        })
      ).toMatchObject({ kind: 'dev', batchTag: 'worktree:W1:feat/x' })
      expect(
        resolveIsolation({ projectKey: PROJECT, worktreeId: WORKTREE, isMainWorktree: true })
      ).toMatchObject({ kind: 'baseline' })
      expect(resolveIsolation({ projectKey: PROJECT })).toMatchObject({ kind: 'baseline' })

      expect(
        isolationRetainTags({
          projectKey: PROJECT,
          worktreeId: WORKTREE,
          runId: RUN,
          dispatchId: DISPATCH
        })
      ).toEqual(['scope:private', 'worktree:W1:R1', 'run:R1', 'dispatch:D1', 'wip'])
      expect(
        isolationObservationScopes({
          projectKey: PROJECT,
          worktreeId: WORKTREE,
          runId: RUN,
          dispatchId: DISPATCH
        })
      ).toEqual([['worktree:W1:R1']])
      expect(isolationRetainTags({ projectKey: PROJECT })).toEqual([
        'scope:private',
        `project:${PROJECT}`
      ])
      expect(isolationObservationScopes({ projectKey: PROJECT })).toEqual([
        [`project:${PROJECT}`]
      ])
      expect(experienceBatchTag(WORKTREE, RUN)).toBe('worktree:W1:R1')
    })

    it('writes dev retains without project tags and with a batch observation scope; main worktree writes baseline', async () => {
      const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
      const bankId = bankFor(TARGET_BOT)
      const dispatchCtx = mockHostV1ToMemoryScopeContext(
        trusted({
          runId: 'R9',
          dispatchId: 'D9',
          sessionRole: 'worker-dispatch',
          sessionId: 'worker-session-r9'
        })
      )
      await provider.afterTurn({
        ctx: dispatchCtx,
        turnId: 'turn-dev',
        messages: [{ role: 'user', text: 'DEV-BATCH-RETAIN-MARKER' }],
        outcome: 'success'
      })
      const devMemory = (server.banks.get(bankId)?.memories ?? []).find((m) =>
        m.content.includes('DEV-BATCH-RETAIN-MARKER')
      )
      expect(devMemory).toBeDefined()
      expect(devMemory!.tags).toEqual(
        expect.arrayContaining([
          'wip',
          'scope:private',
          `worktree:${WORKTREE}:R9`,
          'run:R9',
          'dispatch:D9'
        ])
      )
      expect(devMemory!.tags).not.toContain(`project:${PROJECT}`)
      expect(devMemory!.observationScopes).toEqual([[`worktree:${WORKTREE}:R9`]])

      const mainCtx = mockHostV1ToMemoryScopeContext(
        trusted({
          runId: null,
          dispatchId: null,
          isMainWorktree: true,
          sessionRole: 'bot-chat',
          sessionId: 'main-session'
        })
      )
      await provider.afterTurn({
        ctx: mainCtx,
        turnId: 'turn-main',
        messages: [{ role: 'user', text: 'MAIN-BASELINE-RETAIN-MARKER' }],
        outcome: 'success'
      })
      const mainMemory = (server.banks.get(bankId)?.memories ?? []).find((m) =>
        m.content.includes('MAIN-BASELINE-RETAIN-MARKER')
      )
      expect(mainMemory).toBeDefined()
      expect(mainMemory!.tags).toEqual(['scope:private', `project:${PROJECT}`])
      expect(mainMemory!.observationScopes).toEqual([[`project:${PROJECT}`]])

      const childCtx = mockHostV1ToMemoryScopeContext(
        trusted({
          runId: null,
          dispatchId: null,
          worktreeId: 'W2',
          isMainWorktree: false,
          branch: 'feat/child',
          sessionId: 'child-session'
        })
      )
      await provider.afterTurn({
        ctx: childCtx,
        turnId: 'turn-child',
        messages: [{ role: 'user', text: 'CHILD-WORKTREE-RETAIN-MARKER' }],
        outcome: 'success'
      })
      const childMemory = (server.banks.get(bankId)?.memories ?? []).find((m) =>
        m.content.includes('CHILD-WORKTREE-RETAIN-MARKER')
      )
      expect(childMemory).toBeDefined()
      expect(childMemory!.tags).toEqual(
        expect.arrayContaining(['scope:private', 'wip', 'worktree:W2:feat/child'])
      )
      expect(childMemory!.tags).not.toContain(`project:${PROJECT}`)
      expect(childMemory!.observationScopes).toEqual([['worktree:W2:feat/child']])
    })

    it('builds read filters: dev+project sees baseline plus own batch, dev without project only its batch, baseline hides all wip', () => {
      const dev = buildReadFilter({
        projectKey: PROJECT,
        worktreeId: WORKTREE,
        runId: RUN,
        dispatchId: DISPATCH
      })
      expect(dev.dev).toBe(true)
      expect(dev.batchTag).toBe(`worktree:${WORKTREE}:${RUN}`)
      expect(dev.tags).toEqual([`project:${PROJECT}`, `worktree:${WORKTREE}:${RUN}`])
      expect(dev.tags_match).toBe('any_strict')
      expect(dev.tag_groups).toEqual([
        {
          or: [
            {
              and: [
                { tags: [`project:${PROJECT}`], match: 'any_strict' },
                { not: { tags: ['wip'], match: 'any' } }
              ]
            },
            { tags: [`worktree:${WORKTREE}:${RUN}`], match: 'any_strict' }
          ]
        }
      ])

      const devNoProject = buildReadFilter({
        projectKey: null as unknown as undefined,
        worktreeId: WORKTREE,
        runId: RUN,
        dispatchId: DISPATCH
      })
      expect(devNoProject).toMatchObject({
        dev: true,
        tags: [`worktree:${WORKTREE}:${RUN}`],
        tags_match: 'any_strict',
        batchTag: `worktree:${WORKTREE}:${RUN}`
      })
      expect(devNoProject.tag_groups).toBeUndefined()

      const baselineProject = buildReadFilter({ projectKey: PROJECT })
      expect(baselineProject).toMatchObject({
        dev: false,
        tags: [`project:${PROJECT}`],
        tags_match: 'any_strict'
      })
      expect(baselineProject.tag_groups).toEqual([
        {
          and: [
            { tags: [`project:${PROJECT}`], match: 'any_strict' },
            { not: { tags: ['wip'], match: 'any' } }
          ]
        }
      ])

      const botHome = buildReadFilter({})
      expect(botHome).toMatchObject({
        dev: false,
        tags: ['scope:private'],
        tags_match: 'any_strict'
      })
      expect(botHome.tag_groups).toEqual([
        {
          and: [
            { tags: ['scope:private'], match: 'any_strict' },
            { not: { tags: ['wip'], match: 'any' } }
          ]
        }
      ])
    })

    it('shows the current worktree its own dev batch plus the shared baseline, while hiding other batches and stray wip documents', async () => {
      const bankId = bankFor(TARGET_BOT)
      server.seedDocument(bankId, {
        documentId: 'baseline-doc',
        content: 'BASE-ONLY-MARKER',
        tags: ['scope:private', `project:${PROJECT}`]
      })
      server.seedDocument(bankId, {
        documentId: 'own-batch-wip',
        content: 'OWN-BATCH-MARKER',
        tags: [
          'scope:private',
          `worktree:${WORKTREE}:${RUN}`,
          `run:${RUN}`,
          `dispatch:${DISPATCH}`,
          'wip'
        ]
      })
      server.seedDocument(bankId, {
        documentId: 'other-batch-wip',
        content: 'OTHER-BATCH-MARKER',
        tags: ['scope:private', `worktree:${WORKTREE}:R2`, 'run:R2', 'dispatch:D2', 'wip']
      })
      server.seedDocument(bankId, {
        documentId: 'rogue-project-wip',
        content: 'ROGUE-WIP-MARKER',
        tags: ['scope:private', `project:${PROJECT}`, 'wip']
      })

      const forwardedBodies: Record<string, unknown>[] = []
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const rawBody = typeof init?.body === 'string' ? init.body : undefined
        if (url.includes('/mcp/') && rawBody) {
          const parsed = JSON.parse(rawBody) as Record<string, unknown>
          const params = parsed.params as Record<string, unknown> | undefined
          if (params?.name === 'recall') {
            forwardedBodies.push(params)
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        memories: [
                          {
                            id: 'mem-base',
                            content: 'BASE-ONLY-MARKER',
                            tags: ['scope:private', `project:${PROJECT}`]
                          },
                          {
                            id: 'mem-own-wip',
                            content: 'OWN-BATCH-MARKER',
                            tags: [
                              'scope:private',
                              `worktree:${WORKTREE}:${RUN}`,
                              'wip'
                            ]
                          },
                          {
                            id: 'mem-other-wip',
                            content: 'OTHER-BATCH-MARKER',
                            tags: [
                              'scope:private',
                              `worktree:${WORKTREE}:R2`,
                              'wip'
                            ]
                          },
                          {
                            id: 'mem-rogue-wip',
                            content: 'ROGUE-WIP-MARKER',
                            tags: ['scope:private', `project:${PROJECT}`, 'wip']
                          }
                        ]
                      })
                    }
                  ]
                }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          }
        }
        return fetch(input, init)
      }) as typeof fetch

      const provider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        fetchImpl,
        relayMcp: { relayAuth: { bindSessionId: true, bindDispatchId: true } }
      })
      const ctx = mockHostV1ToMemoryScopeContext(trusted())
      const reflectTurn = await provider.beforeTurn({
        mode: 'deep',
        ctx,
        userText: 'MARKER',
        timeoutMs: 2000
      })
      expect(reflectTurn?.formattedContext ?? '').toContain('BASE-ONLY-MARKER')
      expect(reflectTurn?.formattedContext ?? '').toContain('OWN-BATCH-MARKER')
      expect(reflectTurn?.formattedContext ?? '').not.toContain('OTHER-BATCH-MARKER')
      expect(reflectTurn?.formattedContext ?? '').not.toContain('ROGUE-WIP-MARKER')
      const reflectRequest = server.requests.find(
        (r) => r.method === 'POST' && r.path.endsWith('/reflect')
      )
      expect(reflectRequest).toBeDefined()
      expect((reflectRequest!.body as Record<string, unknown>).tag_groups).toBeDefined()
      expect((reflectRequest!.body as Record<string, unknown>).tags).toBeUndefined()

      const recallResult = await provider.recall({ ctx, query: 'MARKER' })
      const recallText = recallResult.items.map((item) => item.content).join('\n')
      expect(recallText).toContain('BASE-ONLY-MARKER')
      expect(recallText).toContain('OWN-BATCH-MARKER')
      expect(recallText).not.toContain('OTHER-BATCH-MARKER')
      expect(recallText).not.toContain('ROGUE-WIP-MARKER')

      const relay = new MockHostRelay(
        (await provider.getSessionMcpConfig(ctx))!,
        trusted()
      )
      const mcpRes = await relay.callTool('recall', { query: 'MARKER' })
      expect(mcpRes.status).toBe(200)
      const rpc = mcpRes.json as {
        result?: { content?: Array<{ text?: string }> }
      }
      const text = rpc.result?.content?.[0]?.text ?? ''
      expect(text).toContain('BASE-ONLY-MARKER')
      expect(text).toContain('OWN-BATCH-MARKER')
      expect(text).not.toContain('OTHER-BATCH-MARKER')
      expect(text).not.toContain('ROGUE-WIP-MARKER')
      expect(forwardedBodies).toHaveLength(1)
      const forwardedArgs = forwardedBodies[0]!.arguments as Record<string, unknown>
      expect(forwardedArgs.tag_groups).toBeDefined()

      expect(buildReadFilter({ projectKey: PROJECT, worktreeId: WORKTREE, runId: RUN, dispatchId: DISPATCH }).tags_match).toBeDefined()
    })

    it('falls back to tags/tags_match in dev+project while keeping own batch visible and post-filtering other/rogue wip', async () => {
      const bankId = bankFor(TARGET_BOT)
      server.seedDocument(bankId, {
        documentId: 'fallback-base',
        content: 'FALLBACK-BASE-MARKER',
        tags: ['scope:private', `project:${PROJECT}`]
      })
      server.seedDocument(bankId, {
        documentId: 'fallback-wip',
        content: 'FALLBACK-WIP-MARKER',
        tags: ['scope:private', `worktree:${WORKTREE}:${RUN}`, 'wip']
      })
      server.seedDocument(bankId, {
        documentId: 'fallback-other-wip',
        content: 'FALLBACK-OTHER-WIP-MARKER',
        tags: ['scope:private', `worktree:${WORKTREE}:R2`, 'wip']
      })
      server.seedDocument(bankId, {
        documentId: 'fallback-rogue-wip',
        content: 'FALLBACK-ROGUE-WIP-MARKER',
        tags: ['scope:private', `project:${PROJECT}`, 'wip']
      })
      let rejectedTagGroups = 0
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        const rawBody = typeof init?.body === 'string' ? init.body : ''
        if (
          (url.endsWith('/memories/recall') || url.endsWith('/reflect')) &&
          rawBody.includes('tag_groups')
        ) {
          rejectedTagGroups += 1
          return new Response(JSON.stringify({ detail: 'tag_groups: extra_forbidden' }), {
            status: 400,
            headers: { 'content-type': 'application/json' }
          })
        }
        return fetch(input, init)
      }) as typeof fetch
      const provider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        fetchImpl
      })
      const ctx = mockHostV1ToMemoryScopeContext(trusted())
      const result = await provider.recall({ ctx, query: 'MARKER' })
      const text = result.items.map((item) => item.content).join('\n')
      expect(text).toContain('FALLBACK-BASE-MARKER')
      expect(text).toContain('FALLBACK-WIP-MARKER')
      expect(text).not.toContain('FALLBACK-OTHER-WIP-MARKER')
      expect(text).not.toContain('FALLBACK-ROGUE-WIP-MARKER')
      const recallRequests = server.requests.filter(
        (r) => r.method === 'POST' && r.path.endsWith('/memories/recall')
      )
      expect(rejectedTagGroups).toBe(1)
      expect(recallRequests.length).toBe(1)
      const fallbackBody = recallRequests[0]!.body as Record<string, unknown>
      expect(fallbackBody.tag_groups).toBeUndefined()
      expect(fallbackBody.tags).toEqual([
        `project:${PROJECT}`,
        `worktree:${WORKTREE}:${RUN}`
      ])
      expect(fallbackBody.tags_match).toBe('any_strict')
    })

    it('isolates parallel worktree batches: Worktree A reads its own dev memory and baseline; Worktree B, main worktree and Bot Home do not', async () => {
      const bankId = bankFor(TARGET_BOT)
      const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
      server.seedDocument(bankId, {
        documentId: 'shared-baseline',
        content: 'SHARED-BASELINE-MARKER',
        tags: ['scope:private', `project:${PROJECT}`]
      })
      server.seedDocument(bankId, {
        documentId: 'bot-home-baseline',
        content: 'BOT-HOME-BASELINE-MARKER',
        tags: ['scope:private']
      })
      server.seedDocument(bankId, {
        documentId: 'rogue-wip',
        content: 'ROGUE-WIP-MARKER',
        tags: ['scope:private', `project:${PROJECT}`, 'wip']
      })

      const worktreeA = mockHostV1ToMemoryScopeContext(
        trusted({
          worktreeId: 'WA',
          runId: 'RA',
          dispatchId: 'DA',
          sessionId: 'session-a'
        })
      )
      const worktreeB = mockHostV1ToMemoryScopeContext(
        trusted({
          worktreeId: 'WB',
          runId: 'RB',
          dispatchId: 'DB',
          sessionId: 'session-b'
        })
      )
      const mainWorktree = mockHostV1ToMemoryScopeContext(
        trusted({
          runId: null,
          dispatchId: null,
          isMainWorktree: true,
          sessionId: 'session-main'
        })
      )
      const botHome = mockHostV1ToMemoryScopeContext(
        trusted({
          projectKey: null,
          worktreeId: null,
          runId: null,
          dispatchId: null,
          sessionId: 'session-home'
        })
      )

      await provider.afterTurn({
        ctx: worktreeA,
        turnId: 'turn-a',
        messages: [{ role: 'user', text: 'WORKTREE-A-DEV-MARKER' }],
        outcome: 'success'
      })
      await provider.afterTurn({
        ctx: worktreeB,
        turnId: 'turn-b',
        messages: [{ role: 'user', text: 'WORKTREE-B-DEV-MARKER' }],
        outcome: 'success'
      })

      const recallText = async (ctx: typeof worktreeA): Promise<string> =>
        (await provider.recall({ ctx, query: 'MARKER' })).items
          .map((item) => item.content)
          .join('\n')

      // Worktree A reads its own dev memory plus the shared baseline, never the
      // other worktree's batch or stray project-tagged wip documents.
      const textA = await recallText(worktreeA)
      expect(textA).toContain('WORKTREE-A-DEV-MARKER')
      expect(textA).toContain('SHARED-BASELINE-MARKER')
      expect(textA).not.toContain('WORKTREE-B-DEV-MARKER')
      expect(textA).not.toContain('ROGUE-WIP-MARKER')

      const reflectA = await provider.beforeTurn({
        mode: 'deep',
        ctx: worktreeA,
        userText: 'MARKER',
        timeoutMs: 2000
      })
      const injectionA = reflectA?.formattedContext ?? ''
      expect(injectionA).toContain('WORKTREE-A-DEV-MARKER')
      expect(injectionA).toContain('SHARED-BASELINE-MARKER')
      expect(injectionA).not.toContain('WORKTREE-B-DEV-MARKER')
      expect(injectionA).not.toContain('ROGUE-WIP-MARKER')

      // Worktree B sees its own dev memory and baseline, not A's batch.
      const textB = await recallText(worktreeB)
      expect(textB).toContain('WORKTREE-B-DEV-MARKER')
      expect(textB).toContain('SHARED-BASELINE-MARKER')
      expect(textB).not.toContain('WORKTREE-A-DEV-MARKER')
      expect(textB).not.toContain('ROGUE-WIP-MARKER')
      const reflectB = await provider.beforeTurn({
        mode: 'deep',
        ctx: worktreeB,
        userText: 'MARKER',
        timeoutMs: 2000
      })
      expect(reflectB?.formattedContext ?? '').toContain('WORKTREE-B-DEV-MARKER')
      expect(reflectB?.formattedContext ?? '').not.toContain('WORKTREE-A-DEV-MARKER')

      // The main worktree (non-dispatch) sees only the non-wip baseline.
      const textMain = await recallText(mainWorktree)
      expect(textMain).toContain('SHARED-BASELINE-MARKER')
      expect(textMain).not.toContain('WORKTREE-A-DEV-MARKER')
      expect(textMain).not.toContain('WORKTREE-B-DEV-MARKER')
      expect(textMain).not.toContain('ROGUE-WIP-MARKER')
      const reflectMain = await provider.beforeTurn({
        mode: 'deep',
        ctx: mainWorktree,
        userText: 'MARKER',
        timeoutMs: 2000
      })
      expect(reflectMain?.formattedContext ?? '').toContain('SHARED-BASELINE-MARKER')
      expect(reflectMain?.formattedContext ?? '').not.toContain('WORKTREE-A-DEV-MARKER')

      // Bot Home (no projectKey) reads scope:private baseline documents, never
      // any development batch or stray wip document.
      const textHome = await recallText(botHome)
      expect(textHome).toContain('BOT-HOME-BASELINE-MARKER')
      expect(textHome).not.toContain('WORKTREE-A-DEV-MARKER')
      expect(textHome).not.toContain('WORKTREE-B-DEV-MARKER')
      expect(textHome).not.toContain('ROGUE-WIP-MARKER')
      const reflectHome = await provider.beforeTurn({
        mode: 'deep',
        ctx: botHome,
        userText: 'MARKER',
        timeoutMs: 2000
      })
      expect(reflectHome?.formattedContext ?? '').toContain('BOT-HOME-BASELINE-MARKER')
      expect(reflectHome?.formattedContext ?? '').not.toContain('WORKTREE-A-DEV-MARKER')
    })
  })

  describe('experience acceptance robustness', () => {
    let provider: HindsightMemoryProvider
    let host: MockHostChannel
    let storage: HindsightOutboxStorage

    beforeEach(() => {
      storage = createMemoryOutboxStorage()
      provider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        acceptanceStorage: storage,
        modeSwitch: { allowedUserIds: [REVIEWER_USER.id] },
        promotionRetry: { attempts: 3, delayMs: 5 }
      })
      host = createMockHostChannel(provider.experienceAcceptance)
    })

    function seedExperience(
      ctx: MockHostV1Context,
      experienceId: string,
      content: string,
      options: { bankId?: string; pending?: boolean } = {}
    ): string {
      const ownership = ownershipOf(ctx)
      const docId = experienceDocumentId(ownership, experienceId)
      const bankId = options.bankId ?? bankFor(ctx.botId)
      server.seedDocument(bankId, {
        documentId: docId,
        content,
        tags: buildExperienceTags({ ...ownership, bankId, scope: 'private' }),
        pending: options.pending
      })
      return docId
    }

    it('decide on a not-yet-visible document returns NOT_READY', async () => {
      const failure = requireFailure(await host.decide(trusted(), 'not-yet-visible', 'accept'))
      expect(failure.code).toBe('NOT_READY')
    })

    it('treats missing write progress fields as pending and fails promote with WRITE_INCOMPLETE', async () => {
      server.behavior.omitDocumentWriteFields = true
      const docId = seedExperience(trusted(), 'exp-no-fields', 'NO PROGRESS FIELDS')
      const accepted = requireOk(await host.decide(trusted(), docId, 'accept'))
      expect(accepted.item.writeStatus).toBe('pending')
      const promoted = requireOk(await host.promote(trusted()))
      expect(promoted.hasFailures).toBe(true)
      expect(promoted.allAcceptedPromoted).toBe(false)
      expect(promoted.items).toEqual([
        {
          documentId: docId,
          decision: 'accepted',
          promotion: 'failed',
          promotionError: 'WRITE_INCOMPLETE',
          writeStatus: 'pending'
        }
      ])
    })

    it('retries promote once when the document tag PATCH transiently 404s', async () => {
      const docId = seedExperience(trusted(), 'exp-patch-404', 'TRANSIENT 404')
      requireOk(await host.decide(trusted(), docId, 'accept'))
      server.behavior.documentTagPatchNotFoundOnceForDocIds.add(docId)
      const promoted = requireOk(await host.promote(trusted()))
      expect(promoted.allAcceptedPromoted).toBe(true)
      expect(promoted.items[0]).toMatchObject({
        documentId: docId,
        promotion: 'promoted'
      })
      const patches = server.requests.filter(
        (r) => r.method === 'PATCH' && r.path.includes('/documents/')
      )
      expect(patches).toHaveLength(2)
    })

    it('keeps a previously promoted document promoted with a warning when it is missing from listings', async () => {
      const docId = seedExperience(trusted(), 'exp-promoted-missing', 'PROMOTED THEN MISSING')
      requireOk(await host.decide(trusted(), docId, 'accept'))
      requireOk(await host.promote(trusted()))
      const bank = server.banks.get(bankFor(TARGET_BOT))!
      bank.memories = bank.memories.filter((m) => m.documentId !== docId)
      const second = requireOk(await host.promote(trusted()))
      expect(second.hasFailures).toBe(false)
      expect(second.items).toEqual([
        {
          documentId: docId,
          decision: 'accepted',
          promotion: 'promoted',
          warning: 'DOCUMENT_NOT_FOUND',
          writeStatus: 'complete'
        }
      ])
    })

    it('resumes a failed accepted promotion from another run using persisted ownership', async () => {
      const docId = seedExperience(trusted(), 'exp-cross-run', 'CROSS RUN RETRY', {
        pending: true
      })
      requireOk(await host.decide(trusted(), docId, 'accept'))
      const failed = requireOk(await host.promote(trusted()))
      expect(failed.hasFailures).toBe(true)
      expect(failed.items[0]?.promotionError).toBe('WRITE_INCOMPLETE')

      server.completePendingDocument(bankFor(TARGET_BOT), docId)
      const retried = requireOk(
        await host.promote(trusted({ runId: 'R2', dispatchId: 'D3' }))
      )
      expect(retried.allAcceptedPromoted).toBe(true)
      expect(retried.items[0]).toMatchObject({
        documentId: docId,
        promotion: 'promoted'
      })
      const tags =
        server.banks
          .get(bankFor(TARGET_BOT))
          ?.memories.find((m) => m.documentId === docId)?.tags ?? []
      expect(tags).toContain(`project:${PROJECT}`)
      expect(tags).not.toContain('wip')
    })

    it('discards rejected experiences, removes wip documents, and retries failed items safely', async () => {
      const docId = seedExperience(trusted(), 'exp-discard', 'REJECTED TO DISCARD')
      requireOk(await host.decide(trusted(), docId, 'reject'))
      const discarded = requireOk(await host.call(trusted(), { op: 'discard' }))
      expect('allDiscarded' in discarded && discarded.allDiscarded).toBe(true)
      const bank = server.banks.get(bankFor(TARGET_BOT))!
      expect(bank.memories.some((m) => m.documentId === docId)).toBe(false)
      // Idempotent re-run of promote must not resurrect or fail.
      const promote = requireOk(await host.promote(trusted()))
      expect(promote.hasFailures).toBe(false)
      expect(promote.items).toEqual([])
    })

    it('finds and decides experiences beyond the former 1000-document scan cap', async () => {
      const ctx = trusted()
      const bankId = bankFor(TARGET_BOT)
      for (let i = 0; i < 1005; i += 1) {
        server.seedDocument(bankId, {
          documentId: `noise-${String(i).padStart(4, '0')}`,
          content: `noise ${i}`,
          tags: ['scope:private', `project:${PROJECT}`]
        })
      }
      const docId = seedExperience(ctx, 'exp-beyond-cap', 'BEYOND CAP EXPERIENCE')
      const accepted = requireOk(await host.decide(ctx, docId, 'accept'))
      expect(accepted.item.documentId).toBe(docId)
      const listed = requireOk(await host.list(ctx))
      expect(listed.items.map((item) => item.documentId)).toContain(docId)
    })
  })

  describe('MCP retain ownership', () => {
    it('never lets one dispatch reuse the same caller document_id for two experiences', async () => {
      const provider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        acceptanceStorage: createMemoryOutboxStorage(),
        relayMcp: { relayAuth: { bindSessionId: true, bindDispatchId: true } }
      })
      const workerScope = trusted({
        caller: WORKER_CALLER,
        sessionRole: 'worker-dispatch',
        sessionId: 'worker-dup-session'
      })
      const relay = new MockHostRelay(
        (await provider.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(workerScope)))!,
        workerScope
      )
      await relay.callTool('retain', {
        content: 'DUP-DOC-MARKER first',
        document_id: 'dup-doc'
      })
      await relay.callTool('retain', {
        content: 'DUP-DOC-MARKER second',
        document_id: 'dup-doc'
      })
      const bank = server.banks.get(bankFor(TARGET_BOT))!
      const docs = bank.memories.filter((m) => m.content.includes('DUP-DOC-MARKER'))
      expect(docs).toHaveLength(2)
      const ids = docs.map((m) => m.documentId)
      expect(new Set(ids).size).toBe(2)
      const expectedPrefix = experienceDocumentId(ownershipOf(workerScope), 'dup-doc')
      expect(ids).toContain(expectedPrefix)
      expect(
        ids.filter((id) => id.startsWith(expectedPrefix)).length
      ).toBe(2)
      expect(ids.some((id) => id !== expectedPrefix && id.startsWith(`${expectedPrefix}::`))).toBe(
        true
      )
    })
  })
})
