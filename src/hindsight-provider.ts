import {
  assertBotBankAccess,
  buildHindsightSessionMcpConfig,
  formatBeforeTurnRecallResult,
  listBankFieldOptions,
  provisionBotBankKey
} from './bank-scope.js'
import { BotToolRelayScopeGuard } from './bot-key-relay.js'
import {
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  HindsightExperienceAcceptance,
  type ExperienceModeSwitchPolicy
} from './experience-acceptance.js'
import {
  ExperienceMcpHttpServer,
  type ExperienceMcpRelayOptions,
  type UpstreamMcpOptions,
  type RelayCredential
} from './experience-mcp-server.js'
import { HindsightHttpClient } from './hindsight-client.js'
import {
  HindsightTurnOutbox,
  type HindsightAfterTurnInput,
  type HindsightOutboxStorage
} from './hindsight-turn-outbox.js'
import { createFileOutboxStorage, createMemoryOutboxStorage } from './hindsight-outbox-storage.js'
import { HINDSIGHT_CAPABILITIES, HINDSIGHT_PROVIDER_DESCRIPTOR } from './hindsight-descriptor.js'
import type {
  HindsightAdminConfig,
  HindsightBotConfig,
  MemoryBeforeTurnInput,
  MemoryBrowseInput,
  MemoryBrowseResult,
  MemoryForgetInput,
  MemoryForgetResult,
  MemoryProvider,
  MemoryProviderConfigFieldOption,
  MemoryProviderConfigRecord,
  MemoryProviderDescriptor,
  MemoryProviderListFieldOptionsInput,
  MemoryProviderProvisionBotKeyInput,
  MemoryProviderProvisionBotKeyResult,
  MemoryProviderResolvedAuth,
  MemoryProviderStatus,
  MemoryProviderStatusInput,
  MemoryRecallInput,
  MemoryRecallResult,
  MemoryScopeBinding,
  MemoryScopeContext,
  MemorySessionMcpConfig,
  MemoryWriteInput,
  MemoryWriteResult
} from './memory-provider-spi.js'
import { browseBank, forgetMemories, readProviderStatus } from './provider-diagnostics.js'
import {
  buildRecallResult,
  buildScopedClient,
  buildWriteRetain,
  parseTimeoutMs,
  resolveAuthBotKey,
  resolveEndpointAndToken,
  resolveInjectMode,
  unpackStatusInput,
  type ClientAuthInput
} from './provider-config-auth.js'
import { buildHindsightScopes } from './session-staging.js'
import { HindsightSharedKnowledge, resolveEffectiveBankId } from './shared-knowledge.js'
import { runBeforeTurnFallbackChain } from './turn-injection.js'
import {
  buildReadFilter,
  ChatIsolationError,
  filterVisibleByTags,
  isTagGroupsUnsupportedError,
  readFilterFallbackPayload,
  readFilterPayload,
  resolveChatIsolation,
  type MemoryReadFilter
} from './memory-isolation.js'

export { HINDSIGHT_CAPABILITIES, HINDSIGHT_PROVIDER_DESCRIPTOR }

export type HindsightProviderOptions = {
  adminConfig: HindsightAdminConfig
  botConfig?: HindsightBotConfig
  relayGuard?: BotToolRelayScopeGuard
  fetchImpl?: typeof fetch
  outboxStorage?: HindsightOutboxStorage
  outboxFilePath?: string
  acceptanceStorage?: HindsightOutboxStorage
  resolveProjectScopeBankId?: (input: { targetBotId: string; projectKey: string }) => string | undefined
  providerId?: string
  relayMcp?: boolean | ExperienceMcpRelayOptions
  modeSwitch?: ExperienceModeSwitchPolicy
  /** Bounded retry/backoff for promote when a retain is not visible yet. */
  promotionRetry?: { attempts?: number; delayMs?: number }
}

export class HindsightMemoryProvider implements MemoryProvider {
  readonly descriptor: MemoryProviderDescriptor = HINDSIGHT_PROVIDER_DESCRIPTOR
  readonly client: HindsightHttpClient
  readonly sharedKnowledge: HindsightSharedKnowledge
  readonly relayGuard: BotToolRelayScopeGuard
  readonly experienceAcceptance: HindsightExperienceAcceptance
  readonly providerId: string
  readonly experienceMcpServer: ExperienceMcpHttpServer | null

