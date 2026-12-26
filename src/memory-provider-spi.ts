export type {
  MemoryAfterTurnInput,
  MemoryAutoInjectMode,
  MemoryBeforeTurnInput,
  MemoryBrowseEntry,
  MemoryBrowseInput,
  MemoryBrowseResult,
  MemoryChatVisibility,
  MemoryForgetInput,
  MemoryForgetResult,
  MemoryProvider,
  MemoryProviderCapabilities,
  MemoryProviderConfigField,
  MemoryProviderConfigFieldOption,
  MemoryProviderConfigRecord,
  MemoryProviderConfigValue,
  MemoryProviderDescriptor,
  MemoryProviderListFieldOptionsInput,
  MemoryProviderProvisionBotKeyInput,
  MemoryProviderProvisionBotKeyResult,
  MemoryProviderResolvedAuth,
  MemoryProviderStatus,
  MemoryProviderStatusInput,
  MemoryRecallInput,
  MemoryRecallItem,
  MemoryRecallResult,
  MemoryScopeBinding,
  MemoryScopeBindingPermission,
  MemoryScopeContext,
  MemoryScopePermission,
  MemoryScopePermissions,
  MemorySessionMcpConfig,
  MemorySessionRole,
  MemoryTurnMessage,
  MemoryWriteInput,
  MemoryWriteResult,
  SharedKnowledgeApi,
  SharedKnowledgeEnsureProjectKBInput,
  SharedKnowledgeIngestProjectDocsInput,
  SharedKnowledgeLinkBotInput,
  SharedKnowledgeListLinkedKBsInput,
  SharedKnowledgeProjectKbInfo,
  SharedKnowledgeUnlinkBotInput
} from './contracts/memory-providers/index.js'

export type HindsightInjectMode = 'auto' | 'manual' | 'deep' | 'pages' | 'recall' | 'off'

export type ExtractionMode = 'concise' | 'verbose' | 'verbatim' | 'chunks'

export type HindsightAdminConfig = {
  endpoint: string
  adminToken?: string
  reflectTimeoutMs?: string | number
  extractionMode?: ExtractionMode
}

export type HindsightBotConfig = {
  memoryBankId?: string
  botKey?: string
  autoInjectMode?: HindsightInjectMode
  syncCodingTemplate?: boolean
}

export type BeforeTurnStrategy = 'reflect' | 'pages' | 'recall'

export type BeforeTurnOutcomeDetails = {
  context: string
  strategyUsed: BeforeTurnStrategy
  degraded: boolean
  fallbackChain: BeforeTurnStrategy[]
  durationMs: number
}

export type MemoryPageSummary = {
  id: string
  name: string
  description?: string
  folder?: string
  tags?: string[]
  isStale?: boolean
}

export type HindsightDiagnosisDetails = {
  apiVersion?: string
  bankId: string
  bankExists: boolean
  linkedKBIds: string[]
  features: {
    knowledgeBanks: boolean
    bankConfigApi: boolean
    pages: boolean
    observations: boolean
  }
  checks: {
    name: string
    ok: boolean
    detail: string
  }[]
}

export type BotKeyClaims = {
  version: 1
  botId: string
  memoryBankId: string
  linkedKBIds: string[]
  permissions: Record<string, 'rw' | 'ro'>
  issuedAt: string
}

export type ProvisionBotKeyResult = {
  token: string
  claims: BotKeyClaims
}

export type ProjectDocSource = {
  documentId: string
  filename?: string
  content: string
  tags?: string[]
  strategy?: string
}
