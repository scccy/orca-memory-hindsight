import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPluginWorkerApiTables,
  createPluginWorkerOrcaApi
} from './testing/plugin-worker-host.js'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import {
  BotScopeViolationError,
  BotToolRelayScopeGuard,
  HindsightMemoryProvider,
  HindsightUnsupportedCapabilityError,
  activateWorker,
  type MemoryScopeContext
} from './index.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function makeScope(overrides: Partial<MemoryScopeContext> = {}): MemoryScopeContext {
  return {
    botId: 'reviewer',
    botName: 'Reviewer',
    actorId: 'actor-1',
    projectKey: 'orca-app',
    projectName: 'Orca App',
    sessionId: 'sess-42',
    lineageRootId: 'sess-42',
    sessionRole: 'bot-chat',
    permissions: {
      botPrivate: 'rw',
      botProject: 'rw',
      projectShared: 'ro',
      sessionScratch: 'rw'
    },
    ...overrides
  }
}

describe('orca-memory-hindsight plugin', () => {
  let server: MockHindsightServer
  let endpoint: string
  let tempDirs: string[] = []

  beforeEach(async () => {
    server = new MockHindsightServer()
    endpoint = await server.start()
  })

  afterEach(async () => {
    await server.stop()
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true })
    }
    tempDirs = []
  })

  function makeRepoDir(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'hs-repo-'))
    tempDirs.push(dir)
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel)
      mkdirSync(resolve(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    return dir
  }

  it('declares valid v2 trusted-worker manifest aligned with Core MemoryProvider descriptor contract', () => {
    const manifestPath = resolve(import.meta.dirname, '../orca-plugin.json')
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!isRecord(manifest) || !isRecord(manifest.contributes)) {
      throw new Error('Expected manifest object with contributes')
    }
    const providers = Array.isArray(manifest.contributes.memoryProviders)
      ? manifest.contributes.memoryProviders.filter(isRecord)
      : []

    expect(manifest.manifestVersion).toBe(2)
    expect(manifest.execution).toBe('trusted-worker')
    const [provider] = providers
    expect(provider.id).toBe('hindsight')
    expect(provider.name).toBe('Hindsight')
    expect(provider.capabilities).toEqual({
      autoInject: true,
      autoRetain: true,
      sharedKnowledgeBase: true,
      autoProvisionBotKey: true,
      hierarchicalRead: true,
      uriGuard: false,
      deepReflect: true,
      managedPages: true,
      nativeAclIsolation: false,
      degradedFallback: true,
      sharedChannelIsolation: true
    })
    const adminFields = Array.isArray(provider.adminConfigSchema)
      ? provider.adminConfigSchema.filter(isRecord)
      : []
    const botFields = Array.isArray(provider.botConfigSchema)
      ? provider.botConfigSchema.filter(isRecord)
      : []
    expect(adminFields.map((f) => f.key)).toEqual([
      'endpoint',
      'adminToken',
      'reflectTimeoutMs',
      'extractionMode'
    ])
    expect(adminFields[0]).toMatchObject({
      label: 'Hindsight Endpoint',
      defaultValue: 'http://127.0.0.1:8888'
    })
    expect(botFields.map((f) => f.key)).toEqual(['memoryBankId', 'botKey', 'autoInjectMode'])
    expect(botFields[0]).toMatchObject({
      key: 'memoryBankId',
      dynamicOptions: true,
      allowCustomValue: true,
      uniquePerBot: true,
      required: false
    })
  })

  it('maps 3-layer Hindsight scopes accurately in describeScopes using Core MemoryScopeBinding', async () => {
    const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
    const scopes = await provider.describeScopes(makeScope())

    expect(scopes).toHaveLength(3)
    expect(scopes.map((s) => s.id)).toEqual([
      'l1-l2-memory-bank',
      'l3-project-kb',
      'l4-session-staging'
    ])
    expect(scopes[0]).toMatchObject({
      id: 'l1-l2-memory-bank',
      label: 'L1+L2 Merged Memory Bank',
      permission: 'rw'
    })
    expect(scopes[0].location).toContain('orca::bot::reviewer')
    expect(scopes[0].location).toContain('project:orca-app')
    expect(scopes[1]).toMatchObject({
      id: 'l3-project-kb',
      label: 'L3 Linked Knowledge Bank (RO)',
      permission: 'ro'
    })
    expect(scopes[1].location).toContain('kb::proj::orca-app')
    expect(scopes[2]).toMatchObject({
      id: 'l4-session-staging',
      label: 'L4 Orca Local Staging',
      permission: 'local'
    })
  })

  it('creates project KB from repoRoot docs, deduplicates by SHA-256, links RO, and reflects', async () => {
    const repoRoot = makeRepoDir({
      'README.md': 'Use pnpm check:changed before PR handoff.',
      'docs/arch.md': 'Memory banks isolate per-bot recall and retain.'
    })
    const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
    const kb = await provider.sharedKnowledge.ensureProjectKB({ projectKey: 'orca', repoRoot })
    expect(kb).toEqual({ kbId: 'kb::proj::orca', created: true })

    const kbSecond = await provider.sharedKnowledge.ensureProjectKB({
      projectKey: 'orca',
      repoRoot
    })
    expect(kbSecond).toEqual({ kbId: 'kb::proj::orca', created: false })

    const firstIngest = await provider.sharedKnowledge.ingestProjectDocs({
      projectKey: 'orca',
      kbId: kb.kbId,
      repoRoot
    })
    expect(firstIngest).toEqual({ ingestedCount: 2, skippedCount: 0 })

    const secondIngest = await provider.sharedKnowledge.ingestProjectDocs({
      projectKey: 'orca',
      kbId: kb.kbId,
      repoRoot
    })
    expect(secondIngest).toEqual({ ingestedCount: 0, skippedCount: 2 })

    const linkRes = await provider.sharedKnowledge.linkBotToProjectKB({
      botId: 'coder',
      projectKey: 'orca',
      kbId: kb.kbId,
      permission: 'ro'
    })
    expect(linkRes).toEqual({ ok: true })
    expect(await provider.sharedKnowledge.listLinkedKBs({ botId: 'coder' })).toMatchObject([
      {
        projectKey: 'orca',
        kbId: kb.kbId,
        linkedBotIds: ['coder']
      }
    ])

    const turn = await provider.beforeTurn({
      ctx: makeScope({ botId: 'coder', projectKey: 'orca' }),
      userText: 'pre-handoff checks',
      timeoutMs: 2000
    })
    expect(turn?.formattedContext).toContain('Use pnpm check:changed before PR handoff.')
    expect(turn?.items[0]?.metadata).toMatchObject({ strategyUsed: 'reflect', degraded: false })

    await provider.sharedKnowledge.unlinkBotFromProjectKB({
      botId: 'coder',
      projectKey: 'orca',
      kbId: kb.kbId
    })
    expect(await provider.sharedKnowledge.listLinkedKBs({ botId: 'coder' })).toEqual([])
  })

  it('executes 3-level beforeTurn fallback (reflect -> pages -> recall -> null) within timeoutMs', async () => {
    const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
    await provider.client.ensureMemoryBank('orca::bot::alpha')
    const bank = server.banks.get('orca::bot::alpha')!
    bank.pages.push({ id: 'kp-1', name: 'Build Rules', snippet: 'Always run oxlint' })
    bank.memories.push({
      id: 'm-1',
      content: 'Use Vitest maxWorkers=2 locally',
      documentId: 'note-1',
      tags: ['scope:private', 'project:orca-app'],
      metadata: {}
    })

    // 1) reflect 500 -> falls back to pages
    server.behavior.reflectStatus = 500
    const pagesHit = await provider.beforeTurn({
      ctx: makeScope({ botId: 'alpha' }),
      userText: 'oxlint',
      timeoutMs: 1000
    })
    expect(pagesHit?.items[0]?.metadata).toMatchObject({
      strategyUsed: 'pages',
      degraded: true,
      fallbackChain: ['reflect', 'pages']
    })
    expect(pagesHit?.formattedContext).toContain('Build Rules')

    // 2) reflect slow timeout + pages 500 -> falls back to recall within total timeoutMs budget
    server.behavior.reflectStatus = 200
    server.behavior.reflectDelayMs = 400
    server.behavior.pagesStatus = 500
    const started = performance.now()
    const recallHit = await provider.beforeTurn({
      ctx: makeScope({ botId: 'alpha' }),
      userText: 'vitest',
      timeoutMs: 200
    })
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(350)
    expect(recallHit?.items[0]?.metadata).toMatchObject({
      strategyUsed: 'recall',
      fallbackChain: ['reflect', 'pages', 'recall']
    })
    expect(recallHit?.formattedContext).toContain('Use Vitest maxWorkers=2 locally')

    // 3) all fail -> returns null without throwing
    server.behavior.recallStatus = 500
    const none = await provider.beforeTurn({
      ctx: makeScope({ botId: 'alpha' }),
      userText: 'anything',
      timeoutMs: 150
    })
    expect(none).toBeNull()
  })

  it('stages L4 turns locally, flushes incremental retain with per_tag, and handles Correction: overwrite', async () => {
    const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
    const ctx = makeScope({ botId: 'editor', projectKey: 'orca', sessionId: 's-1' })

    await provider.afterTurn({
      ctx,
      turnId: 't-1',
      messages: [{ role: 'user', text: 'Remember we use oxfmt' }],
      outcome: 'in_progress'
    })
    expect(server.banks.get('orca::bot::editor')?.memories ?? []).toHaveLength(0)

    await provider.afterTurn({
      ctx,
      turnId: 't-1',
      messages: [{ role: 'assistant', text: 'Noted, using oxfmt.' }],
      outcome: 'completed'
    })
    const retainedMemories = server.banks.get('orca::bot::editor')?.memories ?? []
    expect(retainedMemories).toHaveLength(1)
    expect(retainedMemories[0].tags).toEqual(['scope:private', 'project:orca'])

    // First write then Correction: overwrite with deterministic document_id & update_mode='replace'
    const first = await provider.write({
      ctx,
      content: 'Correction: test-runner Use jest for unit tests'
    })
    expect(first).toMatchObject({ ok: true, id: 'correction::test-runner' })

    const second = await provider.write({
      ctx,
      content: 'Correction: test-runner Use vitest instead of jest'
    })
    expect(second).toMatchObject({ ok: true, id: 'correction::test-runner' })

    const recalled = await provider.recall({ ctx, query: 'test-runner' })
    expect(recalled.items.some((i) => i.content.includes('vitest'))).toBe(true)
    expect(recalled.items.some((i) => i.content.includes('Use jest for unit tests'))).toBe(false)

    // Legacy /knowledge-base/* pages fallback & browse/forget
    server.behavior.legacyPagesOnly = true
    server.banks.get('orca::bot::editor')!.pages.push({
      id: 'kp-legacy',
      name: 'Conventions',
      description: 'Repo conventions'
    })
    const browsed = await provider.browse({ ctx })
    expect(browsed.entries.map((e) => e.name)).toContain('Conventions')
    expect(browsed.entries.some((e) => e.path === 'documents/correction::test-runner')).toBe(true)

    const forgot = await provider.forget({ ctx, queryOrUri: 'correction::test-runner' })
    expect(forgot).toEqual({ ok: true, removedCount: 1 })
  })

  it('enforces BotToolRelay scope guard and blocks unauthorized bankId or ro KB writes', async () => {
    const relayGuard = new BotToolRelayScopeGuard('test-relay-secret')
    const issuer = new HindsightMemoryProvider({ adminConfig: { endpoint }, relayGuard })

    await issuer.sharedKnowledge.ensureProjectKB({ projectKey: 'proj-x' })
    await issuer.sharedKnowledge.linkBotToProjectKB({
      botId: 'bot-a',
      projectKey: 'proj-x',
      permission: 'ro'
    })

    const provisioned = await issuer.provisionBotKey({
      botId: 'bot-a',
      botName: 'Bot A',
      adminConfig: { endpoint }
    })
    const token = provisioned.botSecrets.botKey
    expect(provisioned.botConfig).toEqual({ memoryBankId: 'orca::bot::bot-a' })

    const claims = relayGuard.verifyBotKey(token)
    expect(claims.memoryBankId).toBe('orca::bot::bot-a')
    expect(claims.linkedKBIds).toEqual(['kb::proj::proj-x'])
    expect(claims.permissions).toEqual({
      'orca::bot::bot-a': 'rw',
      'kb::proj::proj-x': 'ro'
    })

    // Direct guard checks
    expect(() => relayGuard.authorizeBankRequest(token, 'orca::bot::bot-a', 'write')).not.toThrow()
    expect(() => relayGuard.authorizeBankRequest(token, 'kb::proj::proj-x', 'read')).not.toThrow()
    expect(() => relayGuard.authorizeBankRequest(token, 'kb::proj::proj-x', 'write')).toThrow(
      BotScopeViolationError
    )
    expect(() => relayGuard.authorizeBankRequest(token, 'orca::bot::bot-b', 'read')).toThrow(
      BotScopeViolationError
    )

    // Provider-level guard via per-call auth blocks cross-bot access before any HTTP call
    const reqCountBefore = server.requests.length
    await expect(
      issuer.recall({
        ctx: makeScope({ botId: 'bot-b', projectKey: 'proj-x' }),
        query: 'secrets',
        auth: {
          adminConfig: { endpoint },
          botSecrets: { botKey: token }
        }
      })
    ).rejects.toThrow(BotScopeViolationError)
    expect(server.requests.length).toBe(reqCountBefore)

    const mcpConfig = await issuer.getSessionMcpConfig(makeScope({ botId: 'bot-a' }), {
      adminConfig: { endpoint },
      botSecrets: { botKey: token }
    })
    expect(mcpConfig).toMatchObject({
      name: 'memory-hindsight',
      transport: 'http',
      url: `${endpoint}/mcp/orca%3A%3Abot%3A%3Abot-a/`
    })
  })

  it('probes disabled knowledge_banks capability and reports degraded status cleanly', async () => {
    server.behavior.knowledgeBanksEnabled = false
    const provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })

    const status = await provider.getStatus({
      ctx: makeScope({ botId: 'bot-a', projectKey: 'proj-x' })
    })
    expect(status.ok).toBe(true)
    expect(status.state).toBe('degraded')
    expect(status.details).toMatchObject({
      features: { knowledgeBanks: false }
    })

    await expect(
      provider.sharedKnowledge.ensureProjectKB({ projectKey: 'proj-x' })
    ).rejects.toThrow(HindsightUnsupportedCapabilityError)
  })

  it('registers provider via orca.memoryProviders.register in worker activate(orca)', async () => {
    const tables = createPluginWorkerApiTables()
    const secretStore = new Map<string, string>()
    const orca = createPluginWorkerOrcaApi({
      tables,
      grantedCapabilities: ['storage:own', 'secrets:own', 'settings:own'],
      log: () => undefined,
      postToPanels: () => undefined,
      hostCall: async (method, params) => {
        if (method === 'settings.get') {
          return { settings: { endpoint, reflectTimeoutMs: '3000', extractionMode: 'concise' } }
        }
        if (method === 'secrets.get') {
          const key = isRecord(params) ? String(params.key ?? '') : ''
          return { value: secretStore.get(key) ?? null }
        }
        if (method === 'secrets.set') {
          const key = isRecord(params) ? String(params.key ?? '') : ''
          const value = isRecord(params) ? String(params.value ?? '') : ''
          secretStore.set(key, value)
          return {}
        }
        return {}
      }
    })

    await activateWorker(orca)
    const registered = tables.memoryProviders.get('hindsight')
    expect(registered).toBeDefined()
    expect(registered?.descriptor.id).toBe('hindsight')
    const status = await registered!.getStatus({
      ctx: makeScope({ botId: 'worker-bot' }),
      auth: { adminConfig: { endpoint } }
    })
    expect(status.state).toBe('connected')
    expect(secretStore.has('relaySigningSecret')).toBe(true)
  })

  it('provisionBotKey reads linked KBs from bot bank config without scanning /knowledge-banks', async () => {
    const relayGuard = new BotToolRelayScopeGuard('test-relay-secret')
    const provider = new HindsightMemoryProvider({ adminConfig: { endpoint }, relayGuard })
    await provider.client.ensureMemoryBank('orca::bot::bot-fast')
    await provider.client.patchBankConfig('orca::bot::bot-fast', {
      knowledge_banks: ['kb::proj::fast-proj']
    })

    const reqStart = server.requests.length
    const provisioned = await provider.provisionBotKey({
      botId: 'bot-fast',
      botName: 'Fast Bot',
      adminConfig: { endpoint }
    })
    const provPaths = server.requests.slice(reqStart).map((r) => r.path)
    expect(provPaths.some((p) => p.includes('/knowledge-banks'))).toBe(false)
    const claims = relayGuard.verifyBotKey(provisioned.botSecrets.botKey)
    expect(claims.linkedKBIds).toEqual(['kb::proj::fast-proj'])

    // listLinkedKBs still resolves bot-linked KBs even when /knowledge-banks returns 503.
    const failing = new HindsightMemoryProvider({
      adminConfig: { endpoint },
      fetchImpl: async (url, init) => {
        if (String(url).includes('/knowledge-banks')) {
          return new Response(JSON.stringify({ detail: 'knowledge embedder unavailable' }), {
            status: 503
          })
        }
        return fetch(url, init)
      }
    })
    const linked = await failing.sharedKnowledge.listLinkedKBs({ botId: 'bot-fast' })
    expect(linked.map((kb) => kb.kbId)).toEqual(['kb::proj::fast-proj'])
  })

  it('binds custom existing memoryBankId across full lifecycle without overwriting existing bank', async () => {
    const relayGuard = new BotToolRelayScopeGuard('test-relay-secret')
    const issuer = new HindsightMemoryProvider({ adminConfig: { endpoint }, relayGuard })

    // Pre-create a simulated legacy bank with a custom display name and pre-existing memory.
    await issuer.client.ensureMemoryBank('legacy-team-bank', 'Legacy Team Archive')
    await issuer.client.retain('legacy-team-bank', {
      async: false,
      items: [
        {
          content: 'Legacy deployment rule: freeze releases every Wednesday night.',
          document_id: 'legacy-doc-1',
          tags: ['scope:private', 'project:orca']
        }
      ]
    })

    // listFieldOptions returns existing banks when fieldKey is memoryBankId, and degrades cleanly otherwise.
    const bankOptions = await issuer.listFieldOptions({
      fieldKey: 'memoryBankId',
      adminConfig: { endpoint },
      adminSecrets: {},
      botId: 'bot-legacy'
    })
    expect(bankOptions.some((opt) => opt.value === 'legacy-team-bank')).toBe(true)
    expect(
      await issuer.listFieldOptions({
        fieldKey: 'otherField',
        adminConfig: { endpoint },
        adminSecrets: {},
        botId: 'bot-legacy'
      })
    ).toEqual([])
    expect(
      await issuer.listFieldOptions({
        fieldKey: 'memoryBankId',
        adminConfig: { endpoint: 'http://127.0.0.1:1' },
        adminSecrets: {},
        botId: 'bot-legacy'
      })
    ).toEqual([])

    const botConfig = { memoryBankId: 'legacy-team-bank' }
    const scope = makeScope({ botId: 'bot-legacy', projectKey: 'orca', sessionId: 'sess-legacy' })
    const scopes = await issuer.describeScopes(scope, { botConfig })
    expect(scopes[0].location).toContain('Bank: legacy-team-bank')
    expect(scopes[0].location).toContain('custom/existing bank')

    const reqStart = server.requests.length
    const provisioned = await issuer.provisionBotKey({
      botId: 'bot-legacy',
      botName: 'Legacy Bot',
      adminConfig: { endpoint },
      existingBotConfig: botConfig
    })
    const putBankCalls = server.requests
      .slice(reqStart)
      .filter((r) => r.method === 'PUT' && r.path === '/v1/default/banks/legacy-team-bank')
    expect(putBankCalls).toHaveLength(0)

    const token = provisioned.botSecrets.botKey
    const claims = relayGuard.verifyBotKey(token)
    expect(claims.memoryBankId).toBe('legacy-team-bank')
    expect(() => relayGuard.authorizeBankRequest(token, 'legacy-team-bank', 'write')).not.toThrow()
    expect(() => relayGuard.authorizeBankRequest(token, 'orca::bot::bot-legacy', 'read')).toThrow(
      BotScopeViolationError
    )

    const auth = {
      adminConfig: { endpoint },
      botConfig,
      botSecrets: { botKey: token }
    }
    const before = await issuer.beforeTurn({
      ctx: scope,
      userText: 'When is the deployment freeze?',
      auth
    })
    expect(before?.formattedContext).toContain('freeze releases every Wednesday night')

    const recalled = await issuer.recall({
      ctx: scope,
      query: 'deployment freeze',
      auth
    })
    expect(recalled.items[0]?.scope).toBe('legacy-team-bank')
    expect(recalled.items[0]?.content).toContain('freeze releases every Wednesday night')

    const written = await issuer.write({
      ctx: scope,
      content: 'Correction: freeze starts at 18:00.',
      auth
    })
    expect(written.uri).toMatch(/^hindsight:\/\/legacy-team-bank\//)

    const browsed = await issuer.browse({ ctx: scope, path: 'documents', auth })
    expect(browsed.entries.some((e) => e.name === 'legacy-doc-1')).toBe(true)

    await issuer.afterTurn({
      ctx: scope,
      turnId: 't-legacy-1',
      messages: [
        { role: 'user', text: 'Remember legacy note' },
        { role: 'assistant', text: 'Saved to legacy bank.' }
      ],
      auth
    })

    // Cross-bank URI targeting the default per-bot bank is rejected, while bound bank URI succeeds.
    await expect(
      issuer.forget({
        ctx: scope,
        queryOrUri: 'hindsight://orca::bot::bot-legacy/legacy-doc-1',
        auth
      })
    ).rejects.toThrow('Expected a Hindsight document URI for the current memory bank')

    const forgot = await issuer.forget({
      ctx: scope,
      queryOrUri: 'hindsight://legacy-team-bank/legacy-doc-1',
      auth
    })
    expect(forgot.removedCount).toBe(1)

    // Link KB onto the custom bound bank and verify MCP URL targets legacy-team-bank.
    await issuer.sharedKnowledge.ensureProjectKB({ projectKey: 'orca' })
    await issuer.sharedKnowledge.linkBotToProjectKB({
      botId: 'bot-legacy',
      projectKey: 'orca',
      permission: 'ro',
      botConfig
    })
    const linkedKbs = await issuer.sharedKnowledge.listLinkedKBs({
      botId: 'bot-legacy',
      botConfig
    })
    expect(linkedKbs.map((kb) => kb.kbId)).toEqual(['kb::proj::orca'])

    const mcp = await issuer.getSessionMcpConfig(scope, auth)
    expect(mcp?.url).toBe(`${endpoint}/mcp/legacy-team-bank/`)

    // Original bank display name was never overwritten by Orca.
    const banks = await issuer.client.listBanks()
    expect(banks.find((b) => b.bank_id === 'legacy-team-bank')?.name).toBe('Legacy Team Archive')

    // Invalid memoryBankId values are rejected.
    await expect(
      issuer.describeScopes(scope, { botConfig: { memoryBankId: '../secret-bank' } })
    ).rejects.toThrow('Invalid Hindsight memoryBankId')
    await expect(
      issuer.describeScopes(scope, { botConfig: { memoryBankId: 'foo/bar' } })
    ).rejects.toThrow('Invalid Hindsight memoryBankId')
  })
})
