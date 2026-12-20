import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { botMemoryBankId } from './bank-scope.js'
import {
  buildExperienceTags,
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  experienceDocumentId,
  type ExperienceOwnershipContext,
  type HindsightExperienceAcceptance
} from './experience-acceptance.js'
import {
  buildReadFilter,
  isolationContextFromRawScope,
  isTagGroupsUnsupportedError,
  isVisibleToIsolation,
  isolationObservationScopes,
  readFilterFallbackPayload,
  readFilterPayload,
  resolveChatIsolation,
  type ChatIsolationDecision,
  type MemoryIsolationContext,
  type MemoryReadFilter
} from './memory-isolation.js'
import type { MemorySessionMcpToolOperation } from './contracts/memory-providers/memory-provider-schemas.js'
import {
  createHostV1ContextAdapter,
  HostTrustedContextError,
  type HostTrustedContext,
  type HostTrustedContextAdapter
} from './host-trusted-context.js'

export const EXPERIENCE_MCP_TOOL_NAMES = [
  'experience.list',
  'experience.decide',
  'experience.promote',
  'experience.discard',
  'experience.getMode',
  'experience.setMode'
] as const

export type ExperienceMcpToolName = (typeof EXPERIENCE_MCP_TOOL_NAMES)[number]

export const DEFAULT_RELAY_AUTH_HEADER = 'authorization'
export const DEFAULT_RELAY_AUTH_SCHEME = 'bearer'
export const DEFAULT_SCOPE_HEADER = 'x-orca-memory-scope'
export const DEFAULT_MIRROR_SCOPE_HEADERS = {
  worktreeId: 'x-orca-memory-worktree-id',
  runId: 'x-orca-memory-run-id',
  dispatchId: 'x-orca-memory-dispatch-id',
  callerKind: 'x-orca-memory-caller-kind',
  callerId: 'x-orca-memory-caller-id',
  isMainWorktree: 'x-orca-memory-is-main-worktree',
  branch: 'x-orca-memory-branch',
  chatVisibility: 'x-orca-memory-chat-visibility',
  isSharedChannel: 'x-orca-memory-is-shared-channel',
  externalWorkspaceId: 'x-orca-memory-external-workspace-id',
  externalChannelId: 'x-orca-memory-external-channel-id',
  requesterId: 'x-orca-memory-requester-id',
  isOwnerRequester: 'x-orca-memory-is-owner-requester'
} as const
export type MirrorScopeHeaderName = keyof typeof DEFAULT_MIRROR_SCOPE_HEADERS
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-06-18'
export const DEFAULT_RELAY_MCP_PATH = '/mcp/experience'
export const DEFAULT_RELAY_MCP_HOST = '127.0.0.1'

const OWNERSHIP_TAG_PREFIXES = [
  'scope:',
  'provider:',
  'bot:',
  'bank:',
  'project:',
  'worktree:',
  'run:',
  'dispatch:'
] as const

const OWNERSHIP_METADATA_KEYS = [
  'source',
  'botId',
  'providerId',
  'bankId',
  'scope',
  'projectKey',
  'worktreeId',
  'runId',
  'dispatchId'
] as const

const CHAT_IDENTITY_METADATA_KEYS = [
  'chatVisibility',
  'isSharedChannel',
  'externalWorkspaceId',
  'externalChannelId',
  'requesterId',
  'isOwnerRequester'
] as const

const FORBIDDEN_CHAT_IDENTITY_ARG_KEYS = new Set([
  'chatvisibility',
  'issharedchannel',
  'externalworkspaceid',
  'externalchannelid',
  'requesterid',
  'isownerrequester',
  'chatcontext',
  'sharedchannel'
])

const RESTRICTED_CHAT_ALLOWED_TOOLS = new Set(['recall', 'reflect', 'retain'])

function isOwnershipNamespaceTag(tag: string): boolean {
  return (
    tag === 'wip' ||
    OWNERSHIP_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix))
  )
}

export const EXPERIENCE_MCP_TOOL_OPERATIONS: readonly MemorySessionMcpToolOperation[] = [
  { name: 'experience.list', access: 'read', scope: 'botPrivate' },
  { name: 'experience.getMode', access: 'read', scope: 'botPrivate' },
  { name: 'experience.decide', access: 'write', scope: 'botPrivate' },
  { name: 'experience.promote', access: 'write', scope: 'botPrivate' },
  { name: 'experience.discard', access: 'write', scope: 'botPrivate' },
  { name: 'experience.setMode', access: 'write', scope: 'botPrivate' }
]

/**
 * Real Hindsight MCP tool names (unprefixed) confirmed from the official
 * Hindsight v1.3.2 documentation and `hindsight_api/api/mcp.py`
 * (`_SINGLE_BANK_TOOLS` for a `/mcp/{bank_id}/` memory-bank endpoint).
 *
 * `update_memory` and `invalidate_memory` are present in Hindsight v1.3.2's
 * single-bank tool set even though the generated documentation page does not
 * list them. Knowledge-bank tools and multi-bank-only bank-management tools
 * are not listed by a `/mcp/{bank_id}/` memory-bank endpoint.
 */
export const HINDSIGHT_SINGLE_BANK_TOOL_NAMES = [
  'retain',
  'sync_retain',
  'recall',
  'reflect',
  'list_mental_models',
  'search_mental_models',
  'get_mental_model',
  'create_mental_model',
  'update_mental_model',
  'delete_mental_model',
  'refresh_mental_model',
  'clear_mental_model',
  'list_directives',
  'create_directive',
  'delete_directive',
  'list_memories',
  'get_memory',
  'update_memory',
  'invalidate_memory',
  'list_documents',
  'get_document',
  'delete_document',
  'list_operations',
  'get_operation',
  'cancel_operation',
  'list_tags',
  'get_bank',
  'update_bank',
  'delete_bank',
  'clear_memories',
  'get_page_tree',
  'search_pages',
  'get_page',
  'create_page_folder',
  'create_page',
  'update_page_node',
  'delete_page_node'
] as const

const HINDSIGHT_SINGLE_BANK_READ_TOOLS = new Set<string>([
  'recall',
  'reflect',
  'list_mental_models',
  'search_mental_models',
  'get_mental_model',
  'list_directives',
  'list_memories',
  'get_memory',
  'list_documents',
  'get_document',
  'list_operations',
  'get_operation',
  'list_tags',
  'get_bank',
  'get_page_tree',
  'search_pages',
  'get_page'
])

export const HINDSIGHT_MANAGEMENT_TOOL_NAMES = [
  'update_bank',
  'delete_bank',
  'clear_memories',
  'clear_mental_model',
  'delete_mental_model',
  'delete_directive',
  'delete_document',
  'invalidate_memory',
  'delete_page_node',
  'cancel_operation'
] as const

const HINDSIGHT_MANAGEMENT_TOOL_SET = new Set<string>(HINDSIGHT_MANAGEMENT_TOOL_NAMES)

export function isHindsightManagementTool(name: string): boolean {
  return HINDSIGHT_MANAGEMENT_TOOL_SET.has(name)
}

/**
 * The upstream Hindsight server discovers a catalog of single-bank tools, but
 * discovery is not authorization. The default callable table only opens
 * `recall` (read) and `retain` (write); other catalog tools require explicit
 * trusted configuration and category gates.
 */
export const DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS: readonly MemorySessionMcpToolOperation[] = [
  { name: 'recall', access: 'read', scope: 'botPrivate' },
  { name: 'retain', access: 'write', scope: 'botPrivate' }
]

export const DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS: readonly MemorySessionMcpToolOperation[] = [
  ...EXPERIENCE_MCP_TOOL_OPERATIONS,
  ...DEFAULT_HINDSIGHT_MCP_TOOL_OPERATIONS
]

export type MCP_PROTOCOL_VERSIONS_INTERNAL = readonly [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18'
]
export const SUPPORTED_MCP_PROTOCOL_VERSIONS: MCP_PROTOCOL_VERSIONS_INTERNAL = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18'
]

export type RelayAuthScheme = 'raw' | 'bearer'
export type MirrorScopePolicy = 'if-present' | 'require' | 'ignore'

export type UpstreamMcpTarget = {
  url: string
  headers?: Record<string, string>
}

export type UpstreamMcpResolveInput = {
  botId: string
  rawScope: Record<string, unknown>
}

export type UpstreamMcpResolver = (
  input: UpstreamMcpResolveInput
) => UpstreamMcpTarget | undefined | Promise<UpstreamMcpTarget | undefined>

export type UpstreamMcpOptions = {
  resolve: UpstreamMcpResolver
  fetchImpl?: typeof fetch
}

export type RelayAuthOptions = {
  headerName?: string
  scheme?: RelayAuthScheme
  staticToken?: string
  bindSessionId?: boolean
  bindDispatchId?: boolean
}

export type ScopeHeaderOptions = {
  headerName?: string
  mirrorHeaderNames?: Partial<Record<MirrorScopeHeaderName, string>>
  mirrorPolicy?: MirrorScopePolicy
  decodeMainHeader?: boolean
}

export type ExperienceMcpRelayOptions = {
  host?: string
  port?: number
  path?: string
  protocolVersion?: string
  allowNonLoopback?: boolean
  relayAuth?: RelayAuthOptions
  scopeHeaders?: ScopeHeaderOptions
  scopeAdapter?: HostTrustedContextAdapter
  upstreamMcp?: UpstreamMcpOptions | false
  fetchImpl?: typeof fetch
  toolOperations?: MemorySessionMcpToolOperation[]
  allowUserUpstreamProxyTools?: boolean
  allowSyncRetain?: boolean
  allowManagementTools?: boolean
  providerId?: string
  resolveBankId?: (botId: string) => string
}

export type ExperienceMcpHttpServerOptions = ExperienceMcpRelayOptions & {
  acceptance: HindsightExperienceAcceptance
}

export type RelayCredential = {
  token: string
  headerName: string
  headerValue: string
  sessionId: string
  issuedAt: string
  boundBotId?: string
  boundRunId?: string
  boundDispatchId?: string
}

export type RelayCredentialBinding = {
  botId?: string
  runId?: string
  dispatchId?: string
}

type StoredCredential = {
  token: string
  sessionId: string
  issuedAt: string
  boundBotId?: string
  boundRunId?: string
  boundDispatchId?: string
  bindingKey: string
}

type RpcId = string | number | null

type JsonRecord = Record<string, unknown>

type McpToolDefinition = {
  name: string
  description?: string
  inputSchema: JsonRecord
}

type AuthenticatedRelay =
  | { ok: true; credential?: StoredCredential; static: boolean }
  | { ok: false; status: number; code: string; message: string }

type ScopeParseResult =
  | { ok: true; raw: JsonRecord | null }
  | { ok: false; code: 'INVALID_HOST_CONTEXT'; message: string }

type PluginFailure = {
  code: string
  message: string
  documentId?: string
}

const MAX_REQUEST_BYTES = 1024 * 1024
const ACCEPTANCE_TOOL_SET = new Set<string>(EXPERIENCE_MCP_TOOL_NAMES)

function filterMemoryArrays(value: unknown, filter: MemoryReadFilter): unknown {
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => {
      const out = filterMemoryArrays(item, filter)
      if (out !== item) {
        changed = true
      }
      return out
    })
    return changed ? next : value
  }
  if (!isRecord(value)) {
    return value
  }
  let changed = false
  const out: JsonRecord = {}
  for (const [key, entry] of Object.entries(value)) {
    if ((key === 'memories' || key === 'results') && Array.isArray(entry)) {
      const kept = entry.filter((item) => {
        if (!isRecord(item)) {
          return true
        }
        const tags = Array.isArray(item.tags)
          ? item.tags.filter((tag): tag is string => typeof tag === 'string')
          : undefined
        return isVisibleToIsolation(tags, filter)
      })
      if (kept.length !== entry.length) {
        changed = true
      }
      out[key] = kept
      continue
    }
    const next = filterMemoryArrays(entry, filter)
    if (next !== entry) {
      changed = true
    }
    out[key] = next
  }
  return changed ? out : value
}

/**
 * Defensive post-filter for proxied upstream recall/reflect results: drop
 * `wip` memories that do not belong to the caller's current development batch
 * (or drop all `wip` for baseline scopes). Other payload keys pass through.
 */
function filterUpstreamReadResult(result: JsonRecord, filter: MemoryReadFilter): JsonRecord {
  const content = result.content
  if (!Array.isArray(content)) {
    return result
  }
  let changed = false
  const nextContent = content.map((entry) => {
    if (!isRecord(entry) || entry.type !== 'text' || typeof entry.text !== 'string') {
      return entry
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(entry.text)
    } catch {
      return entry
    }
    const filtered = filterMemoryArrays(parsed, filter)
    if (filtered === parsed) {
      return entry
    }
    changed = true
    return { ...entry, text: JSON.stringify(filtered) }
  })
  return changed ? { ...result, content: nextContent } : result
}

const ACCEPTANCE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'experience.list',
    description:
      'List pending experiences owned by the original dispatch for acceptance review.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'experience.decide',
    description: 'Accept or reject one pending experience of the original dispatch.',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', minLength: 1 },
        decision: { type: 'string', enum: ['accept', 'reject'] }
      },
      required: ['documentId', 'decision'],
      additionalProperties: false
    }
  },
  {
    name: 'experience.promote',
    description:
      'Promote explicitly accepted experiences of the original dispatch; safe to retry.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'experience.discard',
    description:
      'Delete rejected experiences (wip documents) of this namespace that were never promoted; safe to retry.',
    inputSchema: {
      type: 'object',
      properties: {
        documentId: { type: 'string', minLength: 1 }
      },
      additionalProperties: false
    }
  },
  {
    name: 'experience.getMode',
    description: 'Read the plugin-maintained review mode (bot or human).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: 'experience.setMode',
    description:
      'Switch the plugin-maintained review mode; only an authenticated user with write and independent configuration permission may switch it.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['bot', 'human'] }
      },
      required: ['mode'],
      additionalProperties: false
    }
  }
]

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }
  if (isRecord(value)) {
    const out: JsonRecord = {}
    for (const key of Object.keys(value).sort()) {
      const entry = value[key]
      if (entry !== undefined) {
        out[key] = canonicalize(entry)
      }
    }
    return out
  }
  return value
}

function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function parseJsonRecord(value: string, decodeFallback: boolean): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    // Try percent-decoded header below.
  }
  if (decodeFallback) {
    try {
      const decoded = decodeURIComponent(value)
      const parsed: unknown = JSON.parse(decoded)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  return null
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) {
    return false
  }
  return timingSafeEqual(left, right)
}

function firstHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  if (Array.isArray(value)) {
    return value[0]
  }
  return typeof value === 'string' ? value : undefined
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase()
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  )
}

function normalizePath(rawPath: string | undefined): string {
  const candidate = (rawPath ?? DEFAULT_RELAY_MCP_PATH).trim()
  const withLeading = candidate.startsWith('/') ? candidate : `/${candidate}`
  return withLeading.length > 1 ? withLeading.replace(/\/+$/, '') : withLeading
}

function rpcErrorBody(
  id: RpcId,
  code: number,
  message: string,
  data?: unknown
): JsonRecord {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {})
    }
  }
}

function rpcResultBody(id: RpcId, result: unknown): JsonRecord {
  return { jsonrpc: '2.0', id, result }
}

function bindingKeyOf(binding: {
  botId?: string
  runId?: string
  dispatchId?: string
}): string {
  return JSON.stringify([binding.botId ?? '', binding.runId ?? '', binding.dispatchId ?? ''])
}

function hasBankReadPermission(ctx: HostTrustedContext): boolean {
  return ctx.permissions.botPrivate !== 'none' || ctx.permissions.botProject !== 'none'
}

function hasBankWritePermission(ctx: HostTrustedContext): boolean {
  return ctx.permissions.botPrivate === 'rw' || ctx.permissions.botProject === 'rw'
}

function isPermissionValue(value: unknown): value is 'rw' | 'ro' | 'none' {
  return value === 'rw' || value === 'ro' || value === 'none'
}

/**
 * Upstream Hindsight tool names are host-defined and still pending final
 * alignment; treat well-known read-style verbs as read-only calls and require
 * write permission for everything else (conservative default).
 */
function isLikelyReadToolName(name: string): boolean {
  const normalized = name.toLowerCase()
  return /(^|[._-])(recall|reflect|list|search|query|get|read|browse|pages)([._-]|$)/.test(
    normalized
  ) || normalized.endsWith('.recall') || normalized.endsWith('.reflect')
}

type BuiltRequest = {
  op: 'list' | 'decide' | 'promote' | 'discard' | 'getMode' | 'setMode'
  documentId?: string
  decision?: 'accept' | 'reject'
  mode?: 'bot' | 'human'
}

