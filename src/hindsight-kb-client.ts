import {
  isUnroutedNotFound,
  type HindsightTransport,
  type RequestOptions
} from './hindsight-transport.js'
import {
  HindsightHttpError,
  HindsightUnsupportedCapabilityError,
  type HindsightKnowledgeBankListResponse,
  type HindsightKnowledgeBankResponse,
  type HindsightKnowledgeDocumentListResponse,
  type HindsightKnowledgeIngestItem,
  type HindsightKnowledgeIngestResponse
} from './hindsight-types.js'

export class HindsightKnowledgeClient {
  private readonly transport: HindsightTransport

  constructor(transport: HindsightTransport) {
    this.transport = transport
  }

  private kbPath(kbId: string, suffix = ''): string {
    return `/v1/default/knowledge-banks/${encodeURIComponent(kbId)}${suffix}`
  }

  async listKnowledgeBanks(opts: RequestOptions = {}): Promise<HindsightKnowledgeBankResponse[]> {
    const res = await this.transport.requestJson<
      HindsightKnowledgeBankListResponse | HindsightKnowledgeBankResponse[]
    >('GET', '/v1/default/knowledge-banks', undefined, opts)
    if (res.status === 404 || !res.data) {
      return []
    }
    if (Array.isArray(res.data)) {
      return res.data
    }
    return res.data.knowledge_banks ?? res.data.items ?? []
  }

  async getKnowledgeBank(
    kbId: string,
    opts: RequestOptions = {}
  ): Promise<HindsightKnowledgeBankResponse | null> {
    this.transport.guard(kbId, 'read')
    const res = await this.transport.requestJson<HindsightKnowledgeBankResponse>(
      'GET',
      this.kbPath(kbId),
      undefined,
      opts
    )
    if (res.status === 404 && isUnroutedNotFound(res.rawText)) {
      throw new HindsightUnsupportedCapabilityError(
        'knowledge_banks',
        'GET /v1/default/knowledge-banks returned unrouted 404'
      )
    }
    return res.status === 404 ? null : res.data
  }

  async createKnowledgeBank(
    kbId: string,
    opts: RequestOptions = {}
  ): Promise<HindsightKnowledgeBankResponse> {
    this.transport.guard(kbId, 'write')
    const res = await this.transport.requestJson<HindsightKnowledgeBankResponse>(
      'POST',
      '/v1/default/knowledge-banks',
      { bank_id: kbId },
      { ...opts, tolerateStatuses: [409] }
    )
    if (res.status === 404) {
      throw new HindsightUnsupportedCapabilityError(
        'knowledge_banks',
        'POST /v1/default/knowledge-banks returned 404'
      )
    }
    if (res.status === 409 || !res.data) {
      const existing = await this.getKnowledgeBank(kbId, opts)
      if (!existing) {
        throw new HindsightHttpError('POST', '/v1/default/knowledge-banks', res.status, res.rawText)
      }
      return existing
    }
    return res.data
  }

  async listKnowledgeBankDocuments(
    kbId: string,
    opts: RequestOptions = {}
  ): Promise<HindsightKnowledgeDocumentListResponse> {
    this.transport.guard(kbId, 'read')
    const res = await this.transport.requestJson<HindsightKnowledgeDocumentListResponse>(
      'GET',
      this.kbPath(kbId, '/documents'),
      undefined,
      opts
    )
    return res.status === 404 || !res.data ? { documents: [], total: 0 } : res.data
  }

  async ingestKnowledgeTexts(
    kbId: string,
    items: HindsightKnowledgeIngestItem[],
    asyncIngest = false,
    opts: RequestOptions = {}
  ): Promise<HindsightKnowledgeIngestResponse> {
    this.transport.guard(kbId, 'write')
    const res = await this.transport.requestJson<HindsightKnowledgeIngestResponse>(
      'POST',
      this.kbPath(kbId, '/ingest'),
      { items, async: asyncIngest },
      { ...opts, tolerateStatuses: [202] }
    )
    if (res.status === 404 || !res.data) {
      throw new HindsightUnsupportedCapabilityError(
        'knowledge_banks',
        `POST ${this.kbPath(kbId, '/ingest')} returned ${res.status}`
      )
    }
    return res.data
  }
}
