import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { HindsightExperienceAcceptance } from './experience-acceptance.js'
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
  'experience.getMode',
  'experience.setMode'
] as const

export type ExperienceMcpToolName = (typeof EXPERIENCE_MCP_TOOL_NAMES)[number]

export const DEFAULT_RELAY_AUTH_HEADER = 'x-orca-memory-relay-token'
export const DEFAULT_RELAY_AUTH_SCHEME = 'raw'
export const DEFAULT_SCOPE_HEADER = 'x-orca-memory-scope'
export const DEFAULT_MIRROR_SCOPE_HEADER = 'x-orca-memory-scope-mirror'
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-06-18'
export const DEFAULT_RELAY_MCP_PATH = '/mcp/experience'
export const DEFAULT_RELAY_MCP_HOST = '127.0.0.1'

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
  mirrorHeaderName?: string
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
      'Switch the plugin-maintained review mode; bot mode is switched by the dispatch-main Bot, human mode is switched back by the user.',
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
  op: 'list' | 'decide' | 'promote' | 'getMode' | 'setMode'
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

  private server: Server | null = null
  private baseUrl = ''
  private startPromise: Promise<string> | null = null
  private readonly sessionCredentials = new Map<string, StoredCredential>()
  private readonly revokedTokens = new Set<string>()
  private readonly scopeAdapter: HostTrustedContextAdapter
  private readonly mcpPath: string

  constructor(options: ExperienceMcpHttpServerOptions) {
    this.options = options
    this.scopeAdapter = options.scopeAdapter ?? createHostV1ContextAdapter()
    this.mcpPath = normalizePath(options.path)
  }

  get url(): string {
    return this.baseUrl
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
    return {
      token: credential.token,
      headerName: this.relayHeaderName,
      headerValue: scheme === 'bearer' ? `Bearer ${credential.token}` : credential.token,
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
    const tools: McpToolDefinition[] = [...ACCEPTANCE_TOOLS]

    if (rawScope) {
      const adapted = this.tryAdaptScope(rawScope)
      if (adapted) {
        // Validate the trusted scope at the relay entry without forwarding a
        // business call or touching Hindsight.
        const precheck = this.precheckAcceptanceCaller(adapted, 'experience.getMode')
        if (precheck) {
          this.sendJson(
            res,
            200,
            rpcErrorBody(id, -32602, 'Trusted scope is not authorized for acceptance tools', {
              code: precheck.code
            })
          )
          return
        }
      }
      const upstreamTools = await this.fetchUpstreamTools(rawScope)
      for (const tool of upstreamTools) {
        if (typeof tool.name !== 'string' || ACCEPTANCE_TOOL_SET.has(tool.name)) {
          continue
        }
        if (!tools.some((existing) => existing.name === tool.name)) {
          tools.push(tool)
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
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(target.headers ?? {})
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

    if (ACCEPTANCE_TOOL_SET.has(name)) {
      await this.handleAcceptanceToolCall(req, auth, name as ExperienceMcpToolName, args, id, res)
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
    if (!auth.static && auth.credential && !this.bindingMatches(auth.credential, adapted, rawScope)) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Host relay credential is not bound to this trusted scope session/dispatch/run'
      })
      return
    }
    const precheck = this.precheckAcceptanceCaller(adapted, name)
    if (precheck) {
      this.sendToolFailure(res, id, precheck)
      return
    }

    const response = await this.options.acceptance.handleHostCall(rawScope, built.request)
    this.sendToolResult(res, id, response)
  }

  private precheckAcceptanceCaller(
    ctx: HostTrustedContext,
    toolName: ExperienceMcpToolName
  ): PluginFailure | null {
    if (ctx.caller.kind === 'worker') {
      return {
        code: 'CALLER_UNAUTHORIZED',
        message: 'Worker callers are not allowed to use the experience acceptance flow'
      }
    }
    const isRead = toolName === 'experience.list' || toolName === 'experience.getMode'
    if (isRead) {
      if (!hasBankReadPermission(ctx)) {
        return {
          code: 'PERMISSION_DENIED',
          message: 'Current effective permissions do not include the Bot memory bank'
        }
      }
      if (ctx.caller.kind === 'bot' && ctx.caller.id !== ctx.targetBotId) {
        return {
          code: 'CALLER_UNAUTHORIZED',
          message: 'Only the dispatch-main Bot or a user reviewer may access this dispatch review'
        }
      }
      return null
    }
    if (!hasBankWritePermission(ctx)) {
      return {
        code: 'PERMISSION_DENIED',
        message: 'Current effective permissions do not allow reviewing Bot memory bank experiences'
      }
    }
    if (ctx.caller.kind === 'bot' && ctx.caller.id !== ctx.targetBotId) {
      return toolName === 'experience.setMode'
        ? {
            code: 'MODE_SWITCH_UNAUTHORIZED',
            message: 'In Bot review mode only the dispatch-main Bot may switch the review mode'
          }
        : {
            code: 'DECIDER_UNAUTHORIZED',
            message: 'In Bot review mode only the dispatch-main Bot may decide or promote'
          }
    }
    return null
  }

  private bindingMatches(
    credential: StoredCredential,
    adapted: HostTrustedContext,
    rawScope: JsonRecord
  ): boolean {
    if (this.options.relayAuth?.bindSessionId === true) {
      const rawSessionId = rawScope.sessionId
      if (typeof rawSessionId !== 'string' || rawSessionId !== credential.sessionId) {
        return false
      }
    }
    if (this.options.relayAuth?.bindDispatchId === true) {
      if (
        credential.boundDispatchId !== undefined &&
        adapted.dispatchId !== credential.boundDispatchId
      ) {
        return false
      }
      if (credential.boundRunId !== undefined && adapted.runId !== credential.boundRunId) {
        return false
      }
      if (credential.boundBotId !== undefined && adapted.targetBotId !== credential.boundBotId) {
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
    const botId = this.extractBotId(rawScope)
    if (!botId) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Trusted host scope does not identify the target Bot'
      })
      return
    }
    const adapted = this.tryAdaptScope(rawScope)
    if (
      adapted &&
      !auth.static &&
      auth.credential &&
      !this.bindingMatches(auth.credential, adapted, rawScope)
    ) {
      this.sendToolFailure(res, id, {
        code: 'INVALID_HOST_CONTEXT',
        message: 'Host relay credential is not bound to this trusted scope session/dispatch/run'
      })
      return
    }
    const precheck = this.precheckUpstreamCaller(rawScope, name)
    if (precheck) {
      this.sendToolFailure(res, id, precheck)
      return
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
      const response = await fetchImpl(target.url, {
        method: 'POST',
        headers: this.upstreamHeaders(target),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params
        }),
        signal: AbortSignal.timeout(30_000)
      })
      const text = await response.text()
      if (!response.ok) {
        this.sendJson(
          res,
          200,
          rpcErrorBody(id, -32000, `Upstream MCP request failed with HTTP ${response.status}`)
        )
        return
      }
      let json: unknown
      try {
        json = JSON.parse(text)
      } catch {
        this.sendJson(res, 200, rpcErrorBody(id, -32700, 'Upstream MCP returned invalid JSON'))
        return
      }
      if (!isRecord(json)) {
        this.sendJson(res, 200, rpcErrorBody(id, -32603, 'Upstream MCP returned an invalid response'))
        return
      }
      if (isRecord(json.error)) {
        this.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: json.error
        })
        return
      }
      this.sendJson(res, 200, rpcResultBody(id, json.result ?? {}))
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

  private extractBotId(rawScope: JsonRecord): string | undefined {
    const fieldName = this.scopeAdapter.fieldNames.targetBotId
    const value = rawScope[fieldName]
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  }

  /**
   * Defense-in-depth authorization for ordinary Hindsight MCP proxy tools.
   * Legacy scopes without caller/permissions remain usable; when the trusted
   * scope carries them, unauthorized bots, revoked users and write attempts
   * with read-only permissions are rejected before any upstream request.
   */
  private precheckUpstreamCaller(rawScope: JsonRecord, name: string): PluginFailure | null {
    const fieldNames = this.scopeAdapter.fieldNames
    const botId = this.extractBotId(rawScope)
    const rawCaller = rawScope[fieldNames.caller]
    if (rawCaller !== undefined) {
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
      if (callerKind === 'bot' && callerId !== botId) {
        return {
          code: 'CALLER_UNAUTHORIZED',
          message: 'Only the dispatch-main Bot may use this relay scope'
        }
      }
    }
    const rawPermissions = rawScope[fieldNames.permissions]
    if (rawPermissions === undefined) {
      return null
    }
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
    const hasRead = botPrivate !== 'none' || botProject !== 'none'
    if (!hasRead) {
      return {
        code: 'PERMISSION_DENIED',
        message: 'Current effective permissions do not include the Bot memory bank'
      }
    }
    const hasWrite = botPrivate === 'rw' || botProject === 'rw'
    if (!hasWrite && !isLikelyReadToolName(name)) {
      return {
        code: 'PERMISSION_DENIED',
        message: 'Current effective permissions do not allow writing through the relay entry'
      }
    }
    return null
  }

  private parseScopeHeaders(req: IncomingMessage): ScopeParseResult {
    const headerName = this.options.scopeHeaders?.headerName ?? DEFAULT_SCOPE_HEADER
    const mirrorName = this.options.scopeHeaders?.mirrorHeaderName ?? DEFAULT_MIRROR_SCOPE_HEADER
    const policy = this.options.scopeHeaders?.mirrorPolicy ?? 'if-present'
    const decodeMain = this.options.scopeHeaders?.decodeMainHeader !== false

    const mainValue = firstHeader(req, headerName)
    const mirrorValue = firstHeader(req, mirrorName)

    if (mainValue === undefined || mainValue.trim() === '') {
      if (policy === 'require') {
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
    if (mirrorValue === undefined || mirrorValue.trim() === '') {
      if (policy === 'require') {
        return {
          ok: false,
          code: 'INVALID_HOST_CONTEXT',
          message: `Missing mirror scope header '${mirrorName}'`
        }
      }
      return { ok: true, raw }
    }
    const mirrorRaw = parseJsonRecord(mirrorValue, true)
    if (!mirrorRaw) {
      return {
        ok: false,
        code: 'INVALID_HOST_CONTEXT',
        message: `Mirror scope header '${mirrorName}' is not a valid JSON object`
      }
    }
    if (stableStringify(mirrorRaw) !== stableStringify(raw)) {
      return {
        ok: false,
        code: 'INVALID_HOST_CONTEXT',
        message: `Mirror scope header '${mirrorName}' does not match the authoritative '${headerName}'`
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
    const ok = isRecord(payload) && payload.ok === true
    this.sendJson(res, 200, rpcResultBody(id, {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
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
    res.end(JSON.stringify(payload))
  }
}
