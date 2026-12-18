import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  HindsightMemoryProvider,
  buildExperienceTags,
  createHostTrustedContextAdapter,
  createMemoryOutboxStorage,
  experienceDocumentId,
  resolveEffectiveBankId,
  type ExperienceAcceptanceFailure,
  type HostTrustedContext,
  type HindsightOutboxStorage,
  type MemoryScopeContext
} from './index.js'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  createMockHostChannel,
  createMockHostTrustedContext,
  type MockHostChannel,
  type MockHostTrustedContextInput
} from './testing/mock-experience-host.js'

const TARGET_BOT = 'bot-main'
const OTHER_BOT = 'bot-other'
const PROJECT = 'proj-alpha'
const WORKTREE = 'W1'
const RUN = 'R1'
const DISPATCH = 'D1'
const REVIEWER_USER = { kind: 'user' as const, id: 'user-reviewer' }
const AC24_TOPIC = 'S08-AC24-TOPIC'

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

function sorted(ids: readonly string[]): string[] {
  return [...ids].sort((a, b) => a.localeCompare(b))
}

describe('S08 experience acceptance (plugin side)', () => {
  let server: MockHindsightServer
  let endpoint: string
  let storage: HindsightOutboxStorage
  let provider: HindsightMemoryProvider
  let host: MockHostChannel

  beforeEach(async () => {
    server = new MockHindsightServer()
    endpoint = await server.start()
    storage = createMemoryOutboxStorage()
    provider = new HindsightMemoryProvider({
      adminConfig: { endpoint },
      acceptanceStorage: storage
    })
    host = createMockHostChannel(provider.experienceAcceptance)
  })

  afterEach(async () => {
    await server.stop()
  })

  function bankFor(botId: string): string {
    return resolveEffectiveBankId(botId, {})
  }

  function trusted(overrides: MockHostTrustedContextInput = {}): HostTrustedContext {
    return createMockHostTrustedContext({
      targetBotId: TARGET_BOT,
      projectKey: PROJECT,
      worktreeId: WORKTREE,
      runId: RUN,
      dispatchId: DISPATCH,
      ...overrides
    })
  }

  function userTrusted(overrides: MockHostTrustedContextInput = {}): HostTrustedContext {
    return trusted({ caller: REVIEWER_USER, ...overrides })
  }

  function rememberProvider(
    shared: HindsightOutboxStorage,
    endpointUrl = endpoint
  ): HindsightMemoryProvider {
    return new HindsightMemoryProvider({
      adminConfig: { endpoint: endpointUrl },
      acceptanceStorage: shared
    })
  }

  function seedExperience(
    ctx: HostTrustedContext,
    experienceId: string,
    content: string,
    options: { bankId?: string; pending?: boolean } = {}
  ): string {
    const docId = experienceDocumentId(ctx, experienceId)
    server.seedDocument(options.bankId ?? bankFor(ctx.targetBotId), {
      documentId: docId,
      content,
      tags: buildExperienceTags(ctx),
      pending: options.pending
    })
    return docId
  }

  function docTags(documentId: string, botId = TARGET_BOT, pending = false): string[] | undefined {
    const bank = server.banks.get(bankFor(botId))
    const list = pending ? bank?.pendingMemories : bank?.memories
    return list?.find((m) => m.documentId === documentId)?.tags
  }

  function patchRequests(): { path: string; body?: unknown }[] {
    return server.requests
      .filter((r) => r.method === 'PATCH' && r.path.includes('/documents/'))
      .map((r) => ({ path: decodeURIComponent(r.path), body: r.body }))
  }

  function memoryPostRequests(): number {
    return server.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/memories'))
      .length
  }

  function knowledgeBankRequests(): number {
    return server.requests.filter((r) => r.path.startsWith('/v1/default/knowledge-banks')).length
  }

  function knowledgeSnapshot(botId = TARGET_BOT): string {
    const bank = server.banks.get(bankFor(botId))
    return JSON.stringify({
      knowledgeBanks: [...server.knowledgeBanks.entries()].sort(([a], [b]) => a.localeCompare(b)),
      bankLinks: [...(bank?.knowledgeBanks ?? [])].sort()
    })
  }

  function historylessCtx(overrides: Partial<MemoryScopeContext> = {}): MemoryScopeContext {
    return {
      botId: TARGET_BOT,
      botName: 'Main Bot',
      actorId: 'actor-historyless',
      projectKey: PROJECT,
      projectName: 'Project Alpha',
      sessionId: 'historyless-session-1',
      lineageRootId: 'historyless-session-1',
      sessionRole: 'bot-chat',
      permissions: {
        botPrivate: 'rw',
        botProject: 'rw',
        projectShared: 'none',
        sessionScratch: 'rw'
      },
      ...overrides
    }
  }

  async function recallDocumentIds(
    source: HindsightMemoryProvider,
    ctx: MemoryScopeContext,
    query: string
  ): Promise<string[]> {
    const result = await source.recall({ ctx, query })
    return sorted(
      result.items.map((item) => String(item.metadata?.documentId ?? item.id ?? item.content))
    )
  }

  function seedAc21Scenario(): {
    jia: string
    yi: string
    bing: string
    oldRun: string
    otherDispatch: string
    otherWorktree: string
    otherBot: string
  } {
    const ctx = trusted()
    const jia = seedExperience(ctx, 'jia', 'S08-AC21-MARKER-JIA 待验收甲')
    const yi = seedExperience(ctx, 'yi', 'S08-AC21-MARKER-YI 待验收乙')
    const bing = seedExperience(ctx, 'bing', 'S08-AC21-MARKER-BING 待验收丙')
    const oldRun = seedExperience(
      trusted({ runId: 'R0', dispatchId: 'D0' }),
      'old-run',
      'S08-AC21-MARKER-OLD-RUN 旧运行记录'
    )
    const otherDispatch = seedExperience(
      trusted({ runId: 'R1', dispatchId: 'D2' }),
      'other-dispatch',
      'S08-AC21-MARKER-OTHER-DISPATCH 其他派发'
    )
    const otherWorktree = seedExperience(
      trusted({ worktreeId: 'W2', runId: 'R2', dispatchId: 'D3' }),
      'other-worktree',
      'S08-AC21-MARKER-W2 其他工作树'
    )
    const otherBot = seedExperience(
      trusted({ targetBotId: OTHER_BOT }),
      'other-bank',
      'S08-AC21-MARKER-OTHER-BANK 其他Bank'
    )
    server.seedDocument(bankFor(TARGET_BOT), {
      documentId: 'ordinary-note',
      content: 'S08-AC21-ORDINARY 普通记忆',
      tags: ['scope:private', `project:${PROJECT}`]
    })
    return { jia, yi, bing, oldRun, otherDispatch, otherWorktree, otherBot }
  }

  describe('S08-AC21', () => {
    it('S08-AC21 candidate list contains only the original dispatch pending experiences in the target bank, in default and human modes', async () => {
      const { jia, yi, bing, oldRun, otherDispatch, otherWorktree, otherBot } =
        seedAc21Scenario()
      const expected = sorted([jia, yi, bing])

      const defaultMode = requireOk(await host.getMode(trusted()))
      expect(defaultMode.mode).toBe('bot')

      const botList = requireOk(await host.list(trusted()))
      expect(botList.bankId).toBe(bankFor(TARGET_BOT))
      expect(botList.mode).toBe('bot')
      expect(sorted(botList.items.map((item) => item.documentId))).toEqual(expected)
      for (const excluded of [oldRun, otherDispatch, otherWorktree, otherBot]) {
        expect(botList.items.map((item) => item.documentId)).not.toContain(excluded)
      }
      expect(botList.items.every((item) => item.writeStatus === 'complete')).toBe(true)
      expect(botList.items.every((item) => item.tags.includes('wip'))).toBe(true)

      const userList = requireOk(await host.list(userTrusted()))
      expect(sorted(userList.items.map((item) => item.documentId))).toEqual(expected)

      const forgedList = requireOk(
        await host.call(
          trusted(),
          {
            op: 'list',
            caller: { kind: 'user', id: 'forged-user' },
            targetBotId: OTHER_BOT,
            projectKey: 'forged-project',
            bankId: bankFor(OTHER_BOT)
          },
          { headers: { 'x-orca-caller': 'user:forged-user', 'x-orca-bot': OTHER_BOT } }
        )
      )
      if (!('items' in forgedList)) {
        throw new Error('expected candidate list result')
      }
      expect(forgedList.bankId).toBe(bankFor(TARGET_BOT))
      expect(sorted(forgedList.items.map((item) => item.documentId))).toEqual(expected)

      const otherBotList = requireFailure(
        await host.list(trusted({ caller: { kind: 'bot', id: OTHER_BOT } }))
      )
      expect(otherBotList.code).toBe('CALLER_UNAUTHORIZED')

      const switched = requireOk(await host.setMode(userTrusted(), 'human'))
      expect(switched.mode).toBe('human')
      expect(requireOk(await host.getMode(userTrusted())).mode).toBe('human')

      const humanList = requireOk(await host.list(userTrusted({ reviewMode: 'human' })))
      expect(humanList.mode).toBe('human')
      expect(humanList.items).toEqual(botList.items)

      const botListInHuman = requireOk(await host.list(trusted()))
      expect(sorted(botListInHuman.items.map((item) => item.documentId))).toEqual(expected)
    })

    it('S08-AC21 default mode: only dispatch-main Bot may decide; old-run selection is rejected; only accepted experience is promoted', async () => {
      const { jia, yi, bing, oldRun, otherDispatch, otherWorktree, otherBot } =
        seedAc21Scenario()

      const userAttempt = requireFailure(await host.decide(userTrusted(), jia, 'accept'))
      expect(userAttempt.code).toBe('DECIDER_UNAUTHORIZED')
      const otherBotAttempt = requireFailure(
        await host.decide(trusted({ caller: { kind: 'bot', id: OTHER_BOT } }), jia, 'accept')
      )
      expect(otherBotAttempt.code).toBe('DECIDER_UNAUTHORIZED')

      const accepted = requireOk(await host.decide(trusted(), jia, 'accept'))
      expect(accepted.item.documentId).toBe(jia)
      expect(accepted.item.decision).toBe('accepted')
      expect(accepted.item.promotion).toBe('pending')
      expect(accepted.item.decider).toEqual({ kind: 'bot', id: TARGET_BOT })

      const rejected = requireOk(await host.decide(trusted(), yi, 'reject'))
      expect(rejected.item.decision).toBe('rejected')
      expect(rejected.item.promotion).toBe('not_applicable')

      const oldRunAttempt = requireFailure(await host.decide(trusted(), oldRun, 'accept'))
      expect(oldRunAttempt.code).toBe('OWNERSHIP_MISMATCH')
      expect(oldRunAttempt.documentId).toBe(oldRun)
      expect(requireFailure(await host.decide(trusted(), otherDispatch, 'accept')).code).toBe(
        'OWNERSHIP_MISMATCH'
      )
      expect(requireFailure(await host.decide(trusted(), otherWorktree, 'accept')).code).toBe(
        'OWNERSHIP_MISMATCH'
      )
      expect(requireFailure(await host.decide(trusted(), otherBot, 'accept')).code).toBe(
        'OWNERSHIP_MISMATCH'
      )

      const beforePromote = requireOk(await host.list(trusted()))
      const byId = new Map(beforePromote.items.map((item) => [item.documentId, item]))
      expect(byId.get(jia)?.decision).toBe('accepted')
      expect(byId.get(yi)?.decision).toBe('rejected')
      expect(byId.get(bing)?.decision).toBe('unselected')
      expect(byId.get(bing)?.promotion).toBe('not_selected')
      expect(byId.has(oldRun)).toBe(false)
      expect(patchRequests()).toHaveLength(0)

      const promoted = requireOk(await host.promote(trusted()))
      expect(promoted.hasFailures).toBe(false)
      expect(promoted.allAcceptedPromoted).toBe(true)
      expect(promoted.items).toEqual([
        { documentId: jia, decision: 'accepted', promotion: 'promoted', writeStatus: 'complete' }
      ])
      expect(patchRequests().map((r) => r.body)).toEqual([
        { remove_tags: ['wip', 'run:R1', 'worktree:W1'] }
      ])

      const jiaTags = docTags(jia) ?? []
      expect(jiaTags).not.toContain('wip')
      expect(jiaTags).not.toContain('run:R1')
      expect(jiaTags).not.toContain('worktree:W1')
      expect(jiaTags).toEqual(
        expect.arrayContaining(['scope:private', `project:${PROJECT}`, 'dispatch:D1'])
      )
      for (const untouched of [yi, bing, oldRun, otherDispatch, otherWorktree]) {
        expect(docTags(untouched) ?? []).toEqual(
          expect.arrayContaining(['wip', 'scope:private', `project:${PROJECT}`])
        )
      }
      expect(docTags(otherBot, OTHER_BOT) ?? []).toEqual(
        expect.arrayContaining(['wip', 'dispatch:D1'])
      )

      const afterPromote = requireOk(await host.list(trusted()))
      expect(sorted(afterPromote.items.map((item) => item.documentId))).toEqual(sorted([yi, bing]))
      const afterById = new Map(afterPromote.items.map((item) => [item.documentId, item]))
      expect(afterById.get(yi)?.decision).toBe('rejected')
      expect(afterById.get(bing)?.decision).toBe('unselected')
    })

    it('S08-AC21 human mode: only user decides, Bot proxy attempts have no effect, forged request/header identities are ignored, and mode persists', async () => {
      const { jia, yi, bing, oldRun } = seedAc21Scenario()
      const defaultList = requireOk(await host.list(userTrusted()))

      const switched = requireOk(await host.setMode(userTrusted(), 'human'))
      expect(switched.mode).toBe('human')

      const humanList = requireOk(await host.list(userTrusted({ reviewMode: 'human' })))
      expect(humanList.items).toEqual(defaultList.items)

      const botAccept = requireFailure(
        await host.decide(trusted({ reviewMode: 'human' }), jia, 'accept')
      )
      expect(botAccept.code).toBe('DECIDER_UNAUTHORIZED')

      const forgedBotAccept = requireFailure(
        await host.call(
          trusted({ reviewMode: 'human' }),
          {
            op: 'decide',
            documentId: jia,
            decision: 'accept',
            caller: { kind: 'user', id: 'user-reviewer' },
            decider: { kind: 'user', id: 'user-reviewer' },
            mode: 'bot',
            targetBotId: TARGET_BOT
          },
          { headers: { 'x-orca-caller': 'user:user-reviewer', 'x-orca-mode': 'bot' } }
        )
      )
      expect(forgedBotAccept.code).toBe('DECIDER_UNAUTHORIZED')

      const unchanged = requireOk(await host.list(userTrusted({ reviewMode: 'human' })))
      expect(unchanged.items.find((item) => item.documentId === jia)?.decision).toBe('unselected')
      expect(patchRequests()).toHaveLength(0)

      const userAccepted = requireOk(
        await host.decide(userTrusted({ reviewMode: 'human' }), jia, 'accept')
      )
      expect(userAccepted.item.decider).toEqual(REVIEWER_USER)
      expect(userAccepted.item.decision).toBe('accepted')
      requireOk(await host.decide(userTrusted({ reviewMode: 'human' }), yi, 'reject'))

      const userOldAttempt = requireFailure(
        await host.decide(userTrusted({ reviewMode: 'human' }), oldRun, 'accept')
      )
      expect(userOldAttempt.code).toBe('OWNERSHIP_MISMATCH')

      const botPromote = requireFailure(await host.promote(trusted({ reviewMode: 'human' })))
      expect(botPromote.code).toBe('DECIDER_UNAUTHORIZED')
      expect(patchRequests()).toHaveLength(0)

      const botSetMode = requireFailure(await host.setMode(trusted(), 'bot'))
      expect(botSetMode.code).toBe('MODE_SWITCH_UNAUTHORIZED')
      expect(requireOk(await host.getMode(userTrusted())).mode).toBe('human')

      const botListAfter = requireOk(await host.list(trusted()))
      expect(botListAfter.mode).toBe('human')
      expect(sorted(botListAfter.items.map((item) => item.documentId))).toEqual(
        sorted([jia, yi, bing])
      )

      const promoted = requireOk(await host.promote(userTrusted({ reviewMode: 'human' })))
      expect(promoted.allAcceptedPromoted).toBe(true)
      expect(promoted.items).toEqual([
        { documentId: jia, decision: 'accepted', promotion: 'promoted', writeStatus: 'complete' }
      ])
      expect(docTags(jia) ?? []).not.toContain('wip')
      expect(docTags(yi) ?? []).toContain('wip')
      expect(docTags(bing) ?? []).toContain('wip')

      const restarted = rememberProvider(storage)
      const restartedHost = createMockHostChannel(restarted.experienceAcceptance)
      expect(requireOk(await restartedHost.getMode(userTrusted())).mode).toBe('human')
      const restartedList = requireOk(
        await restartedHost.list(userTrusted({ reviewMode: 'human' }))
      )
      const restartedById = new Map(restartedList.items.map((item) => [item.documentId, item]))
      expect(restartedById.get(yi)?.decision).toBe('rejected')
      expect(restartedById.get(bing)?.decision).toBe('unselected')
      expect(restartedById.has(jia)).toBe(false)

      const patchCount = patchRequests().length
      const repeated = requireOk(
        await restartedHost.promote(userTrusted({ reviewMode: 'human' }))
      )
      expect(repeated.allAcceptedPromoted).toBe(true)
      expect(patchRequests()).toHaveLength(patchCount)
    })

    it('S08-AC21 rejects missing/forged trusted context and review without bank write permission, and supports draft field-name mapping', async () => {
      seedAc21Scenario()

      const missing = requireFailure(
        await host.call(
          { caller: { kind: 'bot', id: TARGET_BOT } },
          {
            op: 'list',
            targetBotId: TARGET_BOT,
            projectKey: PROJECT,
            worktreeId: WORKTREE,
            runId: RUN,
            dispatchId: DISPATCH
          }
        )
      )
      expect(missing.code).toBe('INVALID_HOST_CONTEXT')

      const noBankReview = requireFailure(
        await host.list(
          trusted({
            permissions: {
              botPrivate: 'none',
              botProject: 'none',
              projectShared: 'rw',
              sessionScratch: 'rw'
            }
          })
        )
      )
      expect(noBankReview.code).toBe('PERMISSION_DENIED')

      const readOnly = requireFailure(
        await host.decide(
          trusted({ permissions: { botPrivate: 'ro', botProject: 'ro' } }),
          experienceDocumentId(trusted(), 'jia'),
          'accept'
        )
      )
      expect(readOnly.code).toBe('PERMISSION_DENIED')

      const adapter = createHostTrustedContextAdapter({
        caller: 'actor',
        callerKind: 'type',
        callerId: 'sub',
        targetBotId: 'bot_id',
        projectKey: 'project_id',
        worktreeId: 'worktree_id',
        runId: 'run_id',
        dispatchId: 'dispatch_id',
        permissions: 'effective_permissions',
        reviewMode: 'review_mode'
      })
      const adapted = adapter.adapt({
        actor: { type: 'user', sub: 'user-7' },
        bot_id: TARGET_BOT,
        project_id: PROJECT,
        worktree_id: WORKTREE,
        run_id: RUN,
        dispatch_id: DISPATCH,
        effective_permissions: {
          botPrivate: 'rw',
          botProject: 'rw',
          projectShared: 'none',
          sessionScratch: 'rw'
        },
        review_mode: 'human'
      })
      expect(adapted.caller).toEqual({ kind: 'user', id: 'user-7' })
      expect(adapted.targetBotId).toBe(TARGET_BOT)
      expect(adapted.reviewMode).toBe('human')
    })
  })

  describe('S08-AC24', () => {
    function seedAc24Scenario(): {
      jia: string
      yi: string
      bing: string
      ding: string
      old: string
    } {
      const ctx = trusted()
      const kbId = `kb::proj::${PROJECT}`
      server.knowledgeBanks.set(kbId, [
        {
          document_id: 'kb-doc-existing',
          text: `existing project knowledge ${AC24_TOPIC}`,
          filename: 'existing.md',
          tags: ['project']
        }
      ])
      const jia = seedExperience(
        ctx,
        'jia',
        `${AC24_TOPIC} S08-AC24-MARKER-JIA 已接受并晋升`
      )
      const yi = seedExperience(
        ctx,
        'yi',
        `${AC24_TOPIC} S08-AC24-MARKER-YI 已接受首次晋升失败`
      )
      const bing = seedExperience(
        ctx,
        'bing',
        `${AC24_TOPIC} S08-AC24-MARKER-BING 已拒绝`
      )
      const ding = seedExperience(
        ctx,
        'ding',
        `${AC24_TOPIC} S08-AC24-MARKER-DING 未选择`
      )
      const old = seedExperience(
        trusted({ runId: 'R0', dispatchId: 'D0' }),
        'old',
        `${AC24_TOPIC} S08-AC24-MARKER-OLD 旧运行记录`
      )
      const bankState = server.banks.get(bankFor(TARGET_BOT))
      if (bankState) {
        bankState.knowledgeBanks = [kbId]
      }
      return { jia, yi, bing, ding, old }
    }

    it('S08-AC24 detects partial promotion failure, retries idempotently after restart, recalls only accepted items, and leaves project KB unchanged', async () => {
      const { jia, yi, bing, ding, old } = seedAc24Scenario()
      const kbBefore = knowledgeSnapshot()

      requireOk(await host.decide(trusted(), jia, 'accept'))
      requireOk(await host.decide(trusted(), yi, 'accept'))
      requireOk(await host.decide(trusted(), bing, 'reject'))

      const beforeList = requireOk(await host.list(trusted()))
      expect(sorted(beforeList.items.map((item) => item.documentId))).toEqual(
        sorted([jia, yi, bing, ding])
      )
      expect(beforeList.items.find((item) => item.documentId === jia)?.decision).toBe('accepted')
      expect(beforeList.items.find((item) => item.documentId === yi)?.decision).toBe('accepted')
      expect(beforeList.items.find((item) => item.documentId === bing)?.decision).toBe('rejected')
      expect(beforeList.items.find((item) => item.documentId === ding)?.decision).toBe(
        'unselected'
      )
      expect(beforeList.items.find((item) => item.documentId === ding)?.promotion).toBe(
        'not_selected'
      )

      // First promotion attempt: 甲 succeeds, 乙 fails at the document tag PATCH.
      server.behavior.failDocumentTagPatchForDocIds.add(yi)
      const first = requireOk(await host.promote(trusted()))
      expect(first.hasFailures).toBe(true)
      expect(first.allAcceptedPromoted).toBe(false)
      const firstById = new Map(first.items.map((item) => [item.documentId, item]))
      expect(firstById.get(jia)).toEqual({
        documentId: jia,
        decision: 'accepted',
        promotion: 'promoted',
        writeStatus: 'complete'
      })
      expect(firstById.get(yi)?.promotion).toBe('failed')
      expect(firstById.get(yi)?.promotionError).toMatch(/500|document patch failed/)
      expect(firstById.has(bing)).toBe(false)
      expect(firstById.has(ding)).toBe(false)
      expect(firstById.has(old)).toBe(false)

      expect(patchRequests().map((r) => r.path)).toEqual([
        expect.stringContaining(jia),
        expect.stringContaining(yi)
      ])
      expect(docTags(jia) ?? []).not.toContain('wip')
      for (const stillWip of [yi, bing, ding, old]) {
        expect(docTags(stillWip) ?? []).toContain('wip')
      }
      expect(docTags(yi) ?? []).toEqual(
        expect.arrayContaining(['wip', 'run:R1', 'worktree:W1', 'dispatch:D1'])
      )

      const afterPartialList = requireOk(await host.list(trusted()))
      expect(sorted(afterPartialList.items.map((item) => item.documentId))).toEqual(
        sorted([yi, bing, ding])
      )
      const partialById = new Map(afterPartialList.items.map((item) => [item.documentId, item]))
      expect(partialById.get(yi)?.decision).toBe('accepted')
      expect(partialById.get(yi)?.promotion).toBe('failed')
      expect(partialById.get(yi)?.promotionError).toBeTruthy()
      expect(partialById.get(bing)?.decision).toBe('rejected')
      expect(partialById.get(ding)?.decision).toBe('unselected')

      const partialRecall = await recallDocumentIds(
        provider,
        historylessCtx({ sessionId: 'historyless-partial', lineageRootId: 'historyless-partial' }),
        AC24_TOPIC
      )
      expect(partialRecall).toEqual([jia])
      expect(knowledgeSnapshot()).toBe(kbBefore)
      expect(knowledgeBankRequests()).toBe(0)
      expect(memoryPostRequests()).toBe(0)
      const patchCountAfterFirst = patchRequests().length

      // Retry after service restart using the same persisted accepted list.
      server.behavior.failDocumentTagPatchForDocIds.delete(yi)
      const restartedProvider = rememberProvider(storage)
      const restartedHost = createMockHostChannel(restartedProvider.experienceAcceptance)
      const restartedList = requireOk(await restartedHost.list(trusted()))
      const restartedById = new Map(
        restartedList.items.map((item) => [item.documentId, item])
      )
      expect(restartedById.get(yi)?.decision).toBe('accepted')
      expect(restartedById.get(yi)?.promotion).toBe('failed')
      expect(restartedById.get(bing)?.decision).toBe('rejected')
      expect(restartedById.get(ding)?.decision).toBe('unselected')

      const retry = requireOk(await restartedHost.promote(trusted()))
      expect(retry.hasFailures).toBe(false)
      expect(retry.allAcceptedPromoted).toBe(true)
      const retryById = new Map(retry.items.map((item) => [item.documentId, item]))
      expect(retryById.get(jia)).toEqual({
        documentId: jia,
        decision: 'accepted',
        promotion: 'promoted',
        writeStatus: 'complete'
      })
      expect(retryById.get(yi)).toEqual({
        documentId: yi,
        decision: 'accepted',
        promotion: 'promoted',
        writeStatus: 'complete'
      })
      expect(retryById.has(bing)).toBe(false)
      expect(retryById.has(ding)).toBe(false)

      const patchRequestsAfterRetry = patchRequests()
      expect(patchRequestsAfterRetry).toHaveLength(patchCountAfterFirst + 1)
      expect(patchRequestsAfterRetry[patchRequestsAfterRetry.length - 1]?.path).toContain(yi)
      expect(patchRequestsAfterRetry[patchRequestsAfterRetry.length - 1]?.path).not.toContain(
        jia
      )
      expect(docTags(yi) ?? []).not.toContain('wip')
      expect(docTags(yi) ?? []).not.toContain('run:R1')
      expect(docTags(yi) ?? []).not.toContain('worktree:W1')
      expect(docTags(jia) ?? []).not.toContain('wip')
      for (const notPromoted of [bing, ding, old]) {
        expect(docTags(notPromoted) ?? []).toContain('wip')
      }

      const recallCtx = historylessCtx({
        sessionId: 'historyless-after-retry',
        lineageRootId: 'historyless-after-retry'
      })
      const recalled = await recallDocumentIds(restartedProvider, recallCtx, AC24_TOPIC)
      expect(recalled).toEqual(sorted([jia, yi]))
      expect(recalled).not.toContain(bing)
      expect(recalled).not.toContain(ding)
      expect(recalled).not.toContain(old)

      const recallResult = await restartedProvider.recall({ ctx: recallCtx, query: AC24_TOPIC })
      const recalledText = recallResult.items.map((item) => item.content).join('\n')
      expect(recalledText).toContain('S08-AC24-MARKER-JIA')
      expect(recalledText).toContain('S08-AC24-MARKER-YI')
      expect(recalledText).not.toContain('S08-AC24-MARKER-BING')
      expect(recalledText).not.toContain('S08-AC24-MARKER-DING')
      expect(recalledText).not.toContain('S08-AC24-MARKER-OLD')

      // Third promotion: idempotent, no extra PATCH, no duplicate documents, accepted set stable.
      const patchCountBeforeRepeat = patchRequests().length
      const postBeforeRepeat = memoryPostRequests()
      const repeat = requireOk(await restartedHost.promote(trusted()))
      expect(repeat.hasFailures).toBe(false)
      expect(repeat.allAcceptedPromoted).toBe(true)
      expect(sorted(repeat.items.map((item) => item.documentId))).toEqual(sorted([jia, yi]))
      expect(repeat.items.every((item) => item.promotion === 'promoted')).toBe(true)
      expect(patchRequests()).toHaveLength(patchCountBeforeRepeat)
      expect(memoryPostRequests()).toBe(postBeforeRepeat)
      expect(await recallDocumentIds(restartedProvider, recallCtx, AC24_TOPIC)).toEqual(
        sorted([jia, yi])
      )
      expect(knowledgeSnapshot()).toBe(kbBefore)
      expect(knowledgeBankRequests()).toBe(0)

      // Other Bot's bank/recall cannot see the accepted items.
      const otherBotRecall = await restartedProvider.recall({
        ctx: historylessCtx({
          botId: OTHER_BOT,
          sessionId: 'other-bot-session',
          lineageRootId: 'other-bot-session'
        }),
        query: AC24_TOPIC
      })
      expect(otherBotRecall.items).toEqual([])

      // Rejected/unselected candidate decisions stay unchanged.
      const finalList = requireOk(await restartedHost.list(trusted()))
      const finalById = new Map(finalList.items.map((item) => [item.documentId, item]))
      expect(finalById.get(bing)?.decision).toBe('rejected')
      expect(finalById.get(ding)?.decision).toBe('unselected')
      expect(finalById.has(jia)).toBe(false)
      expect(finalById.has(yi)).toBe(false)

      // No project-knowledge-bank, document-link or ACL mutation requests were sent.
      const configPatches = server.requests.filter(
        (r) => r.method === 'PATCH' && r.path.endsWith('/config')
      )
      const kbCreates = server.requests.filter(
        (r) => r.path.startsWith('/v1/default/knowledge-banks') && r.method !== 'GET'
      )
      expect(configPatches).toHaveLength(0)
      expect(kbCreates).toHaveLength(0)
      const unrelatedMutations = server.requests.filter((r) => {
        if (r.method === 'GET') {
          return false
        }
        if (r.method === 'POST' && r.path.endsWith('/memories/recall')) {
          return false
        }
        if (r.method === 'PATCH' && r.path.includes('/documents/')) {
          return false
        }
        return true
      })
      expect(unrelatedMutations).toEqual([])
    })

    it('S08-AC24 reusing the same worktree isolates runs by run and dispatch tags', async () => {
      const ctxR1 = trusted()
      const ctxR2 = trusted({ runId: 'R2', dispatchId: 'D3' })
      const r1Doc = seedExperience(ctxR1, 'reuse-r1', 'S08-AC24-REUSE-R1 运行一待验收经历')
      const r2Doc = seedExperience(ctxR2, 'reuse-r2', 'S08-AC24-REUSE-R2 运行二待验收经历')
      expect(r1Doc).not.toBe(r2Doc)

      const listR1 = requireOk(await host.list(ctxR1))
      expect(listR1.items.map((item) => item.documentId)).toEqual([r1Doc])
      const listR2 = requireOk(await host.list(ctxR2))
      expect(listR2.items.map((item) => item.documentId)).toEqual([r2Doc])

      requireOk(await host.decide(ctxR1, r1Doc, 'accept'))
      const promotedR1 = requireOk(await host.promote(ctxR1))
      expect(promotedR1.items).toEqual([
        { documentId: r1Doc, decision: 'accepted', promotion: 'promoted', writeStatus: 'complete' }
      ])
      expect(docTags(r1Doc) ?? []).not.toContain('wip')
      expect(docTags(r1Doc) ?? []).not.toContain('run:R1')
      expect(docTags(r2Doc) ?? []).toEqual(
        expect.arrayContaining(['wip', 'run:R2', 'dispatch:D3', 'worktree:W1'])
      )

      const listR2After = requireOk(await host.list(ctxR2))
      expect(listR2After.items.map((item) => item.documentId)).toEqual([r2Doc])
      expect(listR2After.items[0]?.decision).toBe('unselected')
      expect(listR2After.items[0]?.promotion).toBe('not_selected')

      const recall = await recallDocumentIds(provider, historylessCtx(), 'S08-AC24-REUSE')
      expect(recall).toEqual([r1Doc])
    })

    it('S08-AC24 incomplete retain write is never marked promoted; promotion succeeds only after write completion', async () => {
      const ctx = trusted()
      const pendingDoc = seedExperience(
        ctx,
        'pending',
        `${AC24_TOPIC} S08-AC24-MARKER-PENDING 写入未完成`,
        { pending: true }
      )

      const initialList = requireOk(await host.list(trusted()))
      expect(initialList.items).toHaveLength(1)
      expect(initialList.items[0]?.documentId).toBe(pendingDoc)
      expect(initialList.items[0]?.writeStatus).toBe('pending')
      expect(initialList.items[0]?.decision).toBe('unselected')

      requireOk(await host.decide(trusted(), pendingDoc, 'accept'))
      const acceptedList = requireOk(await host.list(trusted()))
      expect(acceptedList.items[0]?.decision).toBe('accepted')
      expect(acceptedList.items[0]?.promotion).toBe('pending')
      expect(acceptedList.items[0]?.writeStatus).toBe('pending')

      const blocked = requireOk(await host.promote(trusted()))
      expect(blocked.hasFailures).toBe(true)
      expect(blocked.allAcceptedPromoted).toBe(false)
      expect(blocked.items).toEqual([
        {
          documentId: pendingDoc,
          decision: 'accepted',
          promotion: 'failed',
          promotionError: 'WRITE_INCOMPLETE',
          writeStatus: 'pending'
        }
      ])
      expect(patchRequests()).toHaveLength(0)
      expect(docTags(pendingDoc, TARGET_BOT, true) ?? []).toContain('wip')
      expect(
        await recallDocumentIds(
          provider,
          historylessCtx({ sessionId: 'pending-session', lineageRootId: 'pending-session' }),
          AC24_TOPIC
        )
      ).toEqual([])

      const failedList = requireOk(await host.list(trusted()))
      expect(failedList.items[0]?.decision).toBe('accepted')
      expect(failedList.items[0]?.promotion).toBe('failed')
      expect(failedList.items[0]?.promotionError).toBe('WRITE_INCOMPLETE')
      expect(failedList.items[0]?.writeStatus).toBe('pending')

      server.completePendingDocument(bankFor(TARGET_BOT), pendingDoc)
      const completedList = requireOk(await host.list(trusted()))
      expect(completedList.items[0]?.writeStatus).toBe('complete')

      const promoted = requireOk(await host.promote(trusted()))
      expect(promoted.hasFailures).toBe(false)
      expect(promoted.allAcceptedPromoted).toBe(true)
      expect(promoted.items).toEqual([
        {
          documentId: pendingDoc,
          decision: 'accepted',
          promotion: 'promoted',
          writeStatus: 'complete'
        }
      ])
      expect(patchRequests()).toHaveLength(1)
      expect(docTags(pendingDoc) ?? []).not.toContain('wip')
      expect(
        await recallDocumentIds(
          provider,
          historylessCtx({ sessionId: 'pending-session-2', lineageRootId: 'pending-session-2' }),
          AC24_TOPIC
        )
      ).toEqual([pendingDoc])

      const patchCount = patchRequests().length
      const repeated = requireOk(await host.promote(trusted()))
      expect(repeated.allAcceptedPromoted).toBe(true)
      expect(patchRequests()).toHaveLength(patchCount)
    })
  })
})