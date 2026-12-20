import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema.js'

export const MEMORY_SCOPE_PERMISSIONS = ['rw', 'ro', 'none'] as const
export type MemoryScopePermission = (typeof MEMORY_SCOPE_PERMISSIONS)[number]

export const MEMORY_SCOPE_BINDING_PERMISSIONS = ['rw', 'ro', 'local', 'none'] as const
export type MemoryScopeBindingPermission = (typeof MEMORY_SCOPE_BINDING_PERMISSIONS)[number]

export const MEMORY_SESSION_ROLES = [
  'bot-chat',
  'worker-dispatch',
  'look-around',
  'tidy-up'
] as const
export const MemorySessionRoleSchema = lazyZodSchema(() => z.enum(MEMORY_SESSION_ROLES))
export type MemorySessionRole = (typeof MEMORY_SESSION_ROLES)[number]

export const MEMORY_AUTO_INJECT_MODES = ['auto', 'manual', 'deep'] as const
export type MemoryAutoInjectMode = (typeof MEMORY_AUTO_INJECT_MODES)[number]

export const MEMORY_CHAT_VISIBILITIES = [
  'private-home',
  'shared-channel',
  'non-owner',
  'unknown'
] as const
export const MemoryChatVisibilitySchema = lazyZodSchema(() =>
  z.enum(MEMORY_CHAT_VISIBILITIES)
)
export type MemoryChatVisibility = (typeof MEMORY_CHAT_VISIBILITIES)[number]

export const MEMORY_PROVIDER_CONFIG_FIELD_TYPES = ['string', 'url', 'boolean', 'select'] as const
export type MemoryProviderConfigFieldType = (typeof MEMORY_PROVIDER_CONFIG_FIELD_TYPES)[number]

export const MemoryScopePermissionsSchema = lazyZodSchema(() =>
  z.object({
    botPrivate: z.enum(MEMORY_SCOPE_PERMISSIONS),
    botProject: z.enum(MEMORY_SCOPE_PERMISSIONS),
    projectShared: z.enum(MEMORY_SCOPE_PERMISSIONS),
    sessionScratch: z.enum(MEMORY_SCOPE_PERMISSIONS)
  })
)
export type MemoryScopePermissions = z.infer<typeof MemoryScopePermissionsSchema>

export const MemoryScopeContextSchema = lazyZodSchema(() =>
  z.object({
    botId: z.string().min(1),
    botName: z.string().min(1),
    actorId: z.string().min(1),
    projectKey: z.string().min(1).optional(),
    projectName: z.string().min(1).optional(),
    repoRoot: z.string().min(1).optional(),
    worktreeId: z.string().min(1).optional(),
    isMainWorktree: z.boolean().optional(),
    branch: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    dispatchId: z.string().min(1).optional(),
    sessionId: z.string().min(1),
    lineageRootId: z.string().min(1),
    sessionRole: z.enum(MEMORY_SESSION_ROLES),
    chatVisibility: MemoryChatVisibilitySchema.optional(),
    isSharedChannel: z.boolean().optional(),
    externalWorkspaceId: z.string().min(1).optional(),
    externalChannelId: z.string().min(1).optional(),
    requesterId: z.string().min(1).optional(),
    isOwnerRequester: z.boolean().optional(),
    permissions: MemoryScopePermissionsSchema
  })
)
export type MemoryScopeContext = z.infer<typeof MemoryScopeContextSchema>

export const MemoryScopeBindingSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().min(1),
    label: z.string().min(1),
    permission: z.enum(MEMORY_SCOPE_BINDING_PERMISSIONS),
    location: z.string(),
    description: z.string()
  })
)
export type MemoryScopeBinding = z.infer<typeof MemoryScopeBindingSchema>

export const MemoryProviderConfigFieldOptionSchema = lazyZodSchema(() =>
  z.object({
    value: z.string(),
    label: z.string(),
    description: z.string().optional()
  })
)
export type MemoryProviderConfigFieldOption = z.infer<typeof MemoryProviderConfigFieldOptionSchema>

export const MemoryProviderConfigFieldSchema = lazyZodSchema(() =>
  z.object({
    key: z.string().min(1),
    label: z.string().min(1),
    type: z.enum(MEMORY_PROVIDER_CONFIG_FIELD_TYPES),
    secret: z.boolean().optional(),
    required: z.boolean().optional(),
    defaultValue: z.union([z.string(), z.boolean()]).optional(),
    placeholder: z.string().optional(),
    description: z.string().optional(),
    dynamicOptions: z.boolean().optional(),
    allowCustomValue: z.boolean().optional(),
    uniquePerBot: z.boolean().optional(),
    options: z.array(MemoryProviderConfigFieldOptionSchema).optional()
  })
)
export type MemoryProviderConfigField = z.infer<typeof MemoryProviderConfigFieldSchema>

