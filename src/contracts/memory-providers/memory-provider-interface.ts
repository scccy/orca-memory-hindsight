import type {
  MemoryAfterTurnInput,
  MemoryBeforeTurnInput,
  MemoryBrowseInput,
  MemoryBrowseResult,
  MemoryForgetInput,
  MemoryForgetResult,
  MemoryProviderConfigFieldOption,
  MemoryProviderConfigValue,
  MemoryProviderDescriptor,
  MemoryProviderStatus,
  MemoryRecallInput,
  MemoryRecallResult,
  MemoryScopeBinding,
  MemoryScopeContext,
  MemorySessionMcpConfig,
  MemoryWriteInput,
  MemoryWriteResult,
  SharedKnowledgeProjectKbInfo
} from './memory-provider-schemas.js'

export type MemoryProviderConfigRecord = Record<string, MemoryProviderConfigValue>

export type MemoryProviderResolvedAuth = {
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  botConfig?: MemoryProviderConfigRecord
  botSecrets?: Record<string, string>
}

export type SharedKnowledgeEnsureProjectKBInput = {
  projectKey: string
  projectName?: string
  repoRoot?: string
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
}

export type SharedKnowledgeIngestProjectDocsInput = {
  projectKey: string
  kbId?: string
  repoRoot: string
  paths?: string[]
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
}

export type SharedKnowledgeLinkBotInput = {
  botId: string
  projectKey: string
  kbId?: string
  permission?: 'ro' | 'rw'
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  botConfig?: MemoryProviderConfigRecord
}

export type SharedKnowledgeUnlinkBotInput = {
  botId: string
  projectKey: string
  kbId?: string
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  botConfig?: MemoryProviderConfigRecord
}

export type SharedKnowledgeListLinkedKBsInput = {
  botId?: string
  projectKey?: string
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  botConfig?: MemoryProviderConfigRecord
}

export type SharedKnowledgeApi = {
  ensureProjectKB(
    input: SharedKnowledgeEnsureProjectKBInput
  ): Promise<{ kbId: string; created?: boolean }>
  ingestProjectDocs(
    input: SharedKnowledgeIngestProjectDocsInput
  ): Promise<{ ingestedCount: number; skippedCount?: number }>
  linkBotToProjectKB(input: SharedKnowledgeLinkBotInput): Promise<{ ok: boolean }>
  unlinkBotFromProjectKB(input: SharedKnowledgeUnlinkBotInput): Promise<{ ok: boolean }>
  listLinkedKBs(input: SharedKnowledgeListLinkedKBsInput): Promise<SharedKnowledgeProjectKbInfo[]>
}

export type MemoryProviderProvisionBotKeyInput = {
  botId: string
  botName: string
  adminConfig: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  existingBotConfig?: MemoryProviderConfigRecord
}

export type MemoryProviderProvisionBotKeyResult = {
  botSecrets: Record<string, string>
  botConfig?: MemoryProviderConfigRecord
}

export type MemoryProviderStatusInput = {
  ctx?: Partial<MemoryScopeContext>
  auth?: MemoryProviderResolvedAuth
}

export type MemoryProviderDescribeScopesInput = MemoryScopeContext & {
  auth?: MemoryProviderResolvedAuth
}

export type MemoryProviderSessionAuthInput = {
  ctx: MemoryScopeContext
  auth?: MemoryProviderResolvedAuth
}

export type MemoryProviderListFieldOptionsInput = {
  fieldKey: string
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
  botId?: string
}

export type MemoryProvider = {
  readonly descriptor: MemoryProviderDescriptor
  getStatus(
    ctxOrInput?: Partial<MemoryScopeContext> | MemoryProviderStatusInput
  ): Promise<MemoryProviderStatus>
  describeScopes(
    ctx: MemoryScopeContext,
    auth?: MemoryProviderResolvedAuth
  ): Promise<MemoryScopeBinding[]>
  listFieldOptions?(
    input: MemoryProviderListFieldOptionsInput
  ): Promise<MemoryProviderConfigFieldOption[]>
  onSessionStart?(ctx: MemoryScopeContext, auth?: MemoryProviderResolvedAuth): Promise<void>
  beforeTurn?(
    input: MemoryBeforeTurnInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryRecallResult | null>
  afterTurn?(input: MemoryAfterTurnInput & { auth?: MemoryProviderResolvedAuth }): Promise<void>
  beforeCompaction?(input: {
    ctx: MemoryScopeContext
    summaryHint?: string
    auth?: MemoryProviderResolvedAuth
  }): Promise<void>
  onSessionEnd?(ctx: MemoryScopeContext, auth?: MemoryProviderResolvedAuth): Promise<void>
  getSessionMcpConfig?(
    ctx: MemoryScopeContext,
    auth?: MemoryProviderResolvedAuth
  ): Promise<MemorySessionMcpConfig | null>
  provisionBotKey?(
    input: MemoryProviderProvisionBotKeyInput
  ): Promise<MemoryProviderProvisionBotKeyResult>
  recall(
    input: MemoryRecallInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryRecallResult>
  write(input: MemoryWriteInput & { auth?: MemoryProviderResolvedAuth }): Promise<MemoryWriteResult>
  forget(
    input: MemoryForgetInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryForgetResult>
  browse?(
    input: MemoryBrowseInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryBrowseResult>
  sharedKnowledge?: SharedKnowledgeApi
}

/** Worker IPC method names routed via `WORKER_METHODS.memoryProviderCall`. */
export const MEMORY_PROVIDER_WORKER_METHODS = [
  'getDescriptor',
  'getStatus',
  'describeScopes',
  'listFieldOptions',
  'onSessionStart',
  'beforeTurn',
  'afterTurn',
  'beforeCompaction',
  'onSessionEnd',
  'getSessionMcpConfig',
  'provisionBotKey',
  'recall',
  'write',
  'forget',
  'browse',
  'sharedKnowledge.ensureProjectKB',
  'sharedKnowledge.ingestProjectDocs',
  'sharedKnowledge.linkBotToProjectKB',
  'sharedKnowledge.unlinkBotFromProjectKB',
  'sharedKnowledge.listLinkedKBs'
] as const

export type MemoryProviderWorkerMethod = (typeof MEMORY_PROVIDER_WORKER_METHODS)[number]
