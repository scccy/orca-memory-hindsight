import { randomBytes } from 'node:crypto'
import type { PluginWorkerOrcaApi } from './contracts/plugin-worker-api.js'
import { BotToolRelayScopeGuard } from './bot-key-relay.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import type {
  ExtractionMode,
  HindsightAdminConfig,
  HindsightBotConfig,
  HindsightInjectMode
} from './memory-provider-spi.js'

const RELAY_SECRET_KEY = 'relaySigningSecret'

let activeProvider: HindsightMemoryProvider | null = null
let registrationDisposable: { dispose(): void } | null = null

function parseExtractionMode(raw: unknown): ExtractionMode {
  return raw === 'verbose' || raw === 'verbatim' || raw === 'chunks' ? raw : 'concise'
}

function parseAutoInjectMode(raw: unknown): HindsightInjectMode {
  return raw === 'pages' || raw === 'recall' || raw === 'off' || raw === 'manual' || raw === 'deep'
    ? raw
    : 'auto'
}

async function readSecretSafe(
  orca: Pick<PluginWorkerOrcaApi, 'secrets'>,
  key: string
): Promise<string | undefined> {
  try {
    const value = await orca.secrets.get(key)
    return typeof value === 'string' && value.trim() ? value : undefined
  } catch {
    return undefined
  }
}

async function readOrCreateRelaySecret(
  orca: Pick<PluginWorkerOrcaApi, 'secrets'>
): Promise<string> {
  const existing = await readSecretSafe(orca, RELAY_SECRET_KEY)
  if (existing) {
    return existing
  }
  const generated = randomBytes(32).toString('hex')
  try {
    await orca.secrets.set(RELAY_SECRET_KEY, generated)
  } catch {
    // Keep generated ephemeral secret in memory if secrets storage is unavailable.
  }
  return generated
}

async function loadAdminConfig(
  orca: Pick<PluginWorkerOrcaApi, 'settings' | 'secrets'>
): Promise<HindsightAdminConfig> {
  const endpointRaw = await orca.settings.get('endpoint').catch(() => undefined)
  const timeoutRaw = await orca.settings.get('reflectTimeoutMs').catch(() => undefined)
  const modeRaw = await orca.settings.get('extractionMode').catch(() => undefined)
  const adminToken = await readSecretSafe(orca, 'adminToken')

  return {
    endpoint:
      typeof endpointRaw === 'string' && endpointRaw.trim()
        ? endpointRaw.trim()
        : 'http://127.0.0.1:8888',
    ...(adminToken ? { adminToken } : {}),
    reflectTimeoutMs:
      typeof timeoutRaw === 'string' || typeof timeoutRaw === 'number'
        ? String(timeoutRaw)
        : '5000',
    extractionMode: parseExtractionMode(modeRaw)
  }
}

async function loadBotConfig(
  orca: Pick<PluginWorkerOrcaApi, 'settings' | 'secrets'>
): Promise<HindsightBotConfig> {
  const botKey = await readSecretSafe(orca, 'botKey')
  const modeRaw = await orca.settings.get('autoInjectMode').catch(() => undefined)
  const bankRaw = await orca.settings.get('memoryBankId').catch(() => undefined)
  const memoryBankId = typeof bankRaw === 'string' && bankRaw.trim() ? bankRaw.trim() : undefined
  return {
    ...(memoryBankId ? { memoryBankId } : {}),
    ...(botKey ? { botKey } : {}),
    autoInjectMode: parseAutoInjectMode(modeRaw)
  }
}

export async function createProviderFromHost(
  orca: Pick<PluginWorkerOrcaApi, 'settings' | 'secrets'> &
    Partial<Pick<PluginWorkerOrcaApi, 'storage'>>
): Promise<HindsightMemoryProvider> {
  const [adminConfig, botConfig, relaySecret] = await Promise.all([
    loadAdminConfig(orca),
    loadBotConfig(orca),
    readOrCreateRelaySecret(orca)
  ])
  return new HindsightMemoryProvider({
    adminConfig,
    botConfig,
    relayGuard: new BotToolRelayScopeGuard(relaySecret),
    ...(orca.storage ? { outboxStorage: orca.storage } : {})
  })
}

export default async function activate(
  orca: PluginWorkerOrcaApi
): Promise<HindsightMemoryProvider> {
  const provider = await createProviderFromHost(orca)
  activeProvider = provider
  registrationDisposable?.dispose()
  registrationDisposable = orca.memoryProviders.register(provider)
  return provider
}

export async function deactivate(): Promise<void> {
  registrationDisposable?.dispose()
  registrationDisposable = null
  activeProvider = null
}

export function getActiveProvider(): HindsightMemoryProvider | null {
  return activeProvider
}
