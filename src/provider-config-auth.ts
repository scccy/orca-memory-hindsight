import { createHash, randomUUID } from 'node:crypto'
import type { BotToolRelayScopeGuard } from './bot-key-relay.js'
import { HindsightHttpClient } from './hindsight-client.js'
import type { HindsightRecallResultItem, HindsightRetainRequest } from './hindsight-types.js'
import type {
  ExtractionMode,
  HindsightAdminConfig,
  HindsightInjectMode,
  MemoryAfterTurnInput,
  MemoryProviderConfigRecord,
  MemoryProviderResolvedAuth,
  MemoryProviderStatusInput,
  MemoryRecallItem,
  MemoryRecallResult,
  MemoryScopeContext,
  MemoryWriteInput
} from './memory-provider-spi.js'
import {
  buildScopeSourceContext,
  parseCorrectionTopic,
  resolveScopeTags,
  slugifyTopic
} from './session-staging.js'

export function parseTimeoutMs(raw: unknown, fallback = 5000): number {
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export function parseInjectMode(raw: unknown): HindsightInjectMode | undefined {
  return raw === 'auto' ||
    raw === 'manual' ||
    raw === 'deep' ||
    raw === 'pages' ||
    raw === 'recall' ||
    raw === 'off'
    ? raw
    : undefined
}

export function parseExtractionMode(raw: unknown): ExtractionMode | undefined {
  return raw === 'concise' || raw === 'verbose' || raw === 'verbatim' || raw === 'chunks'
    ? raw
    : undefined
}

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function parseUriDocumentId(uri: string, bankId: string): string {
  const match = /^hindsight:\/\/([^/]+)\/(.+)$/.exec(uri)
  if (!match || decodeURIComponent(match[1]) !== bankId) {
    throw new Error('Expected a Hindsight document URI for the current memory bank')
  }
  const documentId = decodeURIComponent(match[2])
  if (!documentId.trim() || documentId === '.' || documentId === '..') {
    throw new Error('Invalid Hindsight document ID')
  }
  return documentId
}

function correctionKey(topic: string): string {
  const normalized = topic.trim().normalize('NFC').toLowerCase()
  const slug = slugifyTopic(normalized)
  // Preserve existing canonical IDs, but distinguish lossy and truncated slugs.
  return normalized === slug
    ? slug
    : `${slug}.${createHash('sha256').update(normalized).digest('hex').slice(0, 24)}`
}

export function toStringMetadata(
  input: Record<string, unknown> | undefined
): Record<string, string> {
  if (!input) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== null) {
      out[key] = String(value)
    }
  }
  return out
}

function isStatusEnvelope(
  value: Partial<MemoryScopeContext> | MemoryProviderStatusInput
): value is MemoryProviderStatusInput {
  return 'ctx' in value || 'auth' in value
}

export function unpackStatusInput(
  ctxOrInput?: Partial<MemoryScopeContext> | MemoryProviderStatusInput
): {
  ctx?: Partial<MemoryScopeContext>
  auth?: MemoryProviderResolvedAuth
} {
  if (ctxOrInput && typeof ctxOrInput === 'object') {
    if (isStatusEnvelope(ctxOrInput)) {
      return { ctx: ctxOrInput.ctx, auth: ctxOrInput.auth }
    }
    return { ctx: ctxOrInput }
  }
  return {}
}

export function resolveInjectMode(
  requestedRaw: unknown,
  configRaw: unknown,
  defaultMode: HindsightInjectMode | undefined
): HindsightInjectMode {
  const configMode = parseInjectMode(configRaw) ?? defaultMode
  const requestedMode = parseInjectMode(requestedRaw)
  if (requestedMode === 'manual') {
    return 'manual'
  }
  if (configMode && (!requestedMode || requestedMode === 'auto')) {
    return configMode
  }
  return requestedMode ?? configMode ?? 'auto'
}

export function buildAfterTurnRetain(
  input: MemoryAfterTurnInput,
  content: string,
  extractionRaw: unknown
): HindsightRetainRequest {
  const extractionMode = parseExtractionMode(extractionRaw)
  return {
    async: true,
    operation_id: randomUUID(),
    items: [
      {
        content,
        context: buildScopeSourceContext(input.ctx),
        document_id: `turn::${input.ctx.sessionId}::${input.turnId}`,
        tags: resolveScopeTags(input.ctx),
        observation_scopes: 'per_tag',
        ...(extractionMode ? { strategy: extractionMode } : {}),
        metadata: {
          source: 'orca',
          botId: input.ctx.botId,
          outcome: input.outcome ?? 'completed',
          ...(input.ctx.projectKey ? { projectKey: input.ctx.projectKey } : {})
        }
      }
    ]
  }
}

