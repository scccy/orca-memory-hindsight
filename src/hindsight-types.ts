export class HindsightHttpError extends Error {
  readonly status: number
  readonly method: string
  readonly path: string
  readonly responseText: string

  constructor(method: string, path: string, status: number, responseText: string) {
    super(`${method} ${path} -> ${status} ${responseText}`.trim())
    this.name = 'HindsightHttpError'
    this.status = status
    this.method = method
    this.path = path
    this.responseText = responseText
  }
}

export class HindsightUnsupportedCapabilityError extends Error {
  readonly capability: string

  constructor(capability: string, detail: string) {
    super(`Hindsight server capability "${capability}" is unavailable: ${detail}`)
    this.name = 'HindsightUnsupportedCapabilityError'
    this.capability = capability
  }
}

export class BotScopeViolationError extends Error {
  readonly botId: string
  readonly targetBankId: string
  readonly action: 'read' | 'write'

  constructor(botId: string, targetBankId: string, action: 'read' | 'write', reason: string) {
    super(`Bot "${botId}" denied ${action} on "${targetBankId}": ${reason}`)
    this.name = 'BotScopeViolationError'
    this.botId = botId
    this.targetBankId = targetBankId
    this.action = action
  }
}

export type HindsightVersionResponse = {
  api_version?: string
  features?: {
    observations?: boolean
    mcp?: boolean
    worker?: boolean
    bank_config_api?: boolean
    knowledge_banks?: boolean
    file_upload_api?: boolean
    document_export_api?: boolean
    document_import_api?: boolean
  }
}

export type HindsightTagGroup = Record<string, unknown>

export type HindsightMemoryItemInput = {
  content: string
  context?: string
  document_id?: string
  tags?: string[]
  strategy?: string
  observation_scopes?:
    | 'per_tag'
    | 'combined'
    | 'shared'
    | 'all_combinations'
    | string[]
    | string[][]
  timestamp?: string
  metadata?: Record<string, string>
  update_mode?: 'append' | 'replace'
}

export type HindsightRetainRequest = {
  items: HindsightMemoryItemInput[]
  async?: boolean
  operation_id?: string
}

export type HindsightRetainResponse = {
  success?: boolean
  bank_id?: string
  items_count?: number
  async?: boolean
  operation_id?: string
}

export type HindsightRecallRequest = {
  query: string
  types?: ('world' | 'experience' | 'observation')[]
  budget?: 'low' | 'mid' | 'high'
  max_tokens?: number
  tags?: string[]
  tags_match?: 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact'
  tag_groups?: HindsightTagGroup[]
  trace?: boolean
  query_timestamp?: string
}

export type HindsightRecallResultItem = {
  id: string
  text: string
  type?: string
  entities?: string[]
  context?: string
  occurred_start?: string
  occurred_end?: string
  chunk_id?: string
  tags?: string[]
  proof_count?: number
  document_id?: string
}

export type HindsightRecallResponse = {
  results?: HindsightRecallResultItem[]
}

export type HindsightReflectRequest = {
  query: string
  budget?: 'low' | 'mid' | 'high'
  max_tokens?: number
  tags?: string[]
  tags_match?: 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact'
  tag_groups?: HindsightTagGroup[]
  include?: Record<string, unknown>
}

export type HindsightReflectResponse = {
  text?: string
  based_on?: {
    memories?: { id?: string; text?: string; type?: string; tags?: string[] }[]
  }
}

export type HindsightBankConfigResponse = {
  bank_id: string
  config: Record<string, unknown> & {
    knowledge_banks?: string[] | null
    retain_extraction_mode?: string
  }
  overrides: Record<string, unknown> & {
    knowledge_banks?: string[] | null
  }
}

export type HindsightBankManifest = {
  version: '1'
  bank: Record<string, unknown>
  mental_models?: unknown[]
  directives?: unknown[]
}

export type HindsightPageTreeNode = {
  id: string
  kind: 'page' | 'folder'
  name: string
  parent_id?: string | null
  description?: string | null
  tags?: string[]
  is_stale?: boolean | null
  children?: HindsightPageTreeNode[]
}

export type HindsightPageTreeResponse = {
  roots?: HindsightPageTreeNode[]
}

export type HindsightPageSearchItem = {
  id: string
  name: string
  source_query?: string
  snippet?: string
  score?: number
  tags?: string[]
}

export type HindsightPageSearchResponse = {
  results?: HindsightPageSearchItem[]
  total?: number
}

export type HindsightPageResponse = {
  id: string
  name: string
  type?: string
  description?: string | null
  tags?: string[]
  body?: string | null
  markdown?: string
}

export type HindsightDocumentListItem = {
  id: string
  bank_id?: string
  content_hash?: string
  created_at?: string
  updated_at?: string
  text_length?: number
  memory_unit_count?: number
  tags?: string[]
}

export type HindsightListDocumentsResponse = {
  items?: HindsightDocumentListItem[]
  total?: number
  limit?: number
  offset?: number
}

export type HindsightKnowledgeBankResponse = {
  bank_id: string
  created_at?: string | null
  document_count?: number
  passage_count?: number
  ready_count?: number
  pending_count?: number
  failed_count?: number
}

export type HindsightKnowledgeBankListResponse = {
  knowledge_banks?: HindsightKnowledgeBankResponse[]
  items?: HindsightKnowledgeBankResponse[]
}

export type HindsightBankSummary = {
  bank_id: string
  name?: string
  knowledge_banks?: string[]
}

export type HindsightBankListResponse = {
  banks?: HindsightBankSummary[]
}

export type HindsightKnowledgeIngestItem = {
  document_id?: string
  text: string
  filename?: string
  tags?: string[]
  strategy?: string
}

export type HindsightKnowledgeIngestResponse = {
  document_ids?: string[]
  operation_ids?: string[]
  unchanged_document_ids?: string[]
}

export type HindsightKnowledgeDocumentResponse = {
  document_id: string
  filename?: string | null
  content_type?: string
  status?: string
  tags?: string[]
  updated_at?: string | null
}

export type HindsightKnowledgeDocumentListResponse = {
  documents?: HindsightKnowledgeDocumentResponse[]
  total?: number
}
