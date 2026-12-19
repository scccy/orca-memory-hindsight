import { HindsightKnowledgeClient } from './hindsight-kb-client.js'
import { syncCodingBankTemplateBestEffort } from './coding-bank-template.js'
import {
  HindsightTransport,
  isUnroutedNotFound,
  type HindsightClientOptions,
  type RequestOptions
} from './hindsight-transport.js'
import type {
  HindsightBankConfigResponse,
  HindsightBankManifest,
  HindsightBankListResponse,
  HindsightBankSummary,
  HindsightKnowledgeBankResponse,
  HindsightKnowledgeDocumentListResponse,
  HindsightKnowledgeIngestItem,
  HindsightKnowledgeIngestResponse,
  HindsightListDocumentsResponse,
  HindsightPageResponse,
  HindsightPageSearchItem,
  HindsightPageSearchResponse,
  HindsightPageTreeNode,
  HindsightPageTreeResponse,
  HindsightRecallRequest,
  HindsightRecallResponse,
  HindsightReflectRequest,
  HindsightReflectResponse,
  HindsightRetainRequest,
  HindsightRetainResponse
} from './hindsight-types.js'
import { HindsightHttpError, HindsightUnsupportedCapabilityError } from './hindsight-types.js'

export type { HindsightClientOptions, RequestOptions }

export type EnsureMemoryBankOptions = RequestOptions & {
  /** Extraction mode that drives the coding bank template when syncing. */
  extractionMode?: unknown
  /** Set false to skip additive coding-bank template sync (default true). */
  syncTemplate?: boolean
}

export class HindsightHttpClient extends HindsightTransport {
  private readonly kb = new HindsightKnowledgeClient(this)
  private legacyPagesPaths = false
  pagesSupported: boolean | null = null

  private bankPath(bankId: string, suffix = ''): string {
    return `/v1/default/banks/${encodeURIComponent(bankId)}${suffix}`
  }

  async listBanks(opts: RequestOptions = {}): Promise<HindsightBankSummary[]> {
    const res = await this.requestJson<HindsightBankListResponse | HindsightBankSummary[]>(
      'GET',
      '/v1/default/banks',
      undefined,
      opts
    )
    if (res.status === 404 || !res.data) {
      return []
    }
    return Array.isArray(res.data) ? res.data : (res.data.banks ?? [])
  }

  async ensureMemoryBank(
    bankId: string,
    name?: string,
    opts: EnsureMemoryBankOptions = {}
  ): Promise<void> {
    this.guard(bankId, 'write')
    // Preserve existing/legacy banks instead of overwriting name, mission, or metadata via PUT.
    const existing = await this.getBankConfig(bankId, opts)
    if (existing === null) {
      await this.requestJson('PUT', this.bankPath(bankId), name ? { name } : {}, opts)
    }
    if (opts.syncTemplate !== false) {
      await syncCodingBankTemplateBestEffort(this, bankId, opts.extractionMode, opts)
    }
  }

  async getBankConfig(
    bankId: string,
    opts: RequestOptions = {}
  ): Promise<HindsightBankConfigResponse | null> {
    this.guard(bankId, 'read')
    const res = await this.requestJson<HindsightBankConfigResponse>(
      'GET',
      this.bankPath(bankId, '/config'),
      undefined,
      opts
    )
    return res.status === 404 ? null : res.data
  }

  async patchBankConfig(
    bankId: string,
    updates: Record<string, unknown>,
    opts: RequestOptions = {}
  ): Promise<HindsightBankConfigResponse> {
    this.guard(bankId, 'write')
    const res = await this.requestJson<HindsightBankConfigResponse>(
      'PATCH',
      this.bankPath(bankId, '/config'),
      { updates },
      opts
    )
    if (res.status === 404 || !res.data) {
      throw new HindsightUnsupportedCapabilityError(
        'bank_config_api',
        `PATCH ${this.bankPath(bankId, '/config')} returned ${res.status}`
      )
    }
    return res.data
  }

  /** Per-bank config overrides (empty object when the bank has none). */
  async readBankConfigOverrides(
    bankId: string,
    opts: RequestOptions = {}
  ): Promise<Record<string, unknown> | null> {
    const config = await this.getBankConfig(bankId, opts)
    if (config === null) {
      return null
    }
    const overrides = config.overrides
    return overrides && typeof overrides === 'object' ? overrides : {}
  }

  /**
   * Import a bank template manifest (POST /v1/default/banks/{bank_id}/import).
   * Returns false when the server does not support the import endpoint
   * (404/405) so callers can fall back to patchBankConfig.
   */
  async importBankManifest(
    bankId: string,
    manifest: HindsightBankManifest,
    opts: RequestOptions = {}
  ): Promise<boolean> {
    this.guard(bankId, 'write')
    const res = await this.requestJson<{ success?: boolean }>(
      'POST',
      this.bankPath(bankId, '/import'),
      manifest,
      { ...opts, tolerateStatuses: [...(opts.tolerateStatuses ?? []), 405] }
    )
    if (res.status === 404 || res.status === 405) {
      return false
    }
    if (res.data && typeof res.data === 'object' && res.data.success === false) {
      return false
    }
    return true
  }

  async retain(
    bankId: string,
    payload: HindsightRetainRequest,
    opts: RequestOptions = {}
  ): Promise<HindsightRetainResponse> {
    this.guard(bankId, 'write')
    const res = await this.requestJson<HindsightRetainResponse>(
      'POST',
      this.bankPath(bankId, '/memories'),
      payload,
      opts
    )
    if (res.status === 404 || res.data?.success === false) {
      throw new HindsightHttpError(
        'POST',
        this.bankPath(bankId, '/memories'),
        res.status,
        res.rawText
      )
    }
    return res.data ?? {}
  }

  async recall(
    bankId: string,
    payload: HindsightRecallRequest,
    opts: RequestOptions = {}
  ): Promise<HindsightRecallResponse> {
    this.guard(bankId, 'read')
    const res = await this.requestJson<HindsightRecallResponse>(
      'POST',
      this.bankPath(bankId, '/memories/recall'),
      payload,
      opts
    )
    return res.status === 404 || !res.data ? { results: [] } : res.data
  }

  async reflect(
    bankId: string,
    payload: HindsightReflectRequest,
    opts: RequestOptions = {}
  ): Promise<HindsightReflectResponse | null> {
    this.guard(bankId, 'read')
    const res = await this.requestJson<HindsightReflectResponse>(
      'POST',
      this.bankPath(bankId, '/reflect'),
      payload,
      opts
    )
    return res.status === 404 ? null : res.data
  }

  async listDocuments(
    bankId: string,
    params: { q?: string; limit?: number; offset?: number } = {},
    opts: RequestOptions = {}
  ): Promise<HindsightListDocumentsResponse> {
    this.guard(bankId, 'read')
    const search = new URLSearchParams()
    if (params.q) {
      search.set('q', params.q)
    }
    if (params.limit !== undefined) {
      search.set('limit', String(params.limit))
    }
    if (params.offset !== undefined) {
      search.set('offset', String(params.offset))
    }
    const query = search.toString()
    const res = await this.requestJson<HindsightListDocumentsResponse>(
      'GET',
      this.bankPath(bankId, `/documents${query ? `?${query}` : ''}`),
      undefined,
      opts
    )
    return res.status === 404 || !res.data ? { items: [], total: 0 } : res.data
  }

  async deleteDocument(
    bankId: string,
    documentId: string,
    opts: RequestOptions = {}
  ): Promise<boolean> {
    this.guard(bankId, 'write')
    const res = await this.requestJson<{ success?: boolean }>(
      'DELETE',
      this.bankPath(bankId, `/documents/${encodeURIComponent(documentId)}`),
      undefined,
      opts
    )
    return res.status !== 404 && res.data?.success !== false
  }

  async updateDocumentTags(
    bankId: string,
    documentId: string,
    patch: {
      addTags?: readonly string[]
      removeTags?: readonly string[]
      observationScopes?: readonly (readonly string[])[]
    },
    opts: RequestOptions = {}
  ): Promise<{ tags?: string[] }> {
    this.guard(bankId, 'write')
    const path = this.bankPath(bankId, `/documents/${encodeURIComponent(documentId)}`)
    const payload: {
      add_tags?: string[]
      remove_tags?: string[]
      observation_scopes?: string[][]
    } = {}
    if (patch.addTags && patch.addTags.length > 0) {
      payload.add_tags = [...patch.addTags]
    }
    if (patch.removeTags && patch.removeTags.length > 0) {
      payload.remove_tags = [...patch.removeTags]
    }
    if (patch.observationScopes && patch.observationScopes.length > 0) {
      payload.observation_scopes = patch.observationScopes.map((scope) => [...scope])
    }
    const res = await this.requestJson<{ success?: boolean; tags?: string[] }>(
      'PATCH',
      path,
      payload,
      opts
    )
    if (res.status === 404 || res.data?.success === false) {
      throw new HindsightHttpError('PATCH', path, res.status, res.rawText)
    }
    return res.data ?? {}
  }