export function buildWriteRetain(
  bankId: string,
  input: MemoryWriteInput
): { documentId: string; uri: string; payload: HindsightRetainRequest } {
  const correctionTopic = parseCorrectionTopic(input.content)
  const topicSlug = correctionTopic ? correctionKey(correctionTopic) : undefined
  const tags = resolveScopeTags(
    input.ctx,
    topicSlug ? ['correction', `correction:${topicSlug}`] : undefined
  )
  const documentId =
    input.uri !== undefined
      ? parseUriDocumentId(input.uri, bankId)
      : topicSlug
        ? `correction::${topicSlug}`
        : `note::${randomUUID()}`
  const uri =
    input.uri ?? `hindsight://${encodeURIComponent(bankId)}/${encodeURIComponent(documentId)}`
  return {
    documentId,
    uri,
    payload: {
      async: false,
      operation_id: randomUUID(),
      items: [
        {
          content: input.content,
          context: buildScopeSourceContext(input.ctx),
          document_id: documentId,
          tags,
          observation_scopes: 'per_tag',
          ...(correctionTopic ? { update_mode: 'replace' as const } : {}),
          metadata: {
            source: 'orca',
            botId: input.ctx.botId,
            ...(input.title ? { title: input.title } : {}),
            ...(input.scope ? { scope: input.scope } : {}),
            ...(correctionTopic ? { correctionTopic, supersedes: topicSlug ?? '' } : {}),
            ...toStringMetadata(input.metadata)
          }
        }
      ]
    }
  }
}

export function buildRecallResult(
  bankId: string,
  rawResults: readonly HindsightRecallResultItem[],
  maxItems = 20,
  maxChars = Number.POSITIVE_INFINITY
): MemoryRecallResult {
  const items: MemoryRecallItem[] = []
  let remainingChars = maxChars
  let truncated = false

  for (const item of rawResults.slice(0, maxItems)) {
    if (remainingChars <= 0) {
      truncated = true
      break
    }
    const text = item.text.length > remainingChars ? item.text.slice(0, remainingChars) : item.text
    if (text.length < item.text.length) {
      truncated = true
    }
    remainingChars -= text.length
    items.push({
      id: item.id,
      content: text,
      uri: `hindsight://${encodeURIComponent(bankId)}/${encodeURIComponent(item.document_id ?? item.id)}`,
      scope: bankId,
      ...(item.occurred_start ? { updatedAt: item.occurred_start } : {}),
      metadata: {
        ...(item.type ? { type: item.type } : {}),
        ...(item.context ? { context: item.context } : {}),
        ...(item.tags ? { tags: item.tags } : {}),
        ...(item.document_id ? { documentId: item.document_id } : {}),
        ...(item.proof_count !== undefined ? { proofCount: item.proof_count } : {})
      }
    })
  }

  const formattedContext =
    items.length > 0 ? items.map((item) => `- ${item.content}`).join('\n') : undefined
  return {
    items,
    ...(formattedContext ? { formattedContext } : {}),
    ...(truncated ? { truncated: true } : {})
  }
}

export type ClientAuthInput = {
  adminConfig?: MemoryProviderConfigRecord
  adminSecrets?: Record<string, string>
}

export function resolveEndpointAndToken(
  defaults: HindsightAdminConfig,
  defaultTimeoutMs: number,
  auth?: ClientAuthInput
): { endpoint: string; adminToken?: string; timeoutMs: number } {
  const endpoint =
    nonEmptyString(auth?.adminConfig?.endpoint) ?? nonEmptyString(defaults.endpoint) ?? ''
  const adminToken =
    nonEmptyString(auth?.adminSecrets?.adminToken) ??
    nonEmptyString(auth?.adminConfig?.adminToken) ??
    nonEmptyString(defaults.adminToken)
  const timeoutMs = parseTimeoutMs(auth?.adminConfig?.reflectTimeoutMs, defaultTimeoutMs)
  return { endpoint, adminToken, timeoutMs }
}

export function resolveAuthBotKey(
  defaultBotKey: string | undefined,
  auth?: MemoryProviderResolvedAuth
): string | undefined {
  return (
    nonEmptyString(auth?.botSecrets?.botKey) ??
    nonEmptyString(auth?.botConfig?.botKey) ??
    nonEmptyString(defaultBotKey)
  )
}

export function buildScopedClient(params: {
  defaults: HindsightAdminConfig
  defaultClient: HindsightHttpClient
  defaultTimeoutMs: number
  relayGuard: BotToolRelayScopeGuard
  fetchImpl?: typeof fetch
  auth?: ClientAuthInput
  botKey?: string
}): HindsightHttpClient {
  const { endpoint, adminToken, timeoutMs } = resolveEndpointAndToken(
    params.defaults,
    params.defaultTimeoutMs,
    params.auth
  )
  if (
    !params.auth &&
    !params.botKey &&
    endpoint === params.defaultClient.endpoint &&
    adminToken === params.defaults.adminToken &&
    timeoutMs === params.defaultTimeoutMs
  ) {
    return params.defaultClient
  }
  return new HindsightHttpClient({
    endpoint,
    token: adminToken,
    defaultTimeoutMs: timeoutMs,
    fetchImpl: params.fetchImpl,
    beforeBankRequest: params.botKey
      ? (bankId, action) => params.relayGuard.authorizeBankRequest(params.botKey!, bankId, action)
      : undefined
  })
}