function buildAcceptanceRequest(
  toolName: ExperienceMcpToolName,
  args: JsonRecord
): { ok: true; request: BuiltRequest } | { ok: false; message: string } {
  const keys = Object.keys(args)
  const exactlyKeys = (allowed: readonly string[]): string | undefined => {
    const extra = keys.filter((key) => !allowed.includes(key))
    if (extra.length > 0) {
      return `Unexpected tool arguments: ${extra.sort().join(', ')}`
    }
    return undefined
  }

  switch (toolName) {
    case 'experience.list': {
      const extra = exactlyKeys([])
      return extra ? { ok: false, message: extra } : { ok: true, request: { op: 'list' } }
    }
    case 'experience.promote': {
      const extra = exactlyKeys([])
      return extra ? { ok: false, message: extra } : { ok: true, request: { op: 'promote' } }
    }
    case 'experience.discard': {
      const extra = exactlyKeys(['documentId'])
      if (extra) {
        return { ok: false, message: extra }
      }
      if (args.documentId !== undefined) {
        if (typeof args.documentId !== 'string' || args.documentId.trim() === '') {
          return {
            ok: false,
            message: "tool 'experience.discard' documentId must be a non-empty string"
          }
        }
        return { ok: true, request: { op: 'discard', documentId: args.documentId.trim() } }
      }
      return { ok: true, request: { op: 'discard' } }
    }
    case 'experience.getMode': {
      const extra = exactlyKeys([])
      return extra ? { ok: false, message: extra } : { ok: true, request: { op: 'getMode' } }
    }
    case 'experience.setMode': {
      const extra = exactlyKeys(['mode'])
      if (extra) {
        return { ok: false, message: extra }
      }
      if (args.mode !== 'bot' && args.mode !== 'human') {
        return { ok: false, message: "tool 'experience.setMode' requires mode 'bot' or 'human'" }
      }
      return { ok: true, request: { op: 'setMode', mode: args.mode } }
    }
    case 'experience.decide': {
      const extra = exactlyKeys(['documentId', 'decision'])
      if (extra) {
        return { ok: false, message: extra }
      }
      if (typeof args.documentId !== 'string' || args.documentId.trim() === '') {
        return { ok: false, message: "tool 'experience.decide' requires a non-empty documentId" }
      }
      if (args.decision !== 'accept' && args.decision !== 'reject') {
        return {
          ok: false,
          message: "tool 'experience.decide' requires decision 'accept' or 'reject'"
        }
      }
      return {
        ok: true,
        request: {
          op: 'decide',
          documentId: args.documentId,
          decision: args.decision
        }
      }
    }
  }
}

export class ExperienceMcpHttpServer {
  readonly options: ExperienceMcpHttpServerOptions
  private readonly toolOperations: MemorySessionMcpToolOperation[]
  private readonly providerId: string
  private readonly resolveBankId: (botId: string) => string

  private server: Server | null = null
  private baseUrl = ''
  private startPromise: Promise<string> | null = null
  private readonly sessionCredentials = new Map<string, StoredCredential>()
  private readonly revokedTokens = new Set<string>()
  private readonly redactionSecrets = new Set<string>()
  private readonly usedRetainDocumentIds = new Map<string, Set<string>>()
  private readonly scopeAdapter: HostTrustedContextAdapter
  private readonly mcpPath: string

  constructor(options: ExperienceMcpHttpServerOptions) {
    this.options = options
    this.scopeAdapter = options.scopeAdapter ?? createHostV1ContextAdapter()
    this.mcpPath = normalizePath(options.path)
    this.toolOperations = this.resolveToolOperations(options)
    this.providerId = (options.providerId ?? DEFAULT_EXPERIENCE_PROVIDER_ID).trim()
    if (this.providerId === '') {
      throw new Error('Experience MCP relay providerId must be non-empty')
    }
    this.resolveBankId = options.resolveBankId ?? ((botId) => botMemoryBankId(botId))
    const staticToken = options.relayAuth?.staticToken
    if (staticToken) {
      this.rememberSecret(staticToken)
      this.rememberSecret(`Bearer ${staticToken}`)
    }
  }

  get url(): string {
    return this.baseUrl
  }

  getToolOperations(ctx?: MemoryIsolationContext): MemorySessionMcpToolOperation[] {
    if (ctx === undefined) {
      return this.toolOperations.map((operation) => ({ ...operation }))
    }
    const chat = resolveChatIsolation(ctx)
    if (chat.kind === 'baseline') {
      return this.toolOperations.map((operation) => ({ ...operation }))
    }
    if (chat.kind === 'fail-closed') {
      return []
    }
    return this.toolOperations
      .filter((operation) => RESTRICTED_CHAT_ALLOWED_TOOLS.has(operation.name))
      .filter((operation) =>
        operation.access === 'read' ? chat.canRead : chat.canWrite
      )
      .map((operation) => ({
        name: operation.name,
        access: operation.access,
        scope: 'sessionScratch' as const
      }))
  }

  private resolveToolOperations(
    options: ExperienceMcpHttpServerOptions
  ): MemorySessionMcpToolOperation[] {
    const knownCatalog = new Set<string>(HINDSIGHT_SINGLE_BANK_TOOL_NAMES)
    const resolved: MemorySessionMcpToolOperation[] = []
    const seen = new Set<string>()
    const add = (operation: MemorySessionMcpToolOperation): void => {
      if (seen.has(operation.name)) {
        return
      }
      if (ACCEPTANCE_TOOL_SET.has(operation.name)) {
        const acceptance = EXPERIENCE_MCP_TOOL_OPERATIONS.find(
          (entry) => entry.name === operation.name
        )
        if (!acceptance) {
          return
        }
        seen.add(operation.name)
        resolved.push({ ...acceptance })
        return
      }
      if (!knownCatalog.has(operation.name)) {
        return
      }
      if (operation.scope !== undefined && operation.scope !== 'botPrivate') {
        return
      }
      if (operation.name === 'sync_retain' && options.allowSyncRetain !== true) {
        return
      }
      if (isHindsightManagementTool(operation.name) && options.allowManagementTools !== true) {
        return
      }
      seen.add(operation.name)
      resolved.push({
        name: operation.name,
        access: operation.access === 'read' ? 'read' : 'write',
        scope: 'botPrivate'
      })
    }

    const configured =
      options.toolOperations === undefined
        ? [
            ...DEFAULT_EXPERIENCE_RELAY_TOOL_OPERATIONS,
            ...(options.allowSyncRetain === true
              ? [{ name: 'sync_retain', access: 'write' as const, scope: 'botPrivate' as const }]
              : [])
          ]
        : options.toolOperations
    for (const operation of configured) {
      add(operation)
    }
    return resolved
  }

  get relayHeaderName(): string {
    return this.options.relayAuth?.headerName ?? DEFAULT_RELAY_AUTH_HEADER
  }

