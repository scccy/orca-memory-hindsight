import type { HindsightMemoryProvider } from '../hindsight-provider.js'
import type { MemoryScopeContext, MemorySessionMcpConfig } from '../memory-provider-spi.js'
import type { MockHostV1Context } from './mock-experience-host.js'

export const MOCK_RELAY_SCOPE_HEADER = 'x-orca-memory-scope'
export const MOCK_MIRROR_HEADERS = {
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

export type MockRelayAuthOverride = 'valid' | 'omit' | 'wrong' | 'forged'
export type MockRelayMirrorMode =
  | 'match'
  | 'omit'
  | 'mismatch'
  | 'raw'
  | 'decode-error'
export type MockRelayScopeOverride = MockHostV1Context | null | string

export type MockRelayRequestOptions = {
  scope?: MockRelayScopeOverride
  mirror?: MockRelayMirrorMode
  relay?: MockRelayAuthOverride
  headers?: Record<string, string>
  id?: number | string | null
}

export type MockMcpResponse = {
  status: number
  headers: Headers
  text: string
  json: unknown
}

export type MockHostRelayGrant = {
  /** Host-side per-dispatch authorization: only these tools may be forwarded. */
  allowedTools: string[]
  /** Optional binding of the host relay grant to one original dispatch. */
  dispatch?: {
    botId: string
    runId?: string
    dispatchId: string
  }
  /** Optional binding of the host relay grant to one authenticated principal. */
  principal?: {
    kind: string
    id: string
  }
}

export type MockRelayRejection = {
  status: number
  code: 'FORBIDDEN'
  reason: string
  message: string
}

export function mockHostV1ToMemoryScopeContext(scope: MockHostV1Context): MemoryScopeContext {
  return {
    botId: scope.botId,
    botName: scope.botName,
    actorId: scope.actorId,
    ...(scope.projectKey !== undefined ? { projectKey: scope.projectKey } : {}),
    ...(scope.projectName !== undefined ? { projectName: scope.projectName } : {}),
    ...(scope.repoRoot !== undefined ? { repoRoot: scope.repoRoot } : {}),
    ...(scope.worktreeId !== undefined ? { worktreeId: scope.worktreeId } : {}),
    ...(scope.runId !== undefined ? { runId: scope.runId } : {}),
    ...(scope.dispatchId !== undefined ? { dispatchId: scope.dispatchId } : {}),
    ...(scope.isMainWorktree !== undefined ? { isMainWorktree: scope.isMainWorktree } : {}),
    ...(scope.branch !== undefined ? { branch: scope.branch } : {}),
    sessionId: scope.sessionId,
    lineageRootId: scope.lineageRootId,
    sessionRole: scope.sessionRole,
    permissions: { ...scope.permissions },
    ...(scope.chatVisibility !== undefined ? { chatVisibility: scope.chatVisibility } : {}),
    ...(scope.isSharedChannel !== undefined ? { isSharedChannel: scope.isSharedChannel } : {}),
    ...(scope.externalWorkspaceId !== undefined
      ? { externalWorkspaceId: scope.externalWorkspaceId }
      : {}),
    ...(scope.externalChannelId !== undefined
      ? { externalChannelId: scope.externalChannelId }
      : {}),
    ...(scope.requesterId !== undefined ? { requesterId: scope.requesterId } : {}),
    ...(scope.isOwnerRequester !== undefined
      ? { isOwnerRequester: scope.isOwnerRequester }
      : {})
  }
}

function mirrorEntries(scope: MockHostV1Context): [string, string][] {
  const entries: [string, string][] = []
  if (scope.worktreeId !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.worktreeId, scope.worktreeId])
  }
  if (scope.isMainWorktree !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.isMainWorktree, String(scope.isMainWorktree)])
  }
  if (scope.branch !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.branch, scope.branch])
  }
  if (scope.runId !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.runId, scope.runId])
  }
  if (scope.dispatchId !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.dispatchId, scope.dispatchId])
  }
  if (scope.caller !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.callerKind, scope.caller.kind])
    entries.push([MOCK_MIRROR_HEADERS.callerId, scope.caller.id])
  }
  if (scope.chatVisibility !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.chatVisibility, scope.chatVisibility])
  }
  if (scope.isSharedChannel !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.isSharedChannel, String(scope.isSharedChannel)])
  }
  if (scope.externalWorkspaceId !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.externalWorkspaceId, scope.externalWorkspaceId])
  }
  if (scope.externalChannelId !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.externalChannelId, scope.externalChannelId])
  }
  if (scope.requesterId !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.requesterId, scope.requesterId])
  }
  if (scope.isOwnerRequester !== undefined) {
    entries.push([MOCK_MIRROR_HEADERS.isOwnerRequester, String(scope.isOwnerRequester)])
  }
  return entries
}

// Mirrors the Orca host, which percent-encodes every mirror header value (including
// `x-orca-memory-branch = encodeURIComponent(ctx.branch)` so branch names with `/` or
// non-ASCII characters remain valid HTTP header values).
function mirrorHeaders(
  scope: MockHostV1Context,
  mode: MockRelayMirrorMode
): Record<string, string> {
  const entries = mirrorEntries(scope)
  switch (mode) {
    case 'omit':
      return {}
    case 'raw': {
      const headers: Record<string, string> = {}
      for (const [name, value] of entries) {
        headers[name] = value
      }
      return headers
    }
    case 'mismatch': {
      const headers: Record<string, string> = {}
      entries.forEach(([name, value], index) => {
        headers[name] = encodeURIComponent(index === 0 ? `${value}-mirror-mismatch` : value)
      })
      if (entries.length === 0) {
        headers[MOCK_MIRROR_HEADERS.callerId] = encodeURIComponent('mirror-mismatch')
      }
      return headers
    }
    case 'decode-error': {
      const targetName = entries[0]?.[0] ?? MOCK_MIRROR_HEADERS.callerId
      return { [targetName]: '%E0%A4%A' }
    }
    case 'match':
    default: {
      const headers: Record<string, string> = {}
      for (const [name, value] of entries) {
        headers[name] = encodeURIComponent(value)
      }
      return headers
    }
  }
}

function hostRejectionResponse(rejection: MockRelayRejection): MockMcpResponse {
  return {
    status: rejection.status,
    headers: new Headers(),
    text: JSON.stringify({
      ok: false,
      code: rejection.code,
      reason: rejection.reason,
      message: rejection.message
    }),
    json: {
      ok: false,
      code: rejection.code,
      reason: rejection.reason,
      message: rejection.message
    }
  }
}

/**
 * In-memory mock of the Orca host MCP relay.
 *
 * The relay holds the plugin session MCP config (including the host-only relay
 * credential returned by getSessionMcpConfig), rebuilds the trusted
 * x-orca-memory-scope header from host state, and forwards standard JSON-RPC
 * MCP calls. Tests can override headers to model direct connections or forged
 * requests.
 */
export class MockHostRelay {
  readonly config: MemorySessionMcpConfig
  readonly scope: MockHostV1Context
  readonly grant?: MockHostRelayGrant
  forwardedCount = 0
  rejectedRequests: MockRelayRejection[] = []

  constructor(
    config: MemorySessionMcpConfig,
    scope: MockHostV1Context,
    grant?: MockHostRelayGrant
  ) {
    if (!config.url) {
      throw new Error('MockHostRelay requires an HTTP MCP config URL')
    }
    this.config = config
    this.scope = scope
    this.grant = grant
  }

