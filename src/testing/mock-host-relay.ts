import type { HindsightMemoryProvider } from '../hindsight-provider.js'
import type { MemoryScopeContext, MemorySessionMcpConfig } from '../memory-provider-spi.js'
import type { MockHostV1Context } from './mock-experience-host.js'

export const MOCK_RELAY_SCOPE_HEADER = 'x-orca-memory-scope'
export const MOCK_RELAY_MIRROR_SCOPE_HEADER = 'x-orca-memory-scope-mirror'

export type MockRelayAuthOverride = 'valid' | 'omit' | 'wrong' | 'forged'
export type MockRelayMirrorMode = 'match' | 'omit' | 'mismatch' | 'raw'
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
    sessionId: scope.sessionId,
    lineageRootId: scope.lineageRootId,
    sessionRole: scope.sessionRole,
    permissions: { ...scope.permissions }
  }
}

function mirrorScope(scope: MockHostV1Context, mode: MockRelayMirrorMode): string | undefined {
  switch (mode) {
    case 'omit':
      return undefined
    case 'raw':
      return JSON.stringify(scope)
    case 'mismatch':
      return encodeURIComponent(
        JSON.stringify({
          ...scope,
          caller: scope.caller ? { ...scope.caller, id: `${scope.caller.id}-mirror-mismatch` } : undefined
        })
      )
    case 'match':
    default:
      return encodeURIComponent(JSON.stringify(scope))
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

  constructor(config: MemorySessionMcpConfig, scope: MockHostV1Context) {
    if (!config.url) {
      throw new Error('MockHostRelay requires an HTTP MCP config URL')
    }
    this.config = config
    this.scope = scope
  }

  get url(): string {
    return this.config.url!
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: MockRelayRequestOptions = {}
  ): Promise<MockMcpResponse> {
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
        const mirror = mirrorScope(scopeOverride, options.mirror ?? 'match')
        if (mirror !== undefined) {
          headers[MOCK_RELAY_MIRROR_SCOPE_HEADER] = mirror
        }
      }
    }
    Object.assign(headers, options.headers ?? {})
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
  scope: MockHostV1Context
): Promise<MockHostRelay> {
  const config = await provider.getSessionMcpConfig(mockHostV1ToMemoryScopeContext(scope))
  if (!config) {
    throw new Error('Plugin did not return an MCP config for the mock host relay')
  }
  return new MockHostRelay(config, scope)
}