import type { BotToolRelayScopeGuard } from './bot-key-relay.js'
import type { HindsightHttpClient } from './hindsight-client.js'
import { HindsightUnsupportedCapabilityError } from './hindsight-types.js'
import type {
  MemoryProviderConfigFieldOption,
  MemoryProviderConfigRecord,
  MemoryProviderProvisionBotKeyInput,
  MemoryProviderProvisionBotKeyResult,
  MemoryRecallResult,
  MemorySessionMcpConfig
} from './memory-provider-spi.js'
import type { HindsightSharedKnowledge } from './shared-knowledge.js'
import type { TurnInjectionOutcome } from './turn-injection.js'

export function projectKnowledgeBankId(projectKey: string): string {
  return `kb::proj::${projectKey}`
}

export function botMemoryBankId(botId: string): string {
  return `orca::bot::${botId}`
}

export function projectKeyFromKbId(kbId: string): string {
  return kbId.startsWith('kb::proj::') ? kbId.slice('kb::proj::'.length) : kbId
}

export function botIdFromBankId(bankId: string): string | null {
  return bankId.startsWith('orca::bot::') ? bankId.slice('orca::bot::'.length) : null
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return true
    }
  }
  return false
}

export function resolveEffectiveBankId(
  botId: string,
  botConfig?: MemoryProviderConfigRecord
): string {
  const raw = botConfig?.memoryBankId
  if (typeof raw !== 'string') {
    return botMemoryBankId(botId)
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return botMemoryBankId(botId)
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('*') ||
    hasControlChar(trimmed)
  ) {
    throw new Error(
      `Invalid Hindsight memoryBankId "${trimmed}": path traversal, wildcards, slashes, and control characters are forbidden`
    )
  }
  return trimmed
}

export function isCustomMemoryBankId(botId: string, bankId: string): boolean {
  return bankId !== botMemoryBankId(botId)
}

export async function listBankFieldOptions(
  client: HindsightHttpClient
): Promise<MemoryProviderConfigFieldOption[]> {
  if (!client.endpoint) {
    return []
  }
  try {
    const banks = await client.listBanks({ timeoutMs: 3_000 })
    const seen = new Set<string>()
    const options: MemoryProviderConfigFieldOption[] = []
    for (const bank of banks) {
      const bankId = typeof bank.bank_id === 'string' ? bank.bank_id.trim() : ''
      if (!bankId || seen.has(bankId)) {
        continue
      }
      seen.add(bankId)
      const name = typeof bank.name === 'string' ? bank.name.trim() : ''
      options.push({
        value: bankId,
        label: name && name !== bankId ? `${name} (${bankId})` : bankId
      })
    }
    return options
  } catch {
    return []
  }
}

export async function provisionBotBankKey(params: {
  input: MemoryProviderProvisionBotKeyInput
  fallbackBotConfig: MemoryProviderConfigRecord
  client: HindsightHttpClient
  sharedKnowledge: HindsightSharedKnowledge
  relayGuard: BotToolRelayScopeGuard
}): Promise<MemoryProviderProvisionBotKeyResult> {
  const existingConfig: MemoryProviderConfigRecord =
    params.input.existingBotConfig ?? params.fallbackBotConfig
  const bankId = resolveEffectiveBankId(params.input.botId, existingConfig)
  if (params.client.endpoint) {
    try {
      await params.client.ensureMemoryBank(
        bankId,
        `Orca Bot ${params.input.botName || params.input.botId}`,
        {
          syncTemplate: existingConfig.syncCodingTemplate === true,
          extractionMode: params.input.adminConfig?.extractionMode
        }
      )
    } catch (error) {
      console.warn(
        `[hindsight] failed to ensure memory bank ${bankId} while provisioning bot key: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  const linkedKBIds = await params.sharedKnowledge
    .listBotLinkedKBIds(params.input.botId, {
      adminConfig: params.input.adminConfig,
      adminSecrets: params.input.adminSecrets,
      botConfig: existingConfig
    })
    .catch(() => [])
  const { token } = params.relayGuard.provisionBotKey(params.input.botId, bankId, linkedKBIds)
  return {
    botSecrets: { botKey: token },
    botConfig: { ...existingConfig, memoryBankId: bankId }
  }
}

export function assertBotBankAccess(params: {
  relayGuard: BotToolRelayScopeGuard
  token: string | undefined
  bankId: string
  action: 'read' | 'write'
  expectedBotId?: string
}): string | undefined {
  if (params.token) {
    params.relayGuard.authorizeBankRequest(
      params.token,
      params.bankId,
      params.action,
      params.expectedBotId
    )
  }
  return params.token
}

export function buildHindsightSessionMcpConfig(params: {
  endpoint: string
  adminToken?: string
  botKey?: string
  bankId: string
}): MemorySessionMcpConfig | null {
  if (!params.endpoint) {
    return null
  }
  const headers: Record<string, string> = {}
  if (params.adminToken) {
    headers.authorization = `Bearer ${params.adminToken}`
  }
  if (params.botKey) {
    headers['x-orca-bot-key'] = params.botKey
  }
  return {
    name: 'memory-hindsight',
    transport: 'http',
    url: `${params.endpoint.replace(/\/+$/, '')}/mcp/${encodeURIComponent(params.bankId)}/`,
    ...(Object.keys(headers).length > 0 ? { headers } : {})
  }
}

export async function assertClientKnowledgeBanksSupported(
  client: HindsightHttpClient
): Promise<void> {
  const ver = client.cachedVersion ?? (await client.version())
  if (ver.features && ver.features.knowledge_banks === false) {
    throw new HindsightUnsupportedCapabilityError(
      'knowledge_banks',
      'Server advertised features.knowledge_banks=false'
    )
  }
}

export async function readBankLinkedKbIds(
  client: HindsightHttpClient,
  bankId: string
): Promise<string[]> {
  const cfg = await client.getBankConfig(bankId)
  if (!cfg) {
    return []
  }
  const list = cfg.config.knowledge_banks ?? cfg.overrides.knowledge_banks
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []
}

export function formatBeforeTurnRecallResult(
  bankId: string,
  outcome: TurnInjectionOutcome
): MemoryRecallResult | null {
  if (!outcome.result) {
    return null
  }
  return {
    items: [
      {
        content: outcome.result.context,
        scope: bankId,
        metadata: {
          strategyUsed: outcome.result.strategyUsed,
          degraded: outcome.result.degraded,
          fallbackChain: outcome.result.fallbackChain,
          durationMs: outcome.result.durationMs,
          bankId
        }
      }
    ],
    formattedContext: outcome.result.context
  }
}
