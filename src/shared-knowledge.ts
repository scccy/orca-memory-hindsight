import {
  assertClientKnowledgeBanksSupported,
  botIdFromBankId,
  botMemoryBankId,
  isCustomMemoryBankId,
  projectKeyFromKbId,
  projectKnowledgeBankId,
  readBankLinkedKbIds,
  resolveEffectiveBankId
} from './bank-scope.js'
import type { HindsightHttpClient } from './hindsight-client.js'
import type {
  MemoryProviderConfigRecord,
  ProjectDocSource,
  SharedKnowledgeApi,
  SharedKnowledgeEnsureProjectKBInput,
  SharedKnowledgeIngestProjectDocsInput,
  SharedKnowledgeLinkBotInput,
  SharedKnowledgeListLinkedKBsInput,
  SharedKnowledgeProjectKbInfo,
  SharedKnowledgeUnlinkBotInput
} from './memory-provider-spi.js'
import {
  contentSha256,
  diffKnowledgeDocs,
  discoverProjectDocSources
} from './project-doc-discovery.js'

export {
  botMemoryBankId,
  contentSha256,
  isCustomMemoryBankId,
  projectKnowledgeBankId,
  resolveEffectiveBankId
}

export type SharedKnowledgeAuth = {
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  botConfig?: MemoryProviderConfigRecord
}

type KnowledgeCache = {
  linkedBotsByKb: Map<string, Set<string>>
  linkedBanksByKb: Map<string, Set<string>>
  knownKbMeta: Map<
    string,
    { projectKey: string; name: string; docCount?: number; lastSyncedAt?: string }
  >
}

export class HindsightSharedKnowledge implements SharedKnowledgeApi {
  private readonly defaultClient: HindsightHttpClient
  private readonly resolveClient: (auth?: SharedKnowledgeAuth) => HindsightHttpClient
  private readonly backendCaches = new Map<string, KnowledgeCache>()

  private cacheFor(client: HindsightHttpClient): KnowledgeCache {
    let cache = this.backendCaches.get(client.endpoint)
    if (!cache) {
      cache = { linkedBotsByKb: new Map(), linkedBanksByKb: new Map(), knownKbMeta: new Map() }
      this.backendCaches.set(client.endpoint, cache)
    }
    return cache
  }

  constructor(
    client: HindsightHttpClient,
    resolveClient?: (auth?: SharedKnowledgeAuth) => HindsightHttpClient
  ) {
    this.defaultClient = client
    this.resolveClient = resolveClient ?? (() => this.defaultClient)
  }

  async ensureProjectKB(
    input: SharedKnowledgeEnsureProjectKBInput
  ): Promise<{ kbId: string; created: boolean }> {
    const client = this.resolveClient(input)
    await assertClientKnowledgeBanksSupported(client)
    const kbId = projectKnowledgeBankId(input.projectKey)
    const name = input.projectName ?? input.projectKey
    const existing = await client.getKnowledgeBank(kbId)
    this.cacheFor(client).knownKbMeta.set(kbId, {
      ...this.cacheFor(client).knownKbMeta.get(kbId),
      projectKey: input.projectKey,
      name,
      ...(existing?.document_count !== undefined ? { docCount: existing.document_count } : {})
    })
    if (existing) {
      return { kbId, created: false }
    }
    await client.createKnowledgeBank(kbId)
    this.cacheFor(client).knownKbMeta.set(kbId, {
      ...this.cacheFor(client).knownKbMeta.get(kbId),
      projectKey: input.projectKey,
      name,
      docCount: 0
    })
    return { kbId, created: true }
  }

  async ingestDocSources(
    kbId: string,
    sources: readonly ProjectDocSource[],
    auth?: SharedKnowledgeAuth
  ): Promise<{
    kbId: string
    ingestedCount: number
    skippedCount: number
    ingestedDocumentIds: string[]
    skippedUnchangedDocumentIds: string[]
    operationIds: string[]
  }> {
    const client = this.resolveClient(auth)
    await assertClientKnowledgeBanksSupported(client)
    if (sources.length === 0) {
      return {
        kbId,
        ingestedCount: 0,
        skippedCount: 0,
        ingestedDocumentIds: [],
        skippedUnchangedDocumentIds: [],
        operationIds: []
      }
    }

    const remoteDocs = await client.listKnowledgeBankDocuments(kbId)
    const { skippedIds, toIngest, items } = diffKnowledgeDocs(sources, remoteDocs.documents ?? [])
    if (toIngest.length === 0) {
      return {
        kbId,
        ingestedCount: 0,
        skippedCount: skippedIds.length,
        ingestedDocumentIds: [],
        skippedUnchangedDocumentIds: skippedIds,
        operationIds: []
      }
    }

    const res = await client.ingestKnowledgeTexts(kbId, items, false)
    const serverUnchanged = new Set(res.unchanged_document_ids ?? [])
    const ingestedDocumentIds: string[] = []

    for (const { source } of toIngest) {
      if (serverUnchanged.has(source.documentId)) {
        skippedIds.push(source.documentId)
      } else {
        ingestedDocumentIds.push(source.documentId)
      }
    }

    const projectKey = projectKeyFromKbId(kbId)
    const prevMeta = this.cacheFor(client).knownKbMeta.get(kbId)
    this.cacheFor(client).knownKbMeta.set(kbId, {
      projectKey: prevMeta?.projectKey ?? projectKey,
      name: prevMeta?.name ?? projectKey,
      docCount: sources.length,
      lastSyncedAt: new Date().toISOString()
    })

    return {
      kbId,
      ingestedCount: ingestedDocumentIds.length,
      skippedCount: skippedIds.length,
      ingestedDocumentIds,
      skippedUnchangedDocumentIds: skippedIds,
      operationIds: res.operation_ids ?? []
    }
  }

  async ingestProjectDocs(
    input: SharedKnowledgeIngestProjectDocsInput
  ): Promise<{ ingestedCount: number; skippedCount: number }> {
    const kbId = input.kbId ?? projectKnowledgeBankId(input.projectKey)
    const sources = await discoverProjectDocSources(input.repoRoot, input.paths)
    const res = await this.ingestDocSources(kbId, sources, input)
    return {
      ingestedCount: res.ingestedCount,
      skippedCount: res.skippedCount
    }
  }

  async listBotLinkedKBIds(botId: string, auth?: SharedKnowledgeAuth): Promise<string[]> {
    const client = this.resolveClient(auth)
    const bankId = resolveEffectiveBankId(botId, auth?.botConfig)
    const fromServer = await readBankLinkedKbIds(client, bankId).catch(() => [])
    const cached: string[] = []
    for (const [kbId, banks] of this.cacheFor(client).linkedBanksByKb.entries()) {
      if (banks.has(bankId)) {
        cached.push(kbId)
      }
    }
    return [...new Set([...fromServer, ...cached])]
  }

  async linkBotToProjectKB(input: SharedKnowledgeLinkBotInput): Promise<{ ok: boolean }> {
    if (input.permission && input.permission !== 'ro') {
      throw new Error(
        `Hindsight linked knowledge banks only support "ro" permission, got "${String(input.permission)}"`
      )
    }
    const client = this.resolveClient(input)
    await assertClientKnowledgeBanksSupported(client)
    const kbId = input.kbId ?? projectKnowledgeBankId(input.projectKey)
    const bankId = resolveEffectiveBankId(input.botId, input.botConfig)
    await client.ensureMemoryBank(bankId, `Orca Bot ${input.botId}`)
    const current = await readBankLinkedKbIds(client, bankId)
    const next = current.includes(kbId) ? current : [...current, kbId]
    if (next.length !== current.length) {
      await client.patchBankConfig(bankId, { knowledge_banks: next })
    }
    const cache = this.cacheFor(client)
    const bots = cache.linkedBotsByKb.get(kbId) ?? new Set<string>()
    bots.add(input.botId)
    cache.linkedBotsByKb.set(kbId, bots)
    const banks = cache.linkedBanksByKb.get(kbId) ?? new Set<string>()
    banks.add(bankId)
    cache.linkedBanksByKb.set(kbId, banks)
    if (!cache.knownKbMeta.has(kbId)) {
      cache.knownKbMeta.set(kbId, {
        projectKey: input.projectKey,
        name: input.projectKey
      })
    }
    return { ok: true }
  }

  async unlinkBotFromProjectKB(input: SharedKnowledgeUnlinkBotInput): Promise<{ ok: boolean }> {
    const client = this.resolveClient(input)
    const kbId = input.kbId ?? projectKnowledgeBankId(input.projectKey)
    const bankId = resolveEffectiveBankId(input.botId, input.botConfig)
    const current = await readBankLinkedKbIds(client, bankId)
    const next = current.filter((id) => id !== kbId)
    if (next.length !== current.length) {
      await client.patchBankConfig(bankId, { knowledge_banks: next })
    }
    const cache = this.cacheFor(client)
    cache.linkedBotsByKb.get(kbId)?.delete(input.botId)
    cache.linkedBanksByKb.get(kbId)?.delete(bankId)
    return { ok: true }
  }

  async listLinkedKBs(
    input: SharedKnowledgeListLinkedKBsInput = {}
  ): Promise<SharedKnowledgeProjectKbInfo[]> {
    const client = this.resolveClient(input)
    const kbsById = new Map<string, SharedKnowledgeProjectKbInfo>()

    const upsert = (kbId: string, patch: Partial<SharedKnowledgeProjectKbInfo>) => {
      const existing = kbsById.get(kbId)
      const localMeta = this.cacheFor(client).knownKbMeta.get(kbId)
      const projectKey =
        patch.projectKey ??
        existing?.projectKey ??
        localMeta?.projectKey ??
        projectKeyFromKbId(kbId)
      const docCount = patch.docCount ?? existing?.docCount ?? localMeta?.docCount
      const lastSyncedAt = patch.lastSyncedAt ?? existing?.lastSyncedAt ?? localMeta?.lastSyncedAt
      kbsById.set(kbId, {
        projectKey,
        kbId,
        name: patch.name ?? existing?.name ?? localMeta?.name ?? projectKey,
        linkedBotIds: [
          ...new Set([
            ...(existing?.linkedBotIds ?? []),
            ...(patch.linkedBotIds ?? []),
            ...(this.cacheFor(client).linkedBotsByKb.get(kbId) ?? [])
          ])
        ],
        ...(docCount !== undefined ? { docCount } : {}),
        ...(lastSyncedAt ? { lastSyncedAt } : {})
      })
    }

    for (const [kbId, meta] of this.cacheFor(client).knownKbMeta.entries()) {
      upsert(kbId, { projectKey: meta.projectKey, name: meta.name })
    }
    const [remoteKbs, remoteBanks, directBotKbs] = await Promise.all([
      client.listKnowledgeBanks({ timeoutMs: 3_000 }).catch(() => []),
      client.listBanks().catch(() => []),
      input.botId
        ? readBankLinkedKbIds(client, resolveEffectiveBankId(input.botId, input.botConfig)).catch(
            () => []
          )
        : Promise.resolve([])
    ])
    for (const remote of remoteKbs) {
      upsert(
        remote.bank_id,
        remote.document_count !== undefined ? { docCount: remote.document_count } : {}
      )
    }
    const targetBankId = input.botId
      ? resolveEffectiveBankId(input.botId, input.botConfig)
      : undefined
    for (const bank of remoteBanks) {
      const botId =
        input.botId && targetBankId === bank.bank_id ? input.botId : botIdFromBankId(bank.bank_id)
      if (!botId) {
        continue
      }
      for (const kbId of bank.knowledge_banks ?? []) {
        upsert(kbId, { linkedBotIds: [botId] })
      }
    }
    if (input.botId) {
      for (const kbId of directBotKbs) {
        upsert(kbId, { linkedBotIds: [input.botId] })
      }
    }

    let results = [...kbsById.values()]
    if (input.projectKey) {
      results = results.filter((entry) => entry.projectKey === input.projectKey)
    }
    if (input.botId) {
      results = results.filter((entry) => entry.linkedBotIds.includes(input.botId!))
    }
    return results
  }
}