  get url(): string {
    return this.config.url!
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: MockRelayRequestOptions = {}
  ): Promise<MockMcpResponse> {
    const scopeOverride = options.scope === undefined ? this.scope : options.scope
    if (this.grant && method === 'tools/call') {
      const requestedScope =
        scopeOverride !== null && typeof scopeOverride !== 'string' ? scopeOverride : this.scope
      if (typeof params?.name !== 'string' || !this.grant.allowedTools.includes(params.name)) {
        const rejection: MockRelayRejection = {
          status: 403,
          code: 'FORBIDDEN',
          reason: 'tool_not_authorized',
          message: `Host single-dispatch grant does not allow tool '${String(params?.name)}'`
        }
        this.rejectedRequests.push(rejection)
        return hostRejectionResponse(rejection)
      }
      if (this.grant.dispatch) {
        const dispatchMismatch =
          requestedScope.botId !== this.grant.dispatch.botId ||
          requestedScope.dispatchId !== this.grant.dispatch.dispatchId ||
          (this.grant.dispatch.runId !== undefined &&
            requestedScope.runId !== this.grant.dispatch.runId)
        if (dispatchMismatch) {
          const rejection: MockRelayRejection = {
            status: 403,
            code: 'FORBIDDEN',
            reason: 'dispatch_not_authorized',
            message: 'Host single-dispatch grant is bound to a different dispatch'
          }
          this.rejectedRequests.push(rejection)
          return hostRejectionResponse(rejection)
        }
      }
      if (this.grant.principal) {
        const caller = requestedScope.caller
        if (
          !caller ||
          caller.kind !== this.grant.principal.kind ||
          caller.id !== this.grant.principal.id
        ) {
          const rejection: MockRelayRejection = {
            status: 403,
            code: 'FORBIDDEN',
            reason: 'principal_not_authorized',
            message: 'Host single-dispatch grant is bound to a different principal'
          }
          this.rejectedRequests.push(rejection)
          return hostRejectionResponse(rejection)
        }
      }
    }
    const id = options.id === undefined ? 1 : options.id
    const body: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
      ...(id !== null ? { id } : {})
    }
    return this.rawPost(JSON.stringify(body), options)
  }

  async rawPost(body: string, options: MockRelayRequestOptions = {}): Promise<MockMcpResponse> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    }
    const relayOverride = options.relay ?? 'valid'
    if (relayOverride !== 'omit') {
      const configured = this.config.headers ?? {}
      if (Object.keys(configured).length === 0) {
        throw new Error('Plugin MCP config did not include a relay credential header')
      }
      for (const [name, value] of Object.entries(configured)) {
        headers[name] =
          relayOverride === 'valid'
            ? value
            : relayOverride === 'wrong'
              ? 'wrong-relay-credential'
              : `forged-${name}-value`
      }
    }
    const scopeOverride = options.scope === undefined ? this.scope : options.scope
    if (scopeOverride !== null) {
      headers[MOCK_RELAY_SCOPE_HEADER] =
        typeof scopeOverride === 'string' ? scopeOverride : JSON.stringify(scopeOverride)
      if (typeof scopeOverride !== 'string') {
        const mirrors = mirrorHeaders(scopeOverride, options.mirror ?? 'match')
        for (const [name, value] of Object.entries(mirrors)) {
          headers[name] = value
        }
      }
    }
    Object.assign(headers, options.headers ?? {})
    this.forwardedCount += 1
    const response = await fetch(this.url, { method: 'POST', headers, body })
    const text = await response.text()
    let json: unknown
    if (text) {
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
    }
    return { status: response.status, headers: response.headers, text, json }
  }

  async sendNotification(
    method: string,
    params?: Record<string, unknown>,
    options: MockRelayRequestOptions = {}
  ): Promise<MockMcpResponse> {
    return this.request(method, params, { ...options, id: null })
  }

  async initialize(
    options: MockRelayRequestOptions = {}
  ): Promise<MockMcpResponse> {
    return this.request(
      'initialize',
      {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'mock-orca-host-relay', version: '1.0.0' }
      },
      options
    )
  }

  async listTools(options: MockRelayRequestOptions = {}): Promise<MockMcpResponse> {
    return this.request('tools/list', {}, options)
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: MockRelayRequestOptions = {}
  ): Promise<MockMcpResponse> {
    return this.request('tools/call', { name, arguments: args }, options)
  }
}

export async function createMockHostRelay(
  provider: HindsightMemoryProvider,
  scope: MockHostV1Context,
  grant?: MockHostRelayGrant
): Promise<MockHostRelay> {
  const config = await provider.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(scope))
  if (!config) {
    throw new Error('Plugin did not return an MCP config for the mock host relay')
  }
  return new MockHostRelay(config, scope, grant)
}
