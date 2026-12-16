import type {
  MemoryProviderConfigFieldOption,
  MemoryProviderConfigValue,
  MemoryProviderDescriptor,
  MemoryProviderStatus,
  MemoryRecallItem,
  MemoryScopeBinding,
  MemoryScopeContext,
  SharedKnowledgeProjectKbInfo
} from './memory-provider-schemas.js'

export type MemoryProviderWorkerState =
  | 'inactive'
  | 'running'
  | 'restarting'
  | 'errored'
  | 'builtin'

export type PublicMemoryProviderInfo = {
  descriptor: MemoryProviderDescriptor
  enabled: boolean
  adminConfig: Record<string, MemoryProviderConfigValue>
  adminSecretConfigured: Record<string, boolean>
  workerState: MemoryProviderWorkerState
  pluginKey: string | null
  recallTimeoutMs: number
  retainTimeoutMs: number
  botSecretConfigured?: Record<string, boolean>
}

export type MemoryProviderDelegation = {
  delegateBotId: string | null
  allowedOperations: string[]
  updatedAt?: number
}

export type MemoryProviderDiagnoseResult = {
  providerId: string
  enabled: boolean
  status: MemoryProviderStatus
}

export type MemoryProviderDescribeBotScopesResult = {
  providerId: string
  ctx: MemoryScopeContext
  scopes: MemoryScopeBinding[]
}

export type MemoryProviderProvisionBotKeyRpcResult = {
  botId: string
  providerId: string
  provisioned: boolean
  configuredKeys: string[]
}

export type MemoryProviderUpdateBotSecretsResult = {
  botId: string
  providerId: string
  botSecretConfigured: Record<string, boolean>
}

export type MemoryProviderListProjectKbsResult = {
  supported: boolean
  kbs: SharedKnowledgeProjectKbInfo[]
}

export type MemoryProviderSyncProjectKbResult = {
  providerId: string
  projectKey: string
  created?: boolean
  kbId: string
  ingestedCount: number
  linked: boolean
}

export type MemoryProviderTestRecallResult = {
  providerId: string
  ctx: MemoryScopeContext
  tookMs: number
  items: MemoryRecallItem[]
  formattedContext?: string
}

export type MemoryProviderListFieldOptionsResult = {
  options: MemoryProviderConfigFieldOption[]
}
