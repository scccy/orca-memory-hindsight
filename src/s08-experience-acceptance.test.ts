import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  HindsightMemoryProvider,
  buildExperienceTags,
  createHostTrustedContextAdapter,
  createMemoryOutboxStorage,
  experienceDocumentId,
  resolveEffectiveBankId,
  type ExperienceAcceptanceFailure,
  type HindsightOutboxStorage,
  type MemoryScopeContext
} from './index.js'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  createMockHostChannel,
  createMockHostEntry,
  createMockHostTrustedContext,
  HOST_V1_BOT_PERMISSIONS,
  HOST_V1_USER_PERMISSIONS,
  type MockHostChannel,
  type MockHostV1Context,
  type MockHostTrustedContextInput
} from './testing/mock-experience-host.js'

const TARGET_BOT = 'bot-main'
const OTHER_BOT = 'bot-other'
const PROJECT = 'proj-alpha'
const WORKTREE = 'W1'
const RUN = 'R1'
const DISPATCH = 'D1'
const REVIEWER_USER = { kind: 'user' as const, id: 'user-accept' }
const USER_ACCEPT = { kind: 'user' as const, id: 'user-accept' }
const WORKER_CALLER = { kind: 'worker' as const, id: 'worker-codex-d1' }
const AC24_TOPIC = 'S08-AC24-TOPIC'
const DEFAULT_PROVIDER_ID = 'hindsight'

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
      acceptanceStorage: storage,
      modeSwitch: { allowedUserIds: [REVIEWER_USER.id] }
    })
    host = createMockHostChannel(provider.experienceAcceptance)
  })

  afterEach(async () => {
    await server.stop()
  })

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
      ...overrides
    })
  }

  function userTrusted(overrides: MockHostTrustedContextInput = {}): MockHostV1Context {
    return trusted({ caller: REVIEWER_USER, ...overrides })
  }

  function rememberProvider(
    shared: HindsightOutboxStorage,
    endpointUrl = endpoint,
    providerId = DEFAULT_PROVIDER_ID
  ): HindsightMemoryProvider {
    return new HindsightMemoryProvider({
      adminConfig: { endpoint: endpointUrl },
      acceptanceStorage: shared,
      providerId
    })
  }

  function ownershipOf(
    ctx: MockHostV1Context,
    providerId = DEFAULT_PROVIDER_ID
  ): {
    providerId: string
    targetBotId: string
    projectKey?: string
    worktreeId?: string
    runId: string
    dispatchId: string
  } {
    return {
      providerId,
      targetBotId: ctx.botId,
      ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
      ...(ctx.worktreeId !== undefined ? { worktreeId: ctx.worktreeId } : {}),
      runId: ctx.runId ?? RUN,
      dispatchId: ctx.dispatchId ?? DISPATCH
    }
  }

  function docIdFor(
    ctx: MockHostV1Context,
    experienceId: string,
    providerId = DEFAULT_PROVIDER_ID
  ): string {
    return experienceDocumentId(ownershipOf(ctx, providerId), experienceId)
  }

  function seedExperience(
    ctx: MockHostV1Context,
    experienceId: string,
    content: string,
    options: {
      bankId?: string
      pending?: boolean
      scope?: 'private' | 'project'
      providerId?: string
    } = {}
  ): string {
    const ownership = ownershipOf(ctx, options.providerId ?? DEFAULT_PROVIDER_ID)
    const docId = experienceDocumentId(ownership, experienceId)
    const bankId = options.bankId ?? bankFor(ctx.botId)
    server.seedDocument(bankId, {
      documentId: docId,
      content,
      tags: buildExperienceTags({
        ...ownership,
        bankId,
        ...(options.scope ? { scope: options.scope } : {})
      }),
      pending: options.pending
    })
    return docId
  }

  function docTags(documentId: string, botId = TARGET_BOT, pending = false): string[] | undefined {
    const bank = server.banks.get(bankFor(botId))
    const list = pending ? bank?.pendingMemories : bank?.memories
    return list?.find((m) => m.documentId === documentId)?.tags
  }

  function docTagsInBank(
    bankId: string,
    documentId: string,
    pending = false
  ): string[] | undefined {
    const bank = server.banks.get(bankId)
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
      trusted({ botId: OTHER_BOT }),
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

      const humanList = requireOk(await host.list(userTrusted()))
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
        'NOT_READY'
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
        {
          remove_tags: ['wip', 'run:R1', 'worktree:W1:R1', 'worktree:W1'],
          add_tags: [`project:${PROJECT}`],
          observation_scopes: [[`project:${PROJECT}`]]
        }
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
          expect.arrayContaining(['wip', 'scope:private'])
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

      const humanList = requireOk(await host.list(userTrusted()))
      expect(humanList.items).toEqual(defaultList.items)

      const botAccept = requireFailure(
        await host.decide(trusted(), jia, 'accept')
      )
      expect(botAccept.code).toBe('DECIDER_UNAUTHORIZED')

      const forgedBotAccept = requireFailure(
        await host.call(
          trusted(),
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

      const unchanged = requireOk(await host.list(userTrusted()))
      expect(unchanged.items.find((item) => item.documentId === jia)?.decision).toBe('unselected')
      expect(patchRequests()).toHaveLength(0)

      const userAccepted = requireOk(
        await host.decide(userTrusted(), jia, 'accept')
      )
      expect(userAccepted.item.decider).toEqual(REVIEWER_USER)
      expect(userAccepted.item.decision).toBe('accepted')
      requireOk(await host.decide(userTrusted(), yi, 'reject'))

      const userOldAttempt = requireFailure(
        await host.decide(userTrusted(), oldRun, 'accept')
      )
      expect(userOldAttempt.code).toBe('OWNERSHIP_MISMATCH')

      const botPromote = requireFailure(await host.promote(trusted()))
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

      const promoted = requireOk(await host.promote(userTrusted()))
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
        await restartedHost.list(userTrusted())
      )
      const restartedById = new Map(restartedList.items.map((item) => [item.documentId, item]))
      expect(restartedById.get(yi)?.decision).toBe('rejected')
      expect(restartedById.get(bing)?.decision).toBe('unselected')
      expect(restartedById.has(jia)).toBe(false)

      const patchCount = patchRequests().length
      const repeated = requireOk(
        await restartedHost.promote(userTrusted())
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
          docIdFor(trusted(), 'jia'),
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

    it('S08-AC21 host v1: worker callers, missing caller, and missing dispatch fields are rejected for acceptance; human decider is caller.kind/id not actorId', async () => {
      const jia = seedExperience(trusted(), 'jia', 'S08-AC21-HOST-V1-JIA 待验收甲')
      const yi = seedExperience(trusted(), 'yi', 'S08-AC21-HOST-V1-YI 待验收乙')

      const { caller: _caller, ...withoutCaller } = trusted()
      const missingCaller = requireFailure(await host.call(withoutCaller, { op: 'list' }))
      expect(missingCaller.code).toBe('INVALID_HOST_CONTEXT')

      const { runId: _runId, dispatchId: _dispatchId, ...withoutDispatch } = trusted()
      const missingDispatch = requireFailure(await host.call(withoutDispatch, { op: 'list' }))
      expect(missingDispatch.code).toBe('INVALID_HOST_CONTEXT')

      const worker = trusted({ caller: WORKER_CALLER })
      for (const request of [
        { op: 'list' },
        { op: 'getMode' },
        { op: 'setMode', mode: 'human' },
        { op: 'decide', documentId: jia, decision: 'accept' },
        { op: 'promote' }
      ]) {
        const workerFailure = requireFailure(await host.call(worker, request))
        expect(workerFailure.code).toBe('CALLER_UNAUTHORIZED')
      }
      expect(requireOk(await host.getMode(trusted())).mode).toBe('bot')
      expect(patchRequests()).toHaveLength(0)
      const untouched = requireOk(await host.list(trusted()))
      expect(untouched.items.map((item) => item.decision)).toEqual(['unselected', 'unselected'])

      // Default bot mode decides by caller kind/id, not by actorId.
      const botWithLegacyActor = trusted({ actorId: 'legacy-actor' })
      const botDecision = requireOk(await host.decide(botWithLegacyActor, jia, 'accept'))
      expect(botDecision.item.decider).toEqual({ kind: 'bot', id: TARGET_BOT })

      // Human mode: only caller.kind=user decides; actorId and request/header
      // identity fields never override the trusted caller.
      const userWithLegacyActor = trusted({
        caller: USER_ACCEPT,
        actorId: 'legacy-actor'
      })
      expect(requireOk(await host.setMode(userWithLegacyActor, 'human')).mode).toBe('human')

      const botSpoof = trusted({
        caller: { kind: 'bot', id: TARGET_BOT },
        actorId: USER_ACCEPT.id
      })
      const botProxy = requireFailure(
        await host.call(
          botSpoof,
          {
            op: 'decide',
            documentId: yi,
            decision: 'accept',
            caller: USER_ACCEPT,
            actorId: 'legacy-actor',
            mode: 'human'
          },
          {
            headers: {
              'x-orca-memory-caller-kind': 'user',
              'x-orca-memory-caller-id': USER_ACCEPT.id,
              'x-orca-memory-review-mode': 'human'
            }
          }
        )
      )
      expect(botProxy.code).toBe('DECIDER_UNAUTHORIZED')
      const afterSpoof = requireOk(await host.list(trusted()))
      expect(afterSpoof.items.find((item) => item.documentId === yi)?.decision).toBe('unselected')

      const userDecision = requireOk(
        await host.decide(trusted({ caller: USER_ACCEPT, actorId: 'legacy-actor' }), yi, 'accept')
      )
      expect(userDecision.item.decider).toEqual({ kind: 'user', id: USER_ACCEPT.id })
      expect(userDecision.item.decision).toBe('accepted')
    })

    it('S08-AC21 host v1: optional project/worktree ownership is fixed at retain time and never backfilled from current context', async () => {
      const noTree = trusted({
        projectKey: null,
        worktreeId: null,
        caller: { kind: 'bot', id: TARGET_BOT }
      })
      const noTreeDoc = seedExperience(noTree, 'no-tree', 'S08-AC21-NO-TREE 无树经历')
      const treeDoc = seedExperience(trusted(), 'tree', 'S08-AC21-TREE 有树经历')
      const noTreeTags = docTags(noTreeDoc) ?? []

      expect(noTreeTags).toEqual(
        expect.arrayContaining([
          'wip',
          'scope:private',
          `bot:${TARGET_BOT}`,
          `bank:${bankFor(TARGET_BOT)}`,
          'run:R1',
          'dispatch:D1'
        ])
      )
      expect(noTreeTags.some((tag) => tag.startsWith('project:'))).toBe(false)
      expect(noTreeTags.some((tag) => tag.startsWith('worktree:'))).toBe(false)

      const noTreeList = requireOk(await host.list(noTree))
      expect(noTreeList.items.map((item) => item.documentId)).toEqual([noTreeDoc])
      expect(requireOk(await host.list(trusted())).items.map((item) => item.documentId)).toEqual([
        treeDoc
      ])

      const treeCtxSelectingNoTree = requireFailure(
        await host.decide(trusted(), noTreeDoc, 'accept')
      )
      expect(treeCtxSelectingNoTree.code).toBe('OWNERSHIP_MISMATCH')
      const noTreeSelectingTree = requireFailure(await host.decide(noTree, treeDoc, 'accept'))
      expect(noTreeSelectingTree.code).toBe('OWNERSHIP_MISMATCH')
      expect(patchRequests()).toHaveLength(0)
      expect(docTags(noTreeDoc) ?? []).toContain('wip')
      expect(docTags(treeDoc) ?? []).toContain('wip')
    })

    it('S08-AC21 no-worktree ownership rejects one-sided worktree tags and never backfills from the current context', async () => {
      const noTree = trusted({
        projectKey: PROJECT,
        worktreeId: null,
        caller: { kind: 'bot', id: TARGET_BOT }
      })
      const tree = trusted()
      const noTreeNode = seedExperience(noTree, 'one-sided-no-tree', 'S08-AC21-ONE-SIDED-NO-TREE')
      const treeNode = seedExperience(tree, 'one-sided-tree', 'S08-AC21-ONE-SIDED-TREE')

      expect(docTags(noTreeNode) ?? []).not.toContain('worktree:W1')
      expect(docTags(treeNode) ?? []).toContain('worktree:W1:R1')
      expect(requireOk(await host.list(noTree)).items.map((item) => item.documentId)).toEqual([
        noTreeNode
      ])
      expect(requireOk(await host.list(tree)).items.map((item) => item.documentId)).toEqual([
        treeNode
      ])

      expect(requireFailure(await host.decide(noTree, treeNode, 'accept')).code).toBe(
        'OWNERSHIP_MISMATCH'
      )
      expect(requireFailure(await host.decide(tree, noTreeNode, 'accept')).code).toBe(
        'OWNERSHIP_MISMATCH'
      )
      expect(patchRequests()).toHaveLength(0)
      expect(docTags(noTreeNode) ?? []).toContain('wip')
      expect(docTags(treeNode) ?? []).toContain('wip')
    })

    it('S08-AC21 provider and bank ownership is fixed at retain time; switching Provider or Bank cannot drift', async () => {
      const shared = createMemoryOutboxStorage()
      const providerA = rememberProvider(shared, endpoint, 'provider-a')
      const hostA = createMockHostChannel(providerA.experienceAcceptance)
      const jia = seedExperience(trusted(), 'provider-jia', 'S08-AC21-PROVIDER-JIA', {
        providerId: 'provider-a'
      })
      expect(docTags(jia) ?? []).toContain('provider:provider-a')
      const listedA = requireOk(await hostA.list(trusted()))
      expect(listedA.providerId).toBe('provider-a')
      expect(listedA.items[0]?.ownership).toMatchObject({
        providerId: 'provider-a',
        bankId: bankFor(TARGET_BOT)
      })
      expect(requireOk(await hostA.decide(trusted(), jia, 'accept')).item.decision).toBe(
        'accepted'
      )

      const providerB = rememberProvider(shared, endpoint, 'provider-b')
      const hostB = createMockHostChannel(providerB.experienceAcceptance)
      expect(requireOk(await hostB.list(trusted())).items).toEqual([])
      expect(requireFailure(await hostB.decide(trusted(), jia, 'accept')).code).toBe(
        'OWNERSHIP_MISMATCH'
      )
      expect(requireOk(await hostB.promote(trusted())).items).toEqual([])
      expect(patchRequests()).toHaveLength(0)
      expect(docTags(jia) ?? []).toContain('wip')

      const promotedA = requireOk(await hostA.promote(trusted()))
      expect(promotedA.hasFailures).toBe(false)
      expect(promotedA.items).toEqual([
        { documentId: jia, decision: 'accepted', promotion: 'promoted', writeStatus: 'complete' }
      ])
      expect(docTags(jia) ?? []).toEqual(
        expect.arrayContaining([
          'provider:provider-a',
          `bot:${TARGET_BOT}`,
          `bank:${bankFor(TARGET_BOT)}`,
          'scope:private',
          `project:${PROJECT}`,
          'dispatch:D1'
        ])
      )
      expect(docTags(jia) ?? []).not.toContain('wip')
      expect(patchRequests()).toHaveLength(1)

      // A different Bank for the same Provider/Bot cannot see or promote the
      // original document or reuse its acceptance state.
      const driftedProvider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        acceptanceStorage: shared,
        providerId: 'provider-a',
        botConfig: { memoryBankId: 'bank-reassigned' }
      })
      const driftedHost = createMockHostChannel(driftedProvider.experienceAcceptance)
      expect(requireOk(await driftedHost.list(trusted())).items).toEqual([])
      expect(requireFailure(await driftedHost.decide(trusted(), jia, 'accept')).code).toBe(
        'NOT_READY'
      )
      expect(requireOk(await driftedHost.promote(trusted())).items).toEqual([])
      expect(patchRequests()).toHaveLength(1)
      expect(docTags(jia) ?? []).not.toContain('wip')
    })

    it('S08-AC21 mock host entry rejects unauthorized callers before the plugin and forwards only trusted v1 business args', async () => {
      const jia = seedExperience(trusted(), 'jia', 'S08-AC21-ENTRY-JIA 待验收甲')
      seedExperience(
        trusted({ runId: 'R0', dispatchId: 'D0' }),
        'old',
        'S08-AC21-ENTRY-OLD 旧运行'
      )
      const entry = createMockHostEntry(provider.experienceAcceptance)
      const botInput = {
        targetDispatchId: DISPATCH,
        caller: { kind: 'bot' as const, id: TARGET_BOT },
        permissions: HOST_V1_BOT_PERMISSIONS
      }

      expect(entry.resolve({ ...botInput, caller: WORKER_CALLER })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'worker_caller',
        status: 403
      })
      expect(entry.resolve({ ...botInput, caller: null })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'invalid_caller',
        status: 403
      })
      expect(
        entry.resolve({ ...botInput, caller: { kind: 'bot', id: OTHER_BOT } })
      ).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'caller_not_allowed',
        status: 403
      })
      expect(entry.resolve({ ...botInput, targetDispatchId: 'D404' })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'invalid_dispatch',
        status: 404
      })
      expect(entry.resolve({ ...botInput, credential: 'expired' })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'invalid_credential',
        status: 401
      })
      expect(entry.resolve({ ...botInput, credential: 'revoked' })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'revoked',
        status: 404
      })
      expect(entry.resolve({ ...botInput, credential: 'impersonated' })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'impersonation',
        status: 403
      })
      expect(entry.resolve({ ...botInput, authorizedProjectKeys: ['proj-other'] })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'project_not_authorized',
        status: 403
      })
      expect(entry.resolve({ ...botInput, botAccessRevoked: true })).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        reason: 'caller_not_allowed',
        status: 403
      })

      const rejectedInvoke = await entry.invoke(
        { ...botInput, caller: WORKER_CALLER },
        { op: 'decide', documentId: jia, decision: 'accept' }
      )
      expect(rejectedInvoke.entry.ok).toBe(false)
      expect(rejectedInvoke.result).toBeUndefined()
      expect(entry.forwardedCalls).toBe(0)

      const userResolved = entry.resolve({
        targetDispatchId: DISPATCH,
        caller: USER_ACCEPT,
        permissions: HOST_V1_USER_PERMISSIONS,
        botAccessRevoked: true,
        session: { sessionId: 'user-accept-home', actorId: 'legacy-actor', sessionRole: 'bot-chat' }
      })
      expect(userResolved.ok).toBe(true)
      if (userResolved.ok) {
        expect(userResolved.ctx.botId).toBe(TARGET_BOT)
        expect(userResolved.ctx.runId).toBe(RUN)
        expect(userResolved.ctx.dispatchId).toBe(DISPATCH)
        expect(userResolved.ctx.caller).toEqual(USER_ACCEPT)
        expect(userResolved.ctx.actorId).toBe('legacy-actor')
        expect(userResolved.tools).toContain('experience.list')
      }

      const forwarded = await entry.invoke(
        botInput,
        {
          op: 'list',
          caller: USER_ACCEPT,
          targetDispatchId: 'D3',
          targetBotId: OTHER_BOT
        },
        {
          headers: {
            'x-orca-memory-caller-kind': 'user',
            'x-orca-memory-caller-id': USER_ACCEPT.id,
            'x-orca-memory-dispatch-id': 'D3'
          }
        }
      )
      expect(forwarded.entry.ok).toBe(true)
      expect(entry.forwardedCalls).toBe(1)
      const listResult = forwarded.result as {
        ok: boolean
        items?: { documentId: string }[]
      }
      expect(listResult.ok).toBe(true)
      expect(listResult.items?.map((item) => item.documentId)).toEqual([jia])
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
        expect.arrayContaining(['wip', 'run:R1', 'worktree:W1:R1', 'dispatch:D1'])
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
        expect.arrayContaining(['wip', 'run:R2', 'dispatch:D3', 'worktree:W1:R2'])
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

    it('S08-AC24 promotion retry recovers from persisted original ownership after temporary tags were removed', async () => {
      const baseStorage = createMemoryOutboxStorage()
      let failNextSet = false
      const flakyStorage: HindsightOutboxStorage = {
        get: (key) => baseStorage.get(key),
        set: async (key, value) => {
          if (failNextSet) {
            failNextSet = false
            throw new Error('state write failed after tag patch')
          }
          await baseStorage.set(key, value)
        },
        delete: (key) => baseStorage.delete?.(key) ?? Promise.resolve()
      }
      const flakyProvider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        acceptanceStorage: flakyStorage
      })
      const flakyHost = createMockHostChannel(flakyProvider.experienceAcceptance)
      const jia = seedExperience(trusted(), 'recover-jia', 'S08-AC24-RECOVER-JIA 晋升后重试')
      expect(requireOk(await flakyHost.decide(trusted(), jia, 'accept')).item.decision).toBe(
        'accepted'
      )

      failNextSet = true
      await expect(flakyHost.promote(trusted())).rejects.toThrow('state write failed after tag patch')
      // The Hindsight PATCH succeeded, but the plugin's promotion state write
      // failed; the document now has only permanent ownership tags.
      expect(patchRequests()).toHaveLength(1)
      const tagsAfterPatch = docTags(jia) ?? []
      expect(tagsAfterPatch).not.toContain('wip')
      expect(tagsAfterPatch).not.toContain('run:R1')
      expect(tagsAfterPatch).not.toContain('worktree:W1')
      expect(tagsAfterPatch).toEqual(
        expect.arrayContaining([
          'provider:hindsight',
          `bot:${TARGET_BOT}`,
          `bank:${bankFor(TARGET_BOT)}`,
          'scope:private',
          `project:${PROJECT}`,
          'dispatch:D1'
        ])
      )
      expect(requireOk(await flakyHost.list(trusted())).items).toEqual([])

      // A healthy restart recovers the accepted item from its persisted
      // ownership snapshot and permanent tags without re-patching.
      const recoveryProvider = rememberProvider(baseStorage)
      const recoveryHost = createMockHostChannel(recoveryProvider.experienceAcceptance)
      const recovered = requireOk(await recoveryHost.promote(trusted()))
      expect(recovered.hasFailures).toBe(false)
      expect(recovered.allAcceptedPromoted).toBe(true)
      expect(recovered.items).toEqual([
        { documentId: jia, decision: 'accepted', promotion: 'promoted', writeStatus: 'complete' }
      ])
      expect(patchRequests()).toHaveLength(1)
      expect(docTags(jia) ?? []).not.toContain('wip')
      expect(requireOk(await recoveryHost.promote(trusted())).items).toEqual([
        { documentId: jia, decision: 'accepted', promotion: 'promoted', writeStatus: 'complete' }
      ])
      expect(patchRequests()).toHaveLength(1)
    })

    it('S08-AC24 host v1 permissions: private promotion requires botPrivate=rw; botProject=rw cannot substitute; project scope requires mapping and botProject=rw', async () => {
      // Private-bank promotion succeeds with botPrivate=rw even when
      // botProject=none.
      const jia = seedExperience(trusted(), 'perm-jia', 'S08-AC24-PERM-JIA 私有可写')
      const privateOnly = trusted({
        permissions: {
          botPrivate: 'rw',
          botProject: 'none',
          projectShared: 'none',
          sessionScratch: 'none'
        }
      })
      expect(requireOk(await host.decide(privateOnly, jia, 'accept')).item.decision).toBe(
        'accepted'
      )
      const promotedPrivate = requireOk(await host.promote(privateOnly))
      expect(promotedPrivate.hasFailures).toBe(false)
      expect(promotedPrivate.items).toEqual([
        {
          documentId: jia,
          decision: 'accepted',
          promotion: 'promoted',
          writeStatus: 'complete'
        }
      ])
      expect(docTags(jia) ?? []).not.toContain('wip')
      expect(patchRequests()).toHaveLength(1)

      // Private-bank promotion must NOT accept botProject=rw in place of
      // botPrivate=rw.
      const yi = seedExperience(trusted(), 'perm-yi', 'S08-AC24-PERM-YI 项目可写私有不可写')
      const projectOnly = trusted({
        permissions: {
          botPrivate: 'none',
          botProject: 'rw',
          projectShared: 'ro',
          sessionScratch: 'none'
        }
      })
      expect(requireOk(await host.decide(projectOnly, yi, 'accept')).item.decision).toBe(
        'accepted'
      )
      const denied = requireOk(await host.promote(projectOnly))
      expect(denied.hasFailures).toBe(true)
      expect(denied.allAcceptedPromoted).toBe(false)
      const deniedById = new Map(denied.items.map((item) => [item.documentId, item]))
      expect(deniedById.get(jia)?.promotion).toBe('promoted')
      expect(deniedById.get(yi)).toMatchObject({
        documentId: yi,
        decision: 'accepted',
        promotion: 'failed',
        promotionError: 'PERMISSION_DENIED',
        writeStatus: 'complete'
      })
      expect(patchRequests()).toHaveLength(1)
      expect(docTags(yi) ?? []).toEqual(
        expect.arrayContaining(['wip', 'run:R1', 'worktree:W1:R1'])
      )
      const deniedList = requireOk(await host.list(projectOnly))
      expect(deniedList.items[0]).toMatchObject({
        documentId: yi,
        decision: 'accepted',
        promotion: 'failed',
        promotionError: 'PERMISSION_DENIED'
      })
      const restored = trusted({
        permissions: {
          botPrivate: 'rw',
          botProject: 'none',
          projectShared: 'none',
          sessionScratch: 'none'
        }
      })
      const retried = requireOk(await host.promote(restored))
      expect(retried.hasFailures).toBe(false)
      const retriedById = new Map(retried.items.map((item) => [item.documentId, item]))
      expect(retriedById.get(yi)).toEqual({
        documentId: yi,
        decision: 'accepted',
        promotion: 'promoted',
        writeStatus: 'complete'
      })
      expect(retriedById.get(jia)?.promotion).toBe('promoted')
      expect(patchRequests()).toHaveLength(2)

      // Project-scope candidate in a private bank without a configured
      // project-scope bank mapping is rejected, never promoted into private
      // bank/KB.
      const unmappedProject = seedExperience(
        trusted(),
        'perm-project-unmapped',
        'S08-AC24-PERM-PROJECT-UNMAPPED 项目范围未映射',
        { scope: 'project' }
      )
      const kbBefore = knowledgeSnapshot()
      expect(requireOk(await host.decide(trusted(), unmappedProject, 'accept')).item.decision).toBe(
        'accepted'
      )
      const unmappedResult = requireOk(await host.promote(trusted()))
      expect(unmappedResult.hasFailures).toBe(true)
      const unmappedById = new Map(
        unmappedResult.items.map((item) => [item.documentId, item])
      )
      expect(unmappedById.get(unmappedProject)).toMatchObject({
        documentId: unmappedProject,
        decision: 'accepted',
        promotion: 'failed',
        promotionError: 'UNSUPPORTED_SCOPE'
      })
      expect(patchRequests()).toHaveLength(2)
      expect(docTags(unmappedProject) ?? []).toEqual(
        expect.arrayContaining([
          'wip',
          `scope:project:${PROJECT}`,
          `project:${PROJECT}`
        ])
      )
      expect(knowledgeSnapshot()).toBe(kbBefore)
      expect(knowledgeBankRequests()).toBe(0)

      // When a project-scope bank mapping is provided, promotion writes to the
      // mapped project bank only with botProject=rw and the matching project.
      const projectBank = `${bankFor(TARGET_BOT)}::project::${PROJECT}`
      const mappedStorage = createMemoryOutboxStorage()
      const mappedProvider = new HindsightMemoryProvider({
        adminConfig: { endpoint },
        acceptanceStorage: mappedStorage,
        resolveProjectScopeBankId: ({ targetBotId, projectKey }) =>
          targetBotId === TARGET_BOT && projectKey === PROJECT ? projectBank : undefined
      })
      const mappedHost = createMockHostChannel(mappedProvider.experienceAcceptance)
      const mappedDoc = seedExperience(
        trusted(),
        'perm-project-mapped',
        'S08-AC24-PERM-PROJECT-MAPPED 项目范围映射',
        { bankId: projectBank, scope: 'project' }
      )
      const mappedPrivateOnly = trusted({
        permissions: {
          botPrivate: 'rw',
          botProject: 'none',
          projectShared: 'none',
          sessionScratch: 'none'
        }
      })
      expect(
        requireOk(await mappedHost.decide(mappedPrivateOnly, mappedDoc, 'accept')).item.decision
      ).toBe('accepted')
      const mappedDenied = requireOk(await mappedHost.promote(mappedPrivateOnly))
      expect(mappedDenied.hasFailures).toBe(true)
      expect(mappedDenied.items[0]).toMatchObject({
        documentId: mappedDoc,
        decision: 'accepted',
        promotion: 'failed',
        promotionError: 'PERMISSION_DENIED'
      })
      expect(patchRequests()).toHaveLength(2)
      expect(docTagsInBank(projectBank, mappedDoc) ?? []).toContain('wip')
      const mappedProjectOnly = trusted({
        permissions: {
          botPrivate: 'none',
          botProject: 'rw',
          projectShared: 'none',
          sessionScratch: 'none'
        }
      })
      const mappedPromoted = requireOk(await mappedHost.promote(mappedProjectOnly))
      expect(mappedPromoted.hasFailures).toBe(false)
      expect(mappedPromoted.items).toEqual([
        {
          documentId: mappedDoc,
          decision: 'accepted',
          promotion: 'promoted',
          writeStatus: 'complete'
        }
      ])
      const patches = patchRequests()
      expect(patches).toHaveLength(3)
      expect(patches[2]?.path).toContain(projectBank)
      expect(patches[2]?.body).toEqual({
        remove_tags: ['wip', 'run:R1', 'worktree:W1:R1', 'worktree:W1'],
        add_tags: [`project:${PROJECT}`],
        observation_scopes: [[`project:${PROJECT}`]]
      })
      expect(docTagsInBank(projectBank, mappedDoc) ?? []).not.toContain('wip')
      expect(knowledgeSnapshot()).toBe(kbBefore)
      expect(knowledgeBankRequests()).toBe(0)
    })
  })
})