export const MemoryProviderCapabilitiesSchema = lazyZodSchema(() =>
  z.object({
    autoInject: z.boolean(),
    autoRetain: z.boolean(),
    sharedKnowledgeBase: z.boolean(),
    autoProvisionBotKey: z.boolean(),
    hierarchicalRead: z.boolean().optional(),
    uriGuard: z.boolean().optional(),
    deepReflect: z.boolean().optional(),
    managedPages: z.boolean().optional(),
    nativeAclIsolation: z.boolean().optional(),
    sharedChannelIsolation: z.boolean().optional(),
    degradedFallback: z.boolean().optional()
  })
)
export type MemoryProviderCapabilities = z.infer<typeof MemoryProviderCapabilitiesSchema>

export const MemoryProviderDshConflictHooksSchema = lazyZodSchema(() =>
  z.object({
    pluginIds: z.array(z.string().min(1)).max(32).optional(),
    envFlags: z.record(z.string().min(1), z.string()).optional()
  })
)
export type MemoryProviderDshConflictHooks = z.infer<typeof MemoryProviderDshConflictHooksSchema>

export const MemoryProviderDescriptorSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().min(1),
    pluginId: z.string().min(1),
    name: z.string().min(1),
    version: z.string().min(1),
    summary: z.string(),
    capabilities: MemoryProviderCapabilitiesSchema,
    adminConfigSchema: z.array(MemoryProviderConfigFieldSchema),
    botConfigSchema: z.array(MemoryProviderConfigFieldSchema),
    dshConflictHooks: MemoryProviderDshConflictHooksSchema.optional()
  })
)
export type MemoryProviderDescriptor = z.infer<typeof MemoryProviderDescriptorSchema>

export const MemoryProviderStatusSchema = lazyZodSchema(() =>
  z.object({
    ok: z.boolean(),
    state: z.enum(['connected', 'degraded', 'unconfigured', 'error']),
    message: z.string().optional(),
    latencyMs: z.number().nonnegative().optional(),
    details: z.record(z.string(), z.unknown()).optional()
  })
)
export type MemoryProviderStatus = z.infer<typeof MemoryProviderStatusSchema>

export const MemoryRecallItemSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().optional(),
    content: z.string(),
    uri: z.string().optional(),
    scope: z.string().optional(),
    score: z.number().optional(),
    updatedAt: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional()
  })
)
export type MemoryRecallItem = z.infer<typeof MemoryRecallItemSchema>

export const MemoryRecallInputSchema = lazyZodSchema(() =>
  z.object({
    ctx: MemoryScopeContextSchema,
    query: z.string(),
    mode: z.enum(MEMORY_AUTO_INJECT_MODES).optional(),
    maxItems: z.number().int().positive().optional(),
    maxChars: z.number().int().positive().optional()
  })
)
export type MemoryRecallInput = z.infer<typeof MemoryRecallInputSchema>

export const MemoryRecallResultSchema = lazyZodSchema(() =>
  z.object({
    items: z.array(MemoryRecallItemSchema),
    formattedContext: z.string().optional(),
    truncated: z.boolean().optional()
  })
)
export type MemoryRecallResult = z.infer<typeof MemoryRecallResultSchema>

export const MemoryWriteInputSchema = lazyZodSchema(() =>
  z.object({
    ctx: MemoryScopeContextSchema,
    content: z.string(),
    scope: z.string().optional(),
    uri: z.string().optional(),
    title: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional()
  })
)
export type MemoryWriteInput = z.infer<typeof MemoryWriteInputSchema>

export const MemoryWriteResultSchema = lazyZodSchema(() =>
  z.object({
    ok: z.boolean(),
    id: z.string().optional(),
    uri: z.string().optional()
  })
)
export type MemoryWriteResult = z.infer<typeof MemoryWriteResultSchema>

export const MemoryForgetInputSchema = lazyZodSchema(() =>
  z.object({
    ctx: MemoryScopeContextSchema,
    queryOrUri: z.string().min(1),
    scope: z.string().optional()
  })
)
export type MemoryForgetInput = z.infer<typeof MemoryForgetInputSchema>

export const MemoryForgetResultSchema = lazyZodSchema(() =>
  z.object({
    ok: z.boolean(),
    removedCount: z.number().int().nonnegative().optional()
  })
)
export type MemoryForgetResult = z.infer<typeof MemoryForgetResultSchema>

export const MemoryBrowseInputSchema = lazyZodSchema(() =>
  z.object({
    ctx: MemoryScopeContextSchema,
    path: z.string().optional(),
    depth: z.number().int().positive().optional()
  })
)
export type MemoryBrowseInput = z.infer<typeof MemoryBrowseInputSchema>