  async start(): Promise<string> {
    if (this.server) {
      return this.baseUrl
    }
    if (this.startPromise) {
      return this.startPromise
    }

    const host = this.options.host ?? DEFAULT_RELAY_MCP_HOST
    if (!isLoopbackHost(host) && this.options.allowNonLoopback !== true) {
      throw new Error(
        `Refusing to bind the experience MCP relay entry to non-loopback host '${host}' without allowNonLoopback`
      )
    }
    const port =
      typeof this.options.port === 'number' &&
      Number.isInteger(this.options.port) &&
      this.options.port >= 0
        ? this.options.port
        : 0

    this.startPromise = new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.dispatch(req, res).catch(() => {
          if (!res.headersSent) {
            this.sendJson(res, 500, rpcErrorBody(null, -32603, 'Internal error'))
          } else if (!res.writableEnded) {
            res.end()
          }
        })
      })
      const onError = (error: Error): void => {
        this.startPromise = null
        this.server = null
        reject(error)
      }
      server.once('error', onError)
      server.listen(port, host, () => {
        server.off('error', onError)
        const address = server.address()
        if (!address || typeof address === 'string') {
          server.close()
          this.startPromise = null
          this.server = null
          reject(new Error('Failed to resolve experience MCP relay entry address'))
          return
        }
        this.server = server
        const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
        this.baseUrl = `http://${urlHost}:${address.port}${this.mcpPath}`
        server.unref()
        resolve(this.baseUrl)
      })
    })
    return this.startPromise
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.baseUrl = ''
    this.startPromise = null
    this.revokeAllCredentials()
    if (!server) {
      return
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  issueSessionCredential(
    sessionId: string,
    binding: RelayCredentialBinding = {}
  ): RelayCredential {
    const normalizedSession = sessionId.trim()
    if (normalizedSession === '') {
      throw new Error('Cannot issue a relay credential without a sessionId')
    }
    const existing = this.sessionCredentials.get(normalizedSession)
    const nextBindingKey = bindingKeyOf(binding)
    if (existing && existing.bindingKey === nextBindingKey) {
      return this.toPublicCredential(existing)
    }
    if (existing) {
      this.removeCredential(existing)
    }
    const token = randomBytes(32).toString('base64url')
    const credential: StoredCredential = {
      token,
      sessionId: normalizedSession,
      issuedAt: new Date().toISOString(),
      ...(binding.botId !== undefined ? { boundBotId: binding.botId } : {}),
      ...(binding.runId !== undefined ? { boundRunId: binding.runId } : {}),
      ...(binding.dispatchId !== undefined ? { boundDispatchId: binding.dispatchId } : {}),
      bindingKey: nextBindingKey
    }
    this.sessionCredentials.set(normalizedSession, credential)
    return this.toPublicCredential(credential)
  }

  rotateSessionCredential(
    sessionId: string,
    binding?: RelayCredentialBinding
  ): RelayCredential {
    const existing = this.sessionCredentials.get(sessionId.trim())
    const nextBinding: RelayCredentialBinding =
      binding ??
      (existing
        ? {
            ...(existing.boundBotId !== undefined ? { botId: existing.boundBotId } : {}),
            ...(existing.boundRunId !== undefined ? { runId: existing.boundRunId } : {}),
            ...(existing.boundDispatchId !== undefined
              ? { dispatchId: existing.boundDispatchId }
              : {})
          }
        : {})
    if (existing) {
      this.removeCredential(existing)
    }
    return this.issueSessionCredential(sessionId, nextBinding)
  }

  revokeSessionCredential(sessionId: string): boolean {
    const existing = this.sessionCredentials.get(sessionId.trim())
    if (!existing) {
      return false
    }
    this.removeCredential(existing)
    return true
  }

  revokeAllCredentials(): void {
    for (const credential of this.sessionCredentials.values()) {
      this.revokedTokens.add(credential.token)
    }
    this.sessionCredentials.clear()
  }

  private removeCredential(credential: StoredCredential): void {
    this.sessionCredentials.delete(credential.sessionId)
    this.revokedTokens.add(credential.token)
  }

  private toPublicCredential(credential: StoredCredential): RelayCredential {
    const scheme = this.options.relayAuth?.scheme ?? DEFAULT_RELAY_AUTH_SCHEME
    const headerValue = scheme === 'bearer' ? `Bearer ${credential.token}` : credential.token
    this.rememberSecret(credential.token)
    this.rememberSecret(headerValue)
    return {
      token: credential.token,
      headerName: this.relayHeaderName,
      headerValue,
      sessionId: credential.sessionId,
      issuedAt: credential.issuedAt,
      ...(credential.boundBotId !== undefined ? { boundBotId: credential.boundBotId } : {}),
      ...(credential.boundRunId !== undefined ? { boundRunId: credential.boundRunId } : {}),
      ...(credential.boundDispatchId !== undefined
        ? { boundDispatchId: credential.boundDispatchId }
        : {})
    }
  }

  private authenticateRelay(req: IncomingMessage): AuthenticatedRelay {
    const headerName = this.relayHeaderName
    const rawValue = firstHeader(req, headerName)
    if (rawValue === undefined || rawValue.trim() === '') {
      return {
        ok: false,
        status: 401,
        code: 'RELAY_CREDENTIAL_MISSING',
        message: 'Missing host relay credential'
      }
    }
    const scheme = this.options.relayAuth?.scheme ?? DEFAULT_RELAY_AUTH_SCHEME
    let token = rawValue.trim()
    if (scheme === 'bearer') {
      const match = /^Bearer\s+(.+)$/i.exec(token)
      if (!match?.[1]) {
        return {
          ok: false,
          status: 401,
          code: 'RELAY_CREDENTIAL_INVALID',
          message: 'Invalid host relay credential format'
        }
      }
      token = match[1].trim()
    }
    if (token === '') {
      return {
        ok: false,
        status: 401,
        code: 'RELAY_CREDENTIAL_INVALID',
        message: 'Invalid host relay credential'
      }
    }
    const staticToken = this.options.relayAuth?.staticToken
    if (staticToken && constantTimeEqual(token, staticToken)) {
      return { ok: true, static: true }
    }
    if (this.revokedTokens.has(token)) {
      return {
        ok: false,
        status: 403,
        code: 'RELAY_CREDENTIAL_REVOKED',
        message: 'Host relay credential has been revoked'
      }
    }
    for (const credential of this.sessionCredentials.values()) {
      if (constantTimeEqual(token, credential.token)) {
        return { ok: true, credential, static: false }
      }
    }
    return {
      ok: false,
      status: 401,
      code: 'RELAY_CREDENTIAL_INVALID',
      message: 'Invalid host relay credential'
    }
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    const requestUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    if (method !== 'POST') {
      this.sendJson(
        res,
        405,
        rpcErrorBody(null, -32600, 'Only POST is supported by this MCP Streamable HTTP entry'),
        { Allow: 'POST' }
      )
      return
    }
    if (requestUrl.pathname !== this.mcpPath) {
      this.sendJson(res, 404, rpcErrorBody(null, -32601, 'Not found'))
      return
    }

    // Relay authentication happens before reading the request body or any
    // trusted scope header, so direct/forged requests never reach the plugin.
    const auth = this.authenticateRelay(req)
    if (!auth.ok) {
      this.sendJson(
        res,
        auth.status,
        rpcErrorBody(null, -32001, auth.message, { code: auth.code })
      )
      return
    }

    const body = await this.readJsonBody(req)
    if (!body.ok) {
      this.sendJson(
        res,
        body.status,
        rpcErrorBody(null, body.code, body.message)
      )
      return
    }
    const message = body.value
    if (
      !isRecord(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string'
    ) {
      this.sendJson(
        res,
        400,
        rpcErrorBody(isRecord(message) ? this.toRpcId(message.id) : null, -32600, 'Invalid Request')
      )
      return
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
    const id = this.toRpcId(message.id)
    if (!hasId || message.method.startsWith('notifications/')) {
      res.statusCode = 202
      res.end()
      return
    }

    switch (message.method) {
      case 'initialize': {
        this.sendJson(res, 200, rpcResultBody(id, this.initializeResult(message.params)))
        return
      }
      case 'ping': {
        this.sendJson(res, 200, rpcResultBody(id, {}))
        return
      }
      case 'tools/list': {
        await this.handleToolsList(req, id, res)
        return
      }
      case 'tools/call': {
        await this.handleToolsCall(req, auth, message.params, id, res)
        return
      }
      default: {
        this.sendJson(
          res,
          200,
          rpcErrorBody(id, -32601, `Method not found: ${message.method}`)
        )
      }
    }
  }

  private toRpcId(value: unknown): RpcId {
    if (typeof value === 'string' || typeof value === 'number') {
      return value
    }
    return null
  }

  private initializeResult(params: unknown): JsonRecord {
    const requested =
      isRecord(params) && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : undefined
    const configured = this.options.protocolVersion
    const version =
      requested && SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested as never)
        ? requested
        : configured && SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(configured as never)
          ? configured
          : DEFAULT_MCP_PROTOCOL_VERSION
    return {
      protocolVersion: version,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'orca-memory-hindsight', version: '0.1.0' }
    }
  }

  private async handleToolsList(
    req: IncomingMessage,
    id: RpcId,
    res: ServerResponse
  ): Promise<void> {
    const scopeResult = this.parseScopeHeaders(req)
    if (!scopeResult.ok) {
      this.sendJson(
        res,
        200,
        rpcErrorBody(id, -32602, scopeResult.message, {
          code: scopeResult.code
        })
      )
      return
    }

    const rawScope = scopeResult.raw
    const tools: McpToolDefinition[] = []

    if (rawScope) {
      const chat = this.chatIsolation(rawScope)
      if (chat.kind === 'baseline') {
        for (const definition of ACCEPTANCE_TOOLS) {
          if (!this.toolOperations.some((operation) => operation.name === definition.name)) {
            continue
          }
          const access = await this.options.acceptance.checkToolAccess(rawScope, definition.name)
          if (access.ok) {
            tools.push(definition)
          }
        }
      }
      if (this.toolOperations.some((operation) => !ACCEPTANCE_TOOL_SET.has(operation.name))) {
        const upstreamTools = await this.fetchUpstreamTools(rawScope)
        for (const tool of upstreamTools) {
          if (typeof tool.name !== 'string' || ACCEPTANCE_TOOL_SET.has(tool.name)) {
            continue
          }
          if (!this.toolOperations.some((operation) => operation.name === tool.name)) {
            continue
          }
          if (this.upstreamToolAccessError(rawScope, tool.name)) {
            continue
          }
          if (!tools.some((existing) => existing.name === tool.name)) {
            tools.push(tool)
          }
        }
      }
    }

    this.sendJson(res, 200, rpcResultBody(id, { tools }))
  }

  private async fetchUpstreamTools(rawScope: JsonRecord): Promise<McpToolDefinition[]> {
    const upstream = this.options.upstreamMcp
    if (!upstream) {
      return []
    }
    const botId = this.extractBotId(rawScope)
    if (!botId) {
      return []
    }
    try {
      const target = await upstream.resolve({ botId, rawScope })
      if (!target) {
        return []
      }
      const fetchImpl = upstream.fetchImpl ?? this.options.fetchImpl ?? fetch
      const response = await fetchImpl(target.url, {
        method: 'POST',
        headers: this.upstreamHeaders(target),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        signal: AbortSignal.timeout(15_000)
      })
      if (!response.ok) {
        return []
      }
      const text = await response.text()
      const json: unknown = JSON.parse(text)
      if (!isRecord(json) || !isRecord(json.result) || !Array.isArray(json.result.tools)) {
        return []
      }
      return json.result.tools.filter(
        (tool): tool is McpToolDefinition =>
          isRecord(tool) && typeof tool.name === 'string'
      )
    } catch {
      // Upstream discovery is best-effort; acceptance tools stay available.
      return []
    }
  }

  private upstreamHeaders(target: UpstreamMcpTarget): Record<string, string> {
    this.rememberUpstreamHeaders(target.headers)
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(target.headers ?? {})
    }
  }

  private rememberSecret(value: string | undefined): void {
    if (typeof value !== 'string') {
      return
    }
    const trimmed = value.trim()
    if (trimmed.length >= 4) {
      this.redactionSecrets.add(trimmed)
    }
    const bearer = /^Bearer\s+(.+)$/i.exec(trimmed)
    if (bearer?.[1] && bearer[1].trim().length >= 4) {
      this.redactionSecrets.add(bearer[1].trim())
    }
  }

  private rememberUpstreamHeaders(headers: Record<string, string> | undefined): void {
    if (!headers) {
      return
    }
    for (const [name, value] of Object.entries(headers)) {
      const normalized = name.toLowerCase()
      if (normalized === 'content-type' || normalized === 'accept') {
        continue
      }
      this.rememberSecret(value)
    }
  }

  private async handleToolsCall(
    req: IncomingMessage,
    auth: Extract<AuthenticatedRelay, { ok: true }>,
    params: unknown,
    id: RpcId,
    res: ServerResponse
  ): Promise<void> {
    if (!isRecord(params) || typeof params.name !== 'string' || params.name.trim() === '') {
      this.sendJson(res, 200, rpcErrorBody(id, -32602, 'tools/call requires a tool name'))
      return
    }
    const name = params.name
    const args = params.arguments === undefined ? {} : params.arguments
    if (!isRecord(args)) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_REQUEST',
        message: 'Tool arguments must be an object'
      })
      return
    }
    const forgedKey = Object.keys(args).find((key) =>
      FORBIDDEN_CHAT_IDENTITY_ARG_KEYS.has(key.toLowerCase())
    )
    if (forgedKey !== undefined) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_REQUEST',
        message: `Tool arguments must not override trusted chat identity fields: ${forgedKey}`
      })
      return
    }

    if (ACCEPTANCE_TOOL_SET.has(name)) {
      if (!this.toolOperations.some((operation) => operation.name === name)) {
        this.sendToolFailure(res, id, {
          code: 'UNSUPPORTED_OPERATION',
          message: `Tool is not in the relay toolOperations whitelist: ${name}`
        })
        return
      }
      await this.handleAcceptanceToolCall(req, auth, name as ExperienceMcpToolName, args, id, res)
      return
    }
    if (name.startsWith('experience.')) {
      this.sendToolFailure(res, id, {
        code: 'UNSUPPORTED_OPERATION',
        message: `Unknown experience acceptance tool: ${name}`
      })
      return
    }
    await this.handleUpstreamToolCall(req, auth, name, params, id, res)
  }

  private async handleAcceptanceToolCall(
    req: IncomingMessage,
    auth: Extract<AuthenticatedRelay, { ok: true }>,
    name: ExperienceMcpToolName,
    args: JsonRecord,
    id: RpcId,
    res: ServerResponse
  ): Promise<void> {
    const scopeResult = this.parseScopeHeaders(req)
    if (!scopeResult.ok) {
      this.sendToolFailure(res, id, {
        code: scopeResult.code,
        message: scopeResult.message
      })
      return
    }
    const rawScope = scopeResult.raw
    if (!rawScope) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Missing trusted host scope header for an acceptance tool'
      })
      return
    }
    const chat = this.chatIsolation(rawScope)
    if (chat.kind !== 'baseline') {
      this.sendToolFailure(res, id, {
        code: 'PERMISSION_DENIED',
        message: 'Experience acceptance tools are not available in restricted chat contexts'
      })
      return
    }
    if (!auth.static && auth.credential && !this.rawBindingMatches(auth.credential, rawScope)) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Host relay credential is not bound to this trusted scope session/bot/dispatch/run'
      })
      return
    }
    const adapted = this.tryAdaptScope(rawScope)
    if (!adapted) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message:
          'Trusted host scope is missing required caller, dispatch, run, bot or permission fields'
      })
      return
    }
    const built = buildAcceptanceRequest(name, args)
    if (!built.ok) {
      this.sendToolFailure(res, id, { code: 'INVALID_REQUEST', message: built.message })
      return
    }
    const access = await this.options.acceptance.checkToolAccess(rawScope, name)
    if (!access.ok) {
      this.sendToolFailure(res, id, access.error)
      return
    }

    const response = await this.options.acceptance.handleHostCall(rawScope, built.request)
    this.sendToolResult(res, id, response)
  }

  private rawBindingMatches(
    credential: StoredCredential,
    rawScope: JsonRecord
  ): boolean {
    const fieldNames = this.scopeAdapter.fieldNames
    if (this.options.relayAuth?.bindSessionId !== false) {
      const rawSessionId = rawScope.sessionId
      if (typeof rawSessionId !== 'string' || rawSessionId !== credential.sessionId) {
        return false
      }
    }
    if (this.options.relayAuth?.bindDispatchId !== false) {
      const rawBotId = this.extractBotId(rawScope)
      if (
        credential.boundDispatchId !== undefined &&
        rawScope[fieldNames.dispatchId] !== credential.boundDispatchId
      ) {
        return false
      }
      if (
        credential.boundRunId !== undefined &&
        rawScope[fieldNames.runId] !== credential.boundRunId
      ) {
        return false
      }
      if (credential.boundBotId !== undefined && rawBotId !== credential.boundBotId) {
        return false
      }
    }
    return true
  }

  private async handleUpstreamToolCall(
    req: IncomingMessage,
    auth: Extract<AuthenticatedRelay, { ok: true }>,
    name: string,
    params: JsonRecord,
    id: RpcId,
    res: ServerResponse
  ): Promise<void> {
    const scopeResult = this.parseScopeHeaders(req)
    if (!scopeResult.ok) {
      this.sendToolFailure(res, id, {
        code: scopeResult.code,
        message: scopeResult.message
      })
      return
    }
    const rawScope = scopeResult.raw
    if (!rawScope) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Missing trusted host scope header for an upstream Hindsight tool'
      })
      return
    }
    if (!auth.static && auth.credential && !this.rawBindingMatches(auth.credential, rawScope)) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Host relay credential is not bound to this trusted scope session/bot/dispatch/run'
      })
      return
    }
    const botId = this.extractBotId(rawScope)
    if (!botId) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Trusted host scope does not identify the target Bot'
      })
      return
    }
    const accessError = this.upstreamToolAccessError(rawScope, name)
    if (accessError) {
      this.sendToolFailure(res, id, accessError)
      return
    }
    const chat = this.chatIsolation(rawScope)
    const rawArgs = params.arguments
    const requestedBankId =
      isRecord(rawArgs) &&
      (typeof rawArgs.bank_id === 'string'
        ? rawArgs.bank_id
        : typeof rawArgs.bankId === 'string'
          ? rawArgs.bankId
          : undefined)
    const targetBankId = this.resolveBankId(botId)
    if (requestedBankId !== undefined && requestedBankId !== targetBankId) {
      this.sendToolFailure(res, id, {
        code: 'PERMISSION_DENIED',
        message: 'Cross-bank upstream tool calls are not allowed for this relay binding'
      })
      return
    }
    let forwardParams = params
    let readFilter: MemoryReadFilter | undefined
    let readFilterInjected = false
    let callerSpecifiedReadTags = true
    if (name === 'recall' || name === 'reflect') {
      const adapted = this.tryAdaptScope(rawScope)
      const isolationFields = isolationContextFromRawScope(rawScope, this.scopeAdapter.fieldNames)
      const hasIsolationFields =
        isolationFields.projectKey !== undefined ||
        isolationFields.worktreeId !== undefined ||
        isolationFields.runId !== undefined ||
        isolationFields.dispatchId !== undefined ||
        isolationFields.isMainWorktree !== undefined ||
        isolationFields.branch !== undefined ||
        isolationFields.chatVisibility !== undefined ||
        isolationFields.isSharedChannel !== undefined ||
        isolationFields.externalWorkspaceId !== undefined ||
        isolationFields.externalChannelId !== undefined ||
        isolationFields.requesterId !== undefined ||
        isolationFields.isOwnerRequester !== undefined
      readFilter = adapted
        ? buildReadFilter(adapted)
        : hasIsolationFields
          ? buildReadFilter(isolationFields)
          : undefined
      if (readFilter && (chat.kind !== 'baseline' || isRecord(params.arguments))) {
        const args = isRecord(params.arguments) ? { ...params.arguments } : {}
        if (chat.kind !== 'baseline') {
          // Restricted chat: the trusted isolation filter is authoritative and
          // cannot be widened or replaced by caller-supplied tags.
          delete args.tag_groups
          Object.assign(args, readFilterPayload(readFilter))
          callerSpecifiedReadTags = false
          readFilterInjected = true
        } else {
          callerSpecifiedReadTags =
            args.tags !== undefined ||
            args.tags_match !== undefined ||
            args.tag_groups !== undefined
          if (!callerSpecifiedReadTags) {
            Object.assign(args, readFilterPayload(readFilter))
            readFilterInjected = true
          }
        }
        forwardParams = { ...params, arguments: args }
      }
    }
    if (name === 'retain' || name === 'sync_retain') {
      const prepared = this.prepareOwnedRetainParams(rawScope, name, params)
      if (!prepared.ok) {
        this.sendToolFailure(res, id, prepared.error)
        return
      }
      forwardParams = prepared.params
    }
    const upstream = this.options.upstreamMcp
    if (!upstream) {
      this.sendToolFailure(res, id, {
        code: 'UNSUPPORTED_OPERATION',
        message: `Unknown tool or upstream Hindsight MCP proxy disabled: ${name}`
      })
      return
    }
    try {
      const target = await upstream.resolve({ botId, rawScope })
      if (!target) {
        this.sendToolFailure(res, id, {
          code: 'UNSUPPORTED_OPERATION',
          message: 'Upstream Hindsight MCP endpoint is not configured for this Bot'
        })
        return
      }
      const fetchImpl = upstream.fetchImpl ?? this.options.fetchImpl ?? fetch
      const callUpstream = async (
        bodyParams: JsonRecord
      ): Promise<
        | { ok: true; json: JsonRecord }
        | { ok: false; rpcError: JsonRecord }
      > => {
        const response = await fetchImpl(target.url, {
          method: 'POST',
          headers: this.upstreamHeaders(target),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: bodyParams
          }),
          signal: AbortSignal.timeout(30_000)
        })
        const text = await response.text()
        if (!response.ok) {
          return {
            ok: false,
            rpcError: rpcErrorBody(
              id,
              -32000,
              `Upstream MCP request failed with HTTP ${response.status}`
            )
          }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          return {
            ok: false,
            rpcError: rpcErrorBody(id, -32700, 'Upstream MCP returned invalid JSON')
          }
        }
        if (!isRecord(parsed)) {
          return {
            ok: false,
            rpcError: rpcErrorBody(id, -32603, 'Upstream MCP returned an invalid response')
          }
        }
        return { ok: true, json: parsed }
      }
      let call = await callUpstream(forwardParams)
      if (
        call.ok &&
        readFilter &&
        readFilterInjected &&
        !callerSpecifiedReadTags &&
        readFilter.tag_groups &&
        readFilter.tag_groups.length > 0 &&
        isRecord(call.json.error) &&
        isRecord(params.arguments)
      ) {
        const message =
          typeof call.json.error.message === 'string' ? call.json.error.message : ''
        if (isTagGroupsUnsupportedError(new Error(message))) {
          // Server does not understand tag_groups: retry once with the
          // tags/tags_match fallback; the post-filter still drops wip items.
          const fallbackArgs = {
            ...params.arguments,
            ...readFilterFallbackPayload(readFilter)
          }
          call = await callUpstream({ ...params, arguments: fallbackArgs })
        }
      }
      if (!call.ok) {
        this.sendJson(res, 200, call.rpcError)
        return
      }
      const json = call.json
      if (isRecord(json.error)) {
        this.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: json.error
        })
        return
      }
      let result: unknown = json.result ?? {}
      if (readFilter && isRecord(result)) {
        result = filterUpstreamReadResult(result, readFilter)
      }
      this.sendJson(res, 200, rpcResultBody(id, result))
    } catch {
      this.sendJson(res, 200, rpcErrorBody(id, -32000, 'Upstream MCP request failed'))
    }
  }

  private tryAdaptScope(rawScope: JsonRecord): HostTrustedContext | null {
    try {
      return this.scopeAdapter.adapt(rawScope)
    } catch (error) {
      if (error instanceof HostTrustedContextError) {
        return null
      }
      return null
    }
  }

  private chatIsolation(rawScope: JsonRecord): ChatIsolationDecision {
    return resolveChatIsolation(
      isolationContextFromRawScope(rawScope, this.scopeAdapter.fieldNames)
    )
  }

  private extractBotId(rawScope: JsonRecord): string | undefined {
    const fieldName = this.scopeAdapter.fieldNames.targetBotId
    const value = rawScope[fieldName]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }

  private dispatchScopeState(
    rawScope: JsonRecord
  ):
    | { kind: 'none' }
    | { kind: 'invalid'; message: string }
    | { kind: 'dispatch'; adapted: HostTrustedContext } {
    const fieldNames = this.scopeAdapter.fieldNames
    const rawRun = rawScope[fieldNames.runId]
    const rawDispatch = rawScope[fieldNames.dispatchId]
    const runValue = typeof rawRun === 'string' ? rawRun.trim() : ''
    const dispatchValue = typeof rawDispatch === 'string' ? rawDispatch.trim() : ''
    const hasRun = rawRun !== undefined && rawRun !== null && rawRun !== ''
    const hasDispatch = rawDispatch !== undefined && rawDispatch !== null && rawDispatch !== ''
    if (!hasRun && !hasDispatch) {
      return { kind: 'none' }
    }
    if (runValue === '' || dispatchValue === '') {
      return {
        kind: 'invalid',
        message: 'Trusted dispatch scope requires both runId and dispatchId'
      }
    }
    const rawCaller = rawScope[fieldNames.caller]
    if (rawCaller === undefined || rawCaller === null) {
      return {
        kind: 'invalid',
        message: 'Trusted dispatch scope requires a trusted caller'
      }
    }
    const adapted = this.tryAdaptScope(rawScope)
    if (!adapted) {
      return {
        kind: 'invalid',
        message: 'Trusted dispatch scope is missing required host context fields'
      }
    }
    return { kind: 'dispatch', adapted }
  }

  private prepareOwnedRetainParams(
    rawScope: JsonRecord,
    name: string,
    params: JsonRecord
  ): { ok: true; params: JsonRecord } | { ok: false; error: PluginFailure } {
    const chat = this.chatIsolation(rawScope)
    if (chat.kind === 'fail-closed') {
      return {
        ok: false,
        error: {
          code: 'PERMISSION_DENIED',
          message:
            'Trusted chat isolation is fail-closed: verified chat identity and sessionScratch permission are required'
        }
      }
    }
    if (chat.kind !== 'baseline') {
      return this.prepareRestrictedRetainParams(rawScope, chat, name, params)
    }
    const dispatchState = this.dispatchScopeState(rawScope)
    if (dispatchState.kind === 'invalid') {
      return {
        ok: false,
        error: { code: 'INVALID_HOST_CONTEXT', message: dispatchState.message }
      }
    }
    if (dispatchState.kind === 'none') {
      return { ok: true, params }
    }
    const adapted = dispatchState.adapted
    const rawArgs = params.arguments
    if (rawArgs !== undefined && !isRecord(rawArgs)) {
      return {
        ok: false,
        error: { code: 'INVALID_REQUEST', message: `${name} arguments must be an object` }
      }
    }
    const args: JsonRecord = rawArgs ?? {}
    let originalTags: string[] = []
    if (args.tags !== undefined) {
      if (!Array.isArray(args.tags) || !args.tags.every((tag) => typeof tag === 'string')) {
        return {
          ok: false,
          error: { code: 'INVALID_REQUEST', message: `${name} tags must be an array of strings` }
        }
      }
      originalTags = args.tags as string[]
    }
    let originalMetadata: JsonRecord = {}
    if (args.metadata !== undefined) {
      if (!isRecord(args.metadata)) {
        return {
          ok: false,
          error: { code: 'INVALID_REQUEST', message: `${name} metadata must be an object` }
        }
      }
      originalMetadata = { ...args.metadata }
    }
    let documentSuffix: string
    if (args.document_id !== undefined) {
      if (typeof args.document_id !== 'string' || args.document_id.trim() === '') {
        return {
          ok: false,
          error: {
            code: 'INVALID_REQUEST',
            message: `${name} document_id must be a non-empty string`
          }
        }
      }
      documentSuffix = args.document_id.trim()
    } else {
      documentSuffix = randomUUID()
    }
    // Rule: one independently retainable experience, one document_id. A caller
    // reusing the same document_id inside one dispatch would pack multiple
    // experiences into one document, so every reuse gets a unique suffix.
    const retainNamespaceKey = `${this.resolveBankId(adapted.targetBotId)}|${adapted.runId}|${adapted.dispatchId}`
    let usedDocumentIds = this.usedRetainDocumentIds.get(retainNamespaceKey)
    if (!usedDocumentIds) {
      usedDocumentIds = new Set<string>()
      this.usedRetainDocumentIds.set(retainNamespaceKey, usedDocumentIds)
    }
    if (usedDocumentIds.has(documentSuffix)) {
      documentSuffix = `${documentSuffix}::${randomUUID()}`
    }
    usedDocumentIds.add(documentSuffix)
    const ownership: ExperienceOwnershipContext = {
      providerId: this.providerId,
      targetBotId: adapted.targetBotId,
      ...(adapted.projectKey !== undefined ? { projectKey: adapted.projectKey } : {}),
      ...(adapted.worktreeId !== undefined ? { worktreeId: adapted.worktreeId } : {}),
      runId: adapted.runId,
      dispatchId: adapted.dispatchId
    }
    const bankId = this.resolveBankId(adapted.targetBotId)
    if (bankId.trim() === '') {
      return {
        ok: false,
        error: {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Unable to resolve the trusted memory bank for the active dispatch'
        }
      }
    }
    const ownershipTags = buildExperienceTags({ ...ownership, bankId, scope: 'private' })
    const filteredTags = originalTags.filter((tag) => !isOwnershipNamespaceTag(tag))
    const mergedTags = [
      ...filteredTags,
      ...ownershipTags.filter((tag) => !filteredTags.includes(tag))
    ]
    const sanitizedMetadata: JsonRecord = {}
    for (const [key, value] of Object.entries(originalMetadata)) {
      if (!OWNERSHIP_METADATA_KEYS.includes(key as (typeof OWNERSHIP_METADATA_KEYS)[number])) {
        sanitizedMetadata[key] = value
      }
    }
    const ownershipMetadata: JsonRecord = {
      source: 'orca',
      botId: ownership.targetBotId,
      providerId: ownership.providerId,
      bankId,
      scope: 'private',
      ...(ownership.projectKey !== undefined ? { projectKey: ownership.projectKey } : {}),
      ...(ownership.worktreeId !== undefined ? { worktreeId: ownership.worktreeId } : {}),
      runId: ownership.runId,
      dispatchId: ownership.dispatchId
    }
    const isolationTagsContext = {
      ...(adapted.projectKey !== undefined ? { projectKey: adapted.projectKey } : {}),
      ...(adapted.worktreeId !== undefined ? { worktreeId: adapted.worktreeId } : {}),
      runId: adapted.runId,
      dispatchId: adapted.dispatchId,
      ...(adapted.isMainWorktree !== undefined ? { isMainWorktree: adapted.isMainWorktree } : {}),
      ...(adapted.branch !== undefined ? { branch: adapted.branch } : {})
    }
    return {
      ok: true,
      params: {
        ...params,
        arguments: {
          ...args,
          document_id: experienceDocumentId(ownership, documentSuffix),
          tags: mergedTags,
          observation_scopes: isolationObservationScopes(isolationTagsContext),
          metadata: {
            ...sanitizedMetadata,
            ...ownershipMetadata
          }
        }
      }
    }
  }

  private prepareRestrictedRetainParams(
    rawScope: JsonRecord,
    chat: Extract<ChatIsolationDecision, { kind: 'shared-channel' | 'non-owner' }>,
    name: string,
    params: JsonRecord
  ): { ok: true; params: JsonRecord } | { ok: false; error: PluginFailure } {
    if (!chat.canWrite) {
      return {
        ok: false,
        error: {
          code: 'PERMISSION_DENIED',
          message: 'Current sessionScratch permission does not allow writing through the relay entry'
        }
      }
    }
    const rawArgs = params.arguments
    if (rawArgs !== undefined && !isRecord(rawArgs)) {
      return {
        ok: false,
        error: { code: 'INVALID_REQUEST', message: `${name} arguments must be an object` }
      }
    }
    const args: JsonRecord = rawArgs ?? {}
    let originalMetadata: JsonRecord = {}
    if (args.metadata !== undefined) {
      if (!isRecord(args.metadata)) {
        return {
          ok: false,
          error: { code: 'INVALID_REQUEST', message: `${name} metadata must be an object` }
        }
      }
      originalMetadata = { ...args.metadata }
    }
    let documentSuffix: string
    if (args.document_id !== undefined) {
      if (typeof args.document_id !== 'string' || args.document_id.trim() === '') {
        return {
          ok: false,
          error: {
            code: 'INVALID_REQUEST',
            message: `${name} document_id must be a non-empty string`
          }
        }
      }
      documentSuffix = args.document_id.trim()
    } else {
      documentSuffix = randomUUID()
    }
    const botId = this.extractBotId(rawScope)
    const bankId = botId ? this.resolveBankId(botId) : ''
    const retainNamespaceKey = `${bankId}|${chat.isolationTag}`
    let usedDocumentIds = this.usedRetainDocumentIds.get(retainNamespaceKey)
    if (!usedDocumentIds) {
      usedDocumentIds = new Set<string>()
      this.usedRetainDocumentIds.set(retainNamespaceKey, usedDocumentIds)
    }
    if (usedDocumentIds.has(documentSuffix)) {
      documentSuffix = `${documentSuffix}::${randomUUID()}`
    }
    usedDocumentIds.add(documentSuffix)
    const sanitizedMetadata: JsonRecord = {}
    for (const [key, value] of Object.entries(originalMetadata)) {
      if (OWNERSHIP_METADATA_KEYS.includes(key as (typeof OWNERSHIP_METADATA_KEYS)[number])) {
        continue
      }
      if (
        CHAT_IDENTITY_METADATA_KEYS.includes(
          key as (typeof CHAT_IDENTITY_METADATA_KEYS)[number]
        )
      ) {
        continue
      }
      sanitizedMetadata[key] = value
    }
    return {
      ok: true,
      params: {
        ...params,
        arguments: {
          ...args,
          document_id: `${chat.isolationTag}::${documentSuffix}`,
          tags: [chat.isolationTag],
          observation_scopes: [[chat.isolationTag]],
          metadata: {
            ...sanitizedMetadata,
            source: 'orca',
            ...(botId !== undefined ? { botId } : {}),
            chatVisibility: chat.chatVisibility
          }
        }
      }
    }
  }

  /**
   * Authorization for ordinary Hindsight MCP proxy tools.
   *
   * Legacy scopes without caller/permissions remain usable for the original
   * compatibility path. When caller/permissions are present they are checked
   * item by item; unauthenticated user callers and non-main Bots are rejected
   * so a single-dispatch acceptance grant cannot open the generic old tools.
   */
  private upstreamToolAccessError(rawScope: JsonRecord, name: string): PluginFailure | null {
    const operation = this.toolOperations.find((entry) => entry.name === name)
    if (!operation) {
      return {
        code: 'UNSUPPORTED_OPERATION',
        message: `Tool is not in the relay toolOperations whitelist: ${name}`
      }
    }
    if (name === 'sync_retain' && this.options.allowSyncRetain !== true) {
      return {
        code: 'UNSUPPORTED_OPERATION',
        message: 'sync_retain requires explicit trusted relay configuration'
      }
    }
    if (isHindsightManagementTool(name) && this.options.allowManagementTools !== true) {
      return {
        code: 'UNSUPPORTED_OPERATION',
        message: `Management tool is disabled for this relay binding: ${name}`
      }
    }
    const fieldNames = this.scopeAdapter.fieldNames
    const botId = this.extractBotId(rawScope)
    if (!botId) {
      return {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Trusted host scope does not identify the target Bot'
      }
    }
    const rawCaller = rawScope[fieldNames.caller]
    let hasCaller = false
    let callerKindValue: string | undefined
    if (rawCaller !== undefined && rawCaller !== null) {
      if (!isRecord(rawCaller)) {
        return {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Trusted host scope caller must be an object'
        }
      }
      const callerKind = rawCaller[fieldNames.callerKind]
      const callerId = rawCaller[fieldNames.callerId]
      if (typeof callerKind !== 'string' || typeof callerId !== 'string' || callerId.trim() === '') {
        return {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Trusted host scope caller requires kind and id'
        }
      }
      if (callerKind !== 'worker' && callerKind !== 'bot' && callerKind !== 'user') {
        return {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Trusted host scope caller kind must be worker, bot or user'
        }
      }
      hasCaller = true
      callerKindValue = callerKind
      if (callerKind === 'bot' && callerId !== botId) {
        return {
          code: 'CALLER_UNAUTHORIZED',
          message: 'Only the dispatch-main Bot may use this relay scope'
        }
      }
    }
    const chat = this.chatIsolation(rawScope)
    if (chat.kind === 'fail-closed') {
      if (callerKindValue === 'user' && this.options.allowUserUpstreamProxyTools !== true) {
        return {
          code: 'CALLER_UNAUTHORIZED',
          message:
            'Authenticated user callers may only use listed acceptance operations, not generic upstream tools'
        }
      }
      return {
        code: 'PERMISSION_DENIED',
        message:
          'Trusted chat isolation is fail-closed: verified chat identity and sessionScratch permission are required'
      }
    }
    if (chat.kind !== 'baseline') {
      if (!RESTRICTED_CHAT_ALLOWED_TOOLS.has(name)) {
        return {
          code: 'UNSUPPORTED_OPERATION',
          message: `Tool is not available in restricted chat contexts: ${name}`
        }
      }
      if (operation.access === 'read' && !chat.canRead) {
        return {
          code: 'PERMISSION_DENIED',
          message: 'Current sessionScratch permission does not allow reading through the relay entry'
        }
      }
      if (operation.access === 'write' && !chat.canWrite) {
        return {
          code: 'PERMISSION_DENIED',
          message: 'Current sessionScratch permission does not allow writing through the relay entry'
        }
      }
      return null
    }
    if (callerKindValue === 'user' && this.options.allowUserUpstreamProxyTools !== true) {
      return {
        code: 'CALLER_UNAUTHORIZED',
        message:
          'Authenticated user callers may only use listed acceptance operations, not generic upstream tools'
      }
    }
    const rawPermissions = rawScope[fieldNames.permissions]
    let hasRead = true
    let hasWrite = true
    if (rawPermissions === undefined) {
      if (hasCaller) {
        return {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Trusted host scope permissions are required when a caller is present'
        }
      }
    } else {
      if (!isRecord(rawPermissions)) {
        return {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Trusted host scope permissions must be an object'
        }
      }
      const botPrivate = rawPermissions.botPrivate
      const botProject = rawPermissions.botProject
      if (
        !isPermissionValue(botPrivate) ||
        !isPermissionValue(botProject)
      ) {
        return {
          code: 'INVALID_HOST_CONTEXT',
          message: 'Trusted host scope permissions must include botPrivate and botProject values'
        }
      }
      hasRead = botPrivate !== 'none' || botProject !== 'none'
      hasWrite = botPrivate === 'rw' || botProject === 'rw'
    }
    if (operation.access === 'read' && !hasRead) {
      return {
        code: 'PERMISSION_DENIED',
        message: 'Current effective permissions do not include the Bot memory bank'
      }
    }
    if (operation.access === 'write' && !hasWrite) {
      return {
        code: 'PERMISSION_DENIED',
        message: 'Current effective permissions do not allow writing through the relay entry'
      }
    }
    const dispatchState = this.dispatchScopeState(rawScope)
    if (dispatchState.kind === 'invalid') {
      return {
        code: 'INVALID_HOST_CONTEXT',
        message: dispatchState.message
      }
    }
    return null
  }

  private parseScopeHeaders(req: IncomingMessage): ScopeParseResult {
    const headerName = this.options.scopeHeaders?.headerName ?? DEFAULT_SCOPE_HEADER
    const policy = this.options.scopeHeaders?.mirrorPolicy ?? 'if-present'
    const decodeMain = this.options.scopeHeaders?.decodeMainHeader === true
    const mirrorHeaderNames: Record<MirrorScopeHeaderName, string> = {
      ...DEFAULT_MIRROR_SCOPE_HEADERS,
      ...(this.options.scopeHeaders?.mirrorHeaderNames ?? {})
    }
    const mirrorEntries = (Object.keys(mirrorHeaderNames) as MirrorScopeHeaderName[])
      .map((key) => ({
        key,
        headerName: mirrorHeaderNames[key],
        value: firstHeader(req, mirrorHeaderNames[key])
      }))
      .filter(
        (entry): entry is { key: MirrorScopeHeaderName; headerName: string; value: string } =>
          entry.value !== undefined && entry.value.trim() !== ''
      )

    const mainValue = firstHeader(req, headerName)

    if (mainValue === undefined || mainValue.trim() === '') {
      if (policy === 'require' || (policy !== 'ignore' && mirrorEntries.length > 0)) {
        return {
          ok: false,
          code: 'INVALID_HOST_CONTEXT',
          message: `Missing trusted scope header '${headerName}'`
        }
      }
      return { ok: true, raw: null }
    }
    const raw = parseJsonRecord(mainValue, decodeMain)
    if (!raw) {
      return {
        ok: false,
        code: 'INVALID_HOST_CONTEXT',
        message: `Trusted scope header '${headerName}' is not a valid JSON object`
      }
    }
    if (policy === 'ignore') {
      return { ok: true, raw }
    }
    if (mirrorEntries.length === 0) {
      if (policy === 'require') {
        return {
          ok: false,
          code: 'INVALID_HOST_CONTEXT',
          message: 'Missing mirror scope headers'
        }
      }
      return { ok: true, raw }
    }
    const fieldNames = this.scopeAdapter.fieldNames
    const rawCaller = raw[fieldNames.caller]
    for (const entry of mirrorEntries) {
      let decoded: string
      try {
        // Mirror headers are percent-encoded by the host (e.g. branch names with `/` or
        // non-ASCII characters); decode before comparing with the raw scope JSON.
        decoded = decodeURIComponent(entry.value)
      } catch {
        return {
          ok: false,
          code: 'INVALID_HOST_CONTEXT',
          message: `Mirror scope header '${entry.headerName}' cannot be decoded`
        }
      }
      let expected: unknown
      switch (entry.key) {
        case 'worktreeId':
          expected = raw[fieldNames.worktreeId]
          break
        case 'runId':
          expected = raw[fieldNames.runId]
          break
        case 'dispatchId':
          expected = raw[fieldNames.dispatchId]
          break
        case 'callerKind':
          expected = isRecord(rawCaller) ? rawCaller[fieldNames.callerKind] : undefined
          break
        case 'callerId':
          expected = isRecord(rawCaller) ? rawCaller[fieldNames.callerId] : undefined
          break
        case 'isMainWorktree':
          expected = raw[fieldNames.isMainWorktree]
          break
        case 'branch':
          expected = raw[fieldNames.branch]
          break
        case 'chatVisibility':
          expected = raw[fieldNames.chatVisibility]
          break
        case 'isSharedChannel':
          expected = raw[fieldNames.isSharedChannel]
          break
        case 'externalWorkspaceId':
          expected = raw[fieldNames.externalWorkspaceId]
          break
        case 'externalChannelId':
          expected = raw[fieldNames.externalChannelId]
          break
        case 'requesterId':
          expected = raw[fieldNames.requesterId]
          break
        case 'isOwnerRequester':
          expected = raw[fieldNames.isOwnerRequester]
          break
      }
      const expectedText =
        typeof expected === 'string'
          ? expected
          : typeof expected === 'boolean'
            ? String(expected)
            : undefined
      if (expectedText === undefined || expectedText !== decoded) {
        return {
          ok: false,
          code: 'INVALID_HOST_CONTEXT',
          message: `Mirror scope header '${entry.headerName}' conflicts with the authoritative '${headerName}'`
        }
      }
    }
    return { ok: true, raw }
  }

  private async readJsonBody(
    req: IncomingMessage
  ): Promise<
    | { ok: true; value: unknown }
    | { ok: false; status: number; code: number; message: string }
  > {
    const chunks: Buffer[] = []
    let total = 0
    try {
      for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buffer.length
        if (total > MAX_REQUEST_BYTES) {
          return { ok: false, status: 413, code: -32600, message: 'Request body too large' }
        }
        chunks.push(buffer)
      }
    } catch {
      return { ok: false, status: 400, code: -32700, message: 'Failed to read request body' }
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    if (raw.trim() === '') {
      return { ok: false, status: 400, code: -32700, message: 'Parse error: empty body' }
    }
    try {
      return { ok: true, value: JSON.parse(raw) as unknown }
    } catch {
      return { ok: false, status: 400, code: -32700, message: 'Parse error' }
    }
  }

  private sendToolResult(res: ServerResponse, id: RpcId, payload: unknown): void {
    const safePayload = this.redactPayload(payload)
    const ok = isRecord(safePayload) && safePayload.ok === true
    this.sendJson(res, 200, rpcResultBody(id, {
      content: [{ type: 'text', text: JSON.stringify(safePayload) }],
      structuredContent: safePayload,
      isError: !ok
    }))
  }

  private sendToolFailure(res: ServerResponse, id: RpcId, error: PluginFailure): void {
    this.sendToolResult(res, id, {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.documentId !== undefined ? { documentId: error.documentId } : {})
      }
    })
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders: Record<string, string> = {}
  ): void {
    if (res.writableEnded) {
      return
    }
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value)
    }
    res.end(JSON.stringify(this.redactPayload(payload)))
  }

  private redactPayload(value: unknown): unknown {
    if (typeof value === 'string') {
      return this.redactString(value)
    }
    if (Array.isArray(value)) {
      return value.map((entry) => this.redactPayload(entry))
    }
    if (isRecord(value)) {
      const redacted: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value)) {
        redacted[key] = this.redactPayload(entry)
      }
      return redacted
    }
    return value
  }

  private redactString(value: string): string {
    if (this.redactionSecrets.size === 0) {
      return value
    }
    let result = value
    const secrets = [...this.redactionSecrets].sort((a, b) => b.length - a.length)
    for (const secret of secrets) {
      if (secret !== '') {
        result = result.split(secret).join('[REDACTED]')
      }
    }
    return result
  }
}