  async clearMemories(bankId: string, opts: RequestOptions = {}): Promise<void> {
    this.guard(bankId, 'write')
    await this.requestJson('DELETE', this.bankPath(bankId, '/memories'), undefined, opts)
  }

  private pagesSubPath(sub: string, legacy: boolean): string {
    if (!legacy) {
      return `/pages${sub}`
    }
    return /^\/(tree|folders|search|export|nodes)\b/.test(sub)
      ? `/knowledge-base${sub}`
      : `/knowledge-base/pages${sub}`
  }

  private async pagesRequest<T>(
    bankId: string,
    sub: string,
    opts: RequestOptions = {}
  ): Promise<{ status: number; data: T | null } | null> {
    this.guard(bankId, 'read')
    const primary = await this.requestJson<T>(
      'GET',
      this.bankPath(bankId, this.pagesSubPath(sub, this.legacyPagesPaths)),
      undefined,
      opts
    )
    if (primary.status !== 404 || !isUnroutedNotFound(primary.rawText)) {
      this.pagesSupported = true
      return primary
    }
    if (!this.legacyPagesPaths) {
      const legacy = await this.requestJson<T>(
        'GET',
        this.bankPath(bankId, this.pagesSubPath(sub, true)),
        undefined,
        opts
      )
      if (legacy.status !== 404 || !isUnroutedNotFound(legacy.rawText)) {
        this.legacyPagesPaths = true
        this.pagesSupported = true
        return legacy
      }
    }
    this.pagesSupported = false
    return null
  }

  async getPageTree(bankId: string, opts: RequestOptions = {}): Promise<HindsightPageTreeNode[]> {
    const res = await this.pagesRequest<HindsightPageTreeResponse>(bankId, '/tree', opts)
    return !res || res.status === 404 ? [] : (res.data?.roots ?? [])
  }

  async searchPages(
    bankId: string,
    query: string,
    limit = 5,
    opts: RequestOptions = {}
  ): Promise<HindsightPageSearchItem[]> {
    const res = await this.pagesRequest<HindsightPageSearchResponse>(
      bankId,
      `/search?q=${encodeURIComponent(query)}&limit=${limit}`,
      opts
    )
    return !res || res.status === 404 ? [] : (res.data?.results ?? [])
  }

  async getPage(
    bankId: string,
    pageId: string,
    opts: RequestOptions = {}
  ): Promise<HindsightPageResponse | null> {
    const res = await this.pagesRequest<HindsightPageResponse>(
      bankId,
      `/${encodeURIComponent(pageId)}`,
      opts
    )
    return !res || res.status === 404 ? null : res.data
  }

  listKnowledgeBanks(opts?: RequestOptions): Promise<HindsightKnowledgeBankResponse[]> {
    return this.kb.listKnowledgeBanks(opts)
  }

  getKnowledgeBank(
    kbId: string,
    opts?: RequestOptions
  ): Promise<HindsightKnowledgeBankResponse | null> {
    return this.kb.getKnowledgeBank(kbId, opts)
  }

  createKnowledgeBank(
    kbId: string,
    opts?: RequestOptions
  ): Promise<HindsightKnowledgeBankResponse> {
    return this.kb.createKnowledgeBank(kbId, opts)
  }

  listKnowledgeBankDocuments(
    kbId: string,
    opts?: RequestOptions
  ): Promise<HindsightKnowledgeDocumentListResponse> {
    return this.kb.listKnowledgeBankDocuments(kbId, opts)
  }

  ingestKnowledgeTexts(
    kbId: string,
    items: HindsightKnowledgeIngestItem[],
    asyncIngest?: boolean,
    opts?: RequestOptions
  ): Promise<HindsightKnowledgeIngestResponse> {
    return this.kb.ingestKnowledgeTexts(kbId, items, asyncIngest, opts)
  }
}