export const MemoryBrowseEntrySchema = lazyZodSchema(() =>
  z.object({
    path: z.string(),
    name: z.string(),
    kind: z.enum(['dir', 'item']),
    summary: z.string().optional(),
    updatedAt: z.string().optional()
  })
)
export type MemoryBrowseEntry = z.infer<typeof MemoryBrowseEntrySchema>

export const MemoryBrowseResultSchema = lazyZodSchema(() =>
  z.object({
    entries: z.array(MemoryBrowseEntrySchema)
  })
)
export type MemoryBrowseResult = z.infer<typeof MemoryBrowseResultSchema>

export const MemoryTurnMessageSchema = lazyZodSchema(() =>
  z.object({
    role: z.enum(['user', 'assistant', 'system']),
    text: z.string(),
    timestamp: z.number().optional(),
    toolCalls: z.array(z.object({ name: z.string(), summary: z.string().optional() })).optional()
  })
)
export type MemoryTurnMessage = z.infer<typeof MemoryTurnMessageSchema>

export const MemoryBeforeTurnInputSchema = lazyZodSchema(() =>
  z.object({
    ctx: MemoryScopeContextSchema,
    userText: z.string(),
    mode: z.enum(MEMORY_AUTO_INJECT_MODES).optional()
  })
)
export type MemoryBeforeTurnInput = z.infer<typeof MemoryBeforeTurnInputSchema>

export const MemoryAfterTurnInputSchema = lazyZodSchema(() =>
  z.object({
    ctx: MemoryScopeContextSchema,
    turnId: z.string().min(1),
    messages: z.array(MemoryTurnMessageSchema),
    outcome: z.string().optional()
  })
)
export type MemoryAfterTurnInput = z.infer<typeof MemoryAfterTurnInputSchema>

export const MEMORY_SESSION_MCP_TOOL_OPERATION_ACCESS = ['read', 'write'] as const
export type MemorySessionMcpToolOperationAccess =
  (typeof MEMORY_SESSION_MCP_TOOL_OPERATION_ACCESS)[number]

export const MEMORY_SESSION_MCP_TOOL_OPERATION_SCOPES = [
  'botPrivate',
  'botProject',
  'projectShared',
  'sessionScratch'
] as const
export type MemorySessionMcpToolOperationScope =
  (typeof MEMORY_SESSION_MCP_TOOL_OPERATION_SCOPES)[number]

export const MemorySessionMcpToolOperationSchema = lazyZodSchema(() =>
  z.object({
    name: z.string().min(1),
    access: z.enum(MEMORY_SESSION_MCP_TOOL_OPERATION_ACCESS),
    scope: z.enum(MEMORY_SESSION_MCP_TOOL_OPERATION_SCOPES).optional()
  })
)
export type MemorySessionMcpToolOperation = z.infer<
  typeof MemorySessionMcpToolOperationSchema
>

export const MemorySessionMcpConfigSchema = lazyZodSchema(() =>
  z.object({
    name: z.string().min(1).optional(),
    transport: z.enum(['http', 'stdio']),
    url: z.string().url().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    toolOperations: z.array(MemorySessionMcpToolOperationSchema).optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional()
  })
)
export type MemorySessionMcpConfig = z.infer<typeof MemorySessionMcpConfigSchema>

export const SharedKnowledgeProjectKbInfoSchema = lazyZodSchema(() =>
  z.object({
    projectKey: z.string().min(1),
    kbId: z.string().min(1),
    name: z.string(),
    linkedBotIds: z.array(z.string()),
    docCount: z.number().int().nonnegative().optional(),
    lastSyncedAt: z.string().optional()
  })
)
export type SharedKnowledgeProjectKbInfo = z.infer<typeof SharedKnowledgeProjectKbInfoSchema>

export const MemoryProviderConfigValueSchema = lazyZodSchema(() =>
  z.union([z.string(), z.boolean()])
)
export type MemoryProviderConfigValue = z.infer<typeof MemoryProviderConfigValueSchema>

export const BotNativeMemorySchema = lazyZodSchema(() =>
  z.object({
    on: z.boolean()
  })
)
export type BotNativeMemory = z.infer<typeof BotNativeMemorySchema>

export const BotExternalMemorySchema = lazyZodSchema(() =>
  z.object({
    on: z.boolean(),
    providerId: z.string().min(1).nullable(),
    autoInjectMode: z.enum(MEMORY_AUTO_INJECT_MODES).optional().catch(undefined),
    botConfig: z
      .record(z.string().min(1), MemoryProviderConfigValueSchema)
      .optional()
      .catch(undefined),
    linkedProjectKeys: z.array(z.string().min(1)).max(100).optional().catch(undefined)
  })
)
export type BotExternalMemory = z.infer<typeof BotExternalMemorySchema>

export { botNativeMemoryOn, stripSecretConfigFields } from './memory-provider-config-sanitizer.js'