  private readonly defaultAdminConfig: HindsightAdminConfig
  private readonly defaultReflectTimeoutMs: number
  private readonly botConfig: HindsightBotConfig
  private readonly fetchImpl?: typeof fetch
  private readonly outbox: HindsightTurnOutbox
  private readonly relayMcpOptions?: ExperienceMcpRelayOptions
  private degradedState: { degraded: boolean; reason?: string } = { degraded: false }

  constructor(options: HindsightProviderOptions) {
    this.defaultAdminConfig = options.adminConfig
    this.defaultReflectTimeoutMs = parseTimeoutMs(options.adminConfig.reflectTimeoutMs, 5000)
    this.botConfig = options.botConfig ?? {}
    this.fetchImpl = options.fetchImpl
    this.providerId = options.providerId ?? DEFAULT_EXPERIENCE_PROVIDER_ID
    this.relayMcpOptions =
      options.relayMcp === true
        ? {}
        : typeof options.relayMcp === 'object'
          ? options.relayMcp
          : undefined
    this.outbox = new HindsightTurnOutbox({
      storage: options.outboxStorage,
      filePath: options.outboxFilePath,
      providerId: this.providerId
    })
    this.relayGuard = options.relayGuard ?? new BotToolRelayScopeGuard()
    const botKey = this.botConfig.botKey

    this.client = new HindsightHttpClient({
      endpoint: options.adminConfig.endpoint,
      token: options.adminConfig.adminToken,
      defaultTimeoutMs: this.defaultReflectTimeoutMs,
      fetchImpl: options.fetchImpl,
      beforeBankRequest: botKey
        ? (bankId, action) => this.relayGuard.authorizeBankRequest(botKey, bankId, action)
        : undefined
    })

    this.sharedKnowledge = new HindsightSharedKnowledge(this.client, (auth) =>
      this.clientForAdminAuth(auth)
    )

    const acceptanceStorage =
      options.acceptanceStorage ??
      options.outboxStorage ??
      (options.outboxFilePath
        ? createFileOutboxStorage(`${options.outboxFilePath}.acceptance.json`)
        : createMemoryOutboxStorage())
    this.experienceAcceptance = new HindsightExperienceAcceptance({
      client: this.client,
      endpoint: options.adminConfig.endpoint,
      providerId: this.providerId,
      resolveBankId: (botId) => this.effectiveBankId(botId),
      ...(options.resolveProjectScopeBankId
        ? { resolveProjectScopeBankId: options.resolveProjectScopeBankId }
        : {}),
      ...(options.modeSwitch !== undefined ? { modeSwitch: options.modeSwitch } : {}),
      ...(options.promotionRetry !== undefined ? { promotionRetry: options.promotionRetry } : {}),
      storage: acceptanceStorage
    })
    if (this.relayMcpOptions) {
      const relayOptions = this.relayMcpOptions
      const upstreamMcp: UpstreamMcpOptions | false =
        relayOptions.upstreamMcp === false
          ? false
          : relayOptions.upstreamMcp ??
            {
              resolve: (input) => {
                const { endpoint, adminToken } = resolveEndpointAndToken(
                  this.defaultAdminConfig,
                  this.defaultReflectTimeoutMs
                )
                if (!endpoint) {
                  return undefined
                }
                const bankId = this.effectiveBankId(input.botId)
                const botKey = this.botConfig.botKey
                return {
                  url: `${endpoint.replace(/\/+$/, '')}/mcp/${encodeURIComponent(bankId)}/`,
                  headers: {
                    ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}),
                    ...(botKey ? { 'x-orca-bot-key': botKey } : {})
                  }
                }
              },
              ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {})
            }
      this.experienceMcpServer = new ExperienceMcpHttpServer({
        ...relayOptions,
        providerId: this.providerId,
        resolveBankId: (botId) => this.effectiveBankId(botId),
        ...(upstreamMcp === false ? { upstreamMcp: false } : { upstreamMcp }),
        acceptance: this.experienceAcceptance
      })
    } else {
      this.experienceMcpServer = null
    }
  }

  private clientForAdminAuth(auth?: ClientAuthInput, botKey?: string): HindsightHttpClient {
    return buildScopedClient({
      defaults: this.defaultAdminConfig,
      defaultClient: this.client,
      defaultTimeoutMs: this.defaultReflectTimeoutMs,
      relayGuard: this.relayGuard,
      fetchImpl: this.fetchImpl,
      auth,
      botKey
    })
  }

  private clientForCall(auth?: MemoryProviderResolvedAuth, botKey?: string): HindsightHttpClient {
    return this.clientForAdminAuth(auth, botKey ?? resolveAuthBotKey(this.botConfig.botKey, auth))
  }

  private effectiveBotConfig(auth?: {
    botConfig?: MemoryProviderConfigRecord
  }): MemoryProviderConfigRecord {
    return { ...this.botConfig, ...auth?.botConfig }
  }

  private effectiveBankId(
    botId: string,
    auth?: { botConfig?: MemoryProviderConfigRecord }
  ): string {
    return resolveEffectiveBankId(botId, this.effectiveBotConfig(auth))
  }

  private templateOptions(auth?: MemoryProviderResolvedAuth) {
    return {
      syncTemplate: (auth?.botConfig ?? this.botConfig).syncCodingTemplate === true,
      extractionMode: auth?.adminConfig?.extractionMode ?? this.defaultAdminConfig.extractionMode
    }
  }

  private assertScopeAccess(
    bankId: string,
    action: 'read' | 'write',
    auth?: MemoryProviderResolvedAuth,
    expectedBotId?: string
  ): string | undefined {
    return assertBotBankAccess({
      relayGuard: this.relayGuard,
      token: resolveAuthBotKey(this.botConfig.botKey, auth),
      bankId,
      action,
      expectedBotId
    })
  }

  async describeScopes(
    ctx: MemoryScopeContext,
    auth?: MemoryProviderResolvedAuth
  ): Promise<MemoryScopeBinding[]> {
    const chat = resolveChatIsolation(ctx)
    if (chat.kind !== 'baseline') {
      const tag = chat.kind === 'fail-closed' ? 'none' : chat.isolationTag
      return [
        {
          id: 'session-scratch',
          label: 'Chat Session Scratch',
          permission:
            chat.kind === 'fail-closed' ? 'none' : chat.canWrite ? 'rw' : 'ro',
          location: `Restricted chat scope (tags: ${tag})`,
          description:
            'Restricted chat isolation scope. Owner private and project memory are not accessible.'
        }
      ]
    }
    return buildHindsightScopes(ctx, this.effectiveBotConfig(auth))
  }

  async getStatus(
    ctxOrInput?: Partial<MemoryScopeContext> | MemoryProviderStatusInput
  ): Promise<MemoryProviderStatus> {
    const { ctx, auth } = unpackStatusInput(ctxOrInput)
    return readProviderStatus(
      this.clientForAdminAuth(auth),
      ctx,
      this.degradedState,
      this.effectiveBotConfig(auth)
    )
  }

  async listFieldOptions(
    input: MemoryProviderListFieldOptionsInput
  ): Promise<MemoryProviderConfigFieldOption[]> {
    if (input.fieldKey !== 'memoryBankId') {
      return []
    }
    return listBankFieldOptions(
      this.clientForAdminAuth({
        adminConfig: input.adminConfig,
        adminSecrets: input.adminSecrets
      })
    )
  }

  async beforeTurn(
    input: MemoryBeforeTurnInput & {
      auth?: MemoryProviderResolvedAuth
      timeoutMs?: number
    }
  ): Promise<MemoryRecallResult | null> {
    const chat = resolveChatIsolation(input.ctx)
    if (chat.kind === 'fail-closed' || (chat.kind !== 'baseline' && !chat.canRead)) {
      this.degradedState = { degraded: false }
      return null
    }
    const mode = resolveInjectMode(
      input.mode,
      input.auth?.botConfig?.autoInjectMode,
      this.botConfig.autoInjectMode
    )
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey =
      mode !== 'off' && mode !== 'manual' && input.userText.trim()
        ? this.assertScopeAccess(bankId, 'read', input.auth, input.ctx.botId)
        : resolveAuthBotKey(this.botConfig.botKey, input.auth)
    const timeoutMs =
      input.timeoutMs ??
      parseTimeoutMs(input.auth?.adminConfig?.reflectTimeoutMs, this.defaultReflectTimeoutMs)
    const client = this.clientForCall(input.auth, botKey)

    const outcome = await runBeforeTurnFallbackChain({
      client,
      bankId,
      filter: buildReadFilter(input.ctx),
      userText: input.userText,
      mode,
      timeoutMs,
      defaultTimeoutMs: timeoutMs
    })
    this.degradedState = outcome.degradedState
    return formatBeforeTurnRecallResult(bankId, outcome)
  }

  async afterTurn(input: HindsightAfterTurnInput): Promise<void> {
    const chat = resolveChatIsolation(input.ctx)
    if (chat.kind === 'fail-closed' || (chat.kind !== 'baseline' && !chat.canWrite)) {
      return
    }
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey = this.assertScopeAccess(bankId, 'write', input.auth, input.ctx.botId)
    await this.outbox.stageAndFlush(
      this.clientForCall(input.auth, botKey),
      bankId,
      input,
      chat.kind === 'baseline' ? this.templateOptions(input.auth) : {}
    )
  }

  async flushOutbox(input: {
    ctx: Pick<MemoryScopeContext, 'botId'>
    auth?: MemoryProviderResolvedAuth
  }): Promise<void> {
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey = this.assertScopeAccess(bankId, 'write', input.auth, input.ctx.botId)
    const options = this.templateOptions(input.auth)
    await this.outbox.flushPending(
      this.clientForCall(input.auth, botKey),
      bankId,
      input.ctx.botId,
      options.extractionMode,
      options.syncTemplate
    )
  }

  async recall(
    input: MemoryRecallInput & {
      auth?: MemoryProviderResolvedAuth
      tags?: string[]
      types?: ('world' | 'experience' | 'observation')[]
      timeoutMs?: number
    }
  ): Promise<MemoryRecallResult> {
    const chat = resolveChatIsolation(input.ctx)
    if (chat.kind === 'fail-closed' || (chat.kind !== 'baseline' && !chat.canRead)) {
      return { items: [] }
    }
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey = this.assertScopeAccess(bankId, 'read', input.auth, input.ctx.botId)
    const client = this.clientForCall(input.auth, botKey)
    const filter: MemoryReadFilter =
      chat.kind === 'baseline' && input.tags
        ? { tags: input.tags, tags_match: 'any', dev: false }
        : buildReadFilter(input.ctx)
    const basePayload = {
      query: input.query,
      max_tokens: 2048,
      ...(input.types ? { types: input.types } : {})
    }
    let res
    try {
      res = await client.recall(
        bankId,
        { ...basePayload, ...readFilterPayload(filter) },
        { timeoutMs: input.timeoutMs }
      )
    } catch (err) {
      if (filter.tag_groups && isTagGroupsUnsupportedError(err)) {
        res = await client.recall(
          bankId,
          { ...basePayload, ...readFilterFallbackPayload(filter) },
          { timeoutMs: input.timeoutMs }
        )
      } else {
        throw err
      }
    }
    const visibleResults = filterVisibleByTags(res.results ?? [], filter)
    return buildRecallResult(bankId, visibleResults, input.maxItems, input.maxChars)
  }

  async write(
    input: MemoryWriteInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryWriteResult> {
    const chat = resolveChatIsolation(input.ctx)
    if (chat.kind === 'fail-closed') {
      throw new ChatIsolationError(
        'Memory write is not permitted for this chat context (fail-closed isolation)'
      )
    }
    if (chat.kind !== 'baseline' && !chat.canWrite) {
      throw new ChatIsolationError(
        'Memory write is not permitted: sessionScratch only allows read access'
      )
    }
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey = this.assertScopeAccess(bankId, 'write', input.auth, input.ctx.botId)
    const client = this.clientForCall(input.auth, botKey)
    const options = chat.kind === 'baseline' ? this.templateOptions(input.auth) : {}
    await client.ensureMemoryBank(bankId, `Orca Bot ${input.ctx.botId}`, options)
    const { documentId, uri, payload } = buildWriteRetain(bankId, input, {
      providerId: this.providerId,
      ...options
    })
    await client.retain(bankId, payload)
    return { ok: true, id: documentId, uri }
  }

  async forget(
    input: MemoryForgetInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryForgetResult> {
    const chat = resolveChatIsolation(input.ctx)
    if (chat.kind !== 'baseline') {
      throw new ChatIsolationError('Memory forget is not permitted in restricted chat contexts')
    }
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey = this.assertScopeAccess(bankId, 'write', input.auth, input.ctx.botId)
    return forgetMemories(
      this.clientForCall(input.auth, botKey),
      input,
      this.effectiveBotConfig(input.auth)
    )
  }

  async browse(
    input: MemoryBrowseInput & { auth?: MemoryProviderResolvedAuth }
  ): Promise<MemoryBrowseResult> {
    const chat = resolveChatIsolation(input.ctx)
    if (chat.kind !== 'baseline') {
      throw new ChatIsolationError('Memory browse is not permitted in restricted chat contexts')
    }
    const bankId = this.effectiveBankId(input.ctx.botId, input.auth)
    const botKey = this.assertScopeAccess(bankId, 'read', input.auth, input.ctx.botId)
    return browseBank(
      this.clientForCall(input.auth, botKey),
      input,
      this.effectiveBotConfig(input.auth)
    )
  }

  async provisionBotKey(
    input: MemoryProviderProvisionBotKeyInput
  ): Promise<MemoryProviderProvisionBotKeyResult> {
    return provisionBotBankKey({
      input,
      fallbackBotConfig: this.botConfig,
      client: this.clientForAdminAuth({
        adminConfig: input.adminConfig,
        adminSecrets: input.adminSecrets
      }),
      sharedKnowledge: this.sharedKnowledge,
      relayGuard: this.relayGuard
    })
  }

  async getSessionMcpConfig(
    ctx: MemoryScopeContext,
    auth?: MemoryProviderResolvedAuth
  ): Promise<MemorySessionMcpConfig | null> {
    const chat = resolveChatIsolation(ctx)
    if (this.experienceMcpServer) {
      await this.experienceMcpServer.start()
      const credential = this.experienceMcpServer.issueSessionCredential(ctx.sessionId, {
        botId: ctx.botId,
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        ...(ctx.dispatchId ? { dispatchId: ctx.dispatchId } : {})
      })
      return {
        name: 'memory-hindsight',
        transport: 'http',
        url: this.experienceMcpServer.url,
        headers: { [credential.headerName]: credential.headerValue },
        toolOperations: this.experienceMcpServer.getToolOperations(ctx)
      }
    }
    if (chat.kind !== 'baseline') {
      // Direct upstream MCP cannot enforce chat isolation; refuse to hand out a
      // bypass when the controlled relay server is not configured.
      return null
    }
    const { endpoint, adminToken } = resolveEndpointAndToken(
      this.defaultAdminConfig,
      this.defaultReflectTimeoutMs,
      auth
    )
    return buildHindsightSessionMcpConfig({
      endpoint,
      adminToken,
      botKey: resolveAuthBotKey(this.botConfig.botKey, auth),
      bankId: this.effectiveBankId(ctx.botId, auth)
    })
  }

  async startExperienceMcpServer(): Promise<ExperienceMcpHttpServer | null> {
    if (!this.experienceMcpServer) {
      return null
    }
    await this.experienceMcpServer.start()
    return this.experienceMcpServer
  }

  async closeExperienceMcpServer(): Promise<void> {
    await this.experienceMcpServer?.stop()
  }

  rotateSessionMcpCredential(sessionId: string): RelayCredential | null {
    return this.experienceMcpServer?.rotateSessionCredential(sessionId) ?? null
  }

  revokeSessionMcpCredential(sessionId: string): boolean {
    return this.experienceMcpServer?.revokeSessionCredential(sessionId) ?? false
  }
}
