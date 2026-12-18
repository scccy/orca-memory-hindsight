import { randomBytes } from 'node:crypto'
import type { PluginWorkerOrcaApi } from './contracts/plugin-worker-api.js'
import { BotToolRelayScopeGuard } from './bot-key-relay.js'
import {
  DEFAULT_EXPERIENCE_PROVIDER_ID,
  type ExperienceModeSwitchPolicy
} from './experience-acceptance.js'
import type {
  ExperienceMcpRelayOptions,
  MirrorScopePolicy,
  RelayAuthOptions
} from './experience-mcp-server.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import type {
  ExtractionMode,
  HindsightAdminConfig,
  HindsightBotConfig,
  HindsightInjectMode
} from './memory-provider-spi.js'

const RELAY_SECRET_KEY = 'relaySigningSecret'

export type CreateProviderFromHostOptions = {
  providerId?: string
  relayMcp?: boolean | ExperienceMcpRelayOptions
  modeSwitch?: ExperienceModeSwitchPolicy
}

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

function nonEmptyString(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

function parseBoolean(raw: unknown): boolean | undefined {
  if (typeof raw === 'boolean') {
    return raw
  }
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
      return true
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
      return false
    }
  }
  return undefined
}

async function readSetting(
  orca: Pick<PluginWorkerOrcaApi, 'settings'>,
  key: string
): Promise<unknown> {
  return orca.settings.get(key).catch(() => undefined)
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

async function loadTrustedProviderId(
  orca: Pick<PluginWorkerOrcaApi, 'settings'>,
  override: string | undefined
): Promise<string> {
  const explicit = nonEmptyString(override)
  if (explicit) {
    return explicit
  }
  const configured = nonEmptyString(await readSetting(orca, 'providerId'))
  return configured ?? DEFAULT_EXPERIENCE_PROVIDER_ID
}

function parseStringList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const values = raw
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean)
    return values.length > 0 ? values : undefined
  }
  if (typeof raw !== 'string' || !raw.trim()) {
    return undefined
  }
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        const values = parsed
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim())
          .filter(Boolean)
        return values.length > 0 ? values : undefined
      }
    } catch {
      return undefined
    }
  }
  const values = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return values.length > 0 ? values : undefined
}

async function loadModeSwitchPolicy(
  orca: Pick<PluginWorkerOrcaApi, 'settings'>,
  override: ExperienceModeSwitchPolicy | undefined
): Promise<ExperienceModeSwitchPolicy | undefined> {
  if (override !== undefined) {
    return override
  }
  const allowAllUsers = parseBoolean(await readSetting(orca, 'modeSwitchAllowAllUsers'))
  const allowedUserIds = parseStringList(await readSetting(orca, 'modeSwitchAllowedUserIds'))
  if (allowAllUsers === undefined && allowedUserIds === undefined) {
    return undefined
  }
  return {
    ...(allowAllUsers !== undefined ? { allowAllUsers } : {}),
    ...(allowedUserIds !== undefined ? { allowedUserIds } : {})
  }
}

async function loadRelayMcpOptions(
  orca: Pick<PluginWorkerOrcaApi, 'settings'>,
  override: boolean | ExperienceMcpRelayOptions | undefined
): Promise<boolean | ExperienceMcpRelayOptions> {
  if (override !== undefined) {
    return override
  }
  const enabled = parseBoolean(await readSetting(orca, 'relayMcpEnabled')) ?? true
  if (!enabled) {
    return false
  }
  const host = nonEmptyString(await readSetting(orca, 'relayMcpHost'))
  const portRaw = await readSetting(orca, 'relayMcpPort')
  const port =
    typeof portRaw === 'number' && Number.isInteger(portRaw) && portRaw >= 0
      ? portRaw
      : typeof portRaw === 'string' && /^\d+$/.test(portRaw.trim())
        ? Number(portRaw.trim())
        : undefined
  const path = nonEmptyString(await readSetting(orca, 'relayMcpPath'))
  const headerName = nonEmptyString(await readSetting(orca, 'relayAuthHeader'))
  const schemeRaw = nonEmptyString(await readSetting(orca, 'relayAuthScheme'))
  const scheme = schemeRaw === 'bearer' || schemeRaw === 'raw' ? schemeRaw : undefined
  const bindSessionId = parseBoolean(await readSetting(orca, 'relayBindSessionId'))
  const bindDispatchId = parseBoolean(await readSetting(orca, 'relayBindDispatchId'))
  const scopeHeaderName = nonEmptyString(await readSetting(orca, 'relayScopeHeader'))
  const mirrorPolicyRaw = nonEmptyString(await readSetting(orca, 'relayMirrorPolicy'))
  const allowSyncRetain = parseBoolean(await readSetting(orca, 'relayAllowSyncRetain'))
  const allowManagementTools = parseBoolean(await readSetting(orca, 'relayAllowManagementTools'))
  const mirrorPolicy: MirrorScopePolicy | undefined =
    mirrorPolicyRaw === 'if-present' || mirrorPolicyRaw === 'require' || mirrorPolicyRaw === 'ignore'
      ? mirrorPolicyRaw
      : undefined
  const relayAuth: RelayAuthOptions = {
    ...(headerName ? { headerName } : {}),
    ...(scheme ? { scheme } : {}),
    ...(bindSessionId !== undefined ? { bindSessionId } : {}),
    ...(bindDispatchId !== undefined ? { bindDispatchId } : {})
  }
  const options: ExperienceMcpRelayOptions = {
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(path ? { path } : {}),
    ...(Object.keys(relayAuth).length > 0 ? { relayAuth } : {}),
    ...(allowSyncRetain !== undefined ? { allowSyncRetain } : {}),
    ...(allowManagementTools !== undefined ? { allowManagementTools } : {}),
    ...(scopeHeaderName || mirrorPolicy
      ? {
          scopeHeaders: {
            ...(scopeHeaderName ? { headerName: scopeHeaderName } : {}),
            ...(mirrorPolicy ? { mirrorPolicy } : {})
          }
        }
      : {})
  }
  return options
}

export async function createProviderFromHost(
  orca: Pick<PluginWorkerOrcaApi, 'settings' | 'secrets'> &
    Partial<Pick<PluginWorkerOrcaApi, 'storage'>>,
  options: CreateProviderFromHostOptions = {}
): Promise<HindsightMemoryProvider> {
  const [adminConfig, botConfig, relaySecret, providerId, relayMcp, modeSwitch] = await Promise.all([
    loadAdminConfig(orca),
    loadBotConfig(orca),
    readOrCreateRelaySecret(orca),
    loadTrustedProviderId(orca, options.providerId),
    loadRelayMcpOptions(orca, options.relayMcp),
    loadModeSwitchPolicy(orca, options.modeSwitch)
  ])
  return new HindsightMemoryProvider({
    adminConfig,
    botConfig,
    providerId,
    relayMcp,
    ...(modeSwitch !== undefined ? { modeSwitch } : {}),
    relayGuard: new BotToolRelayScopeGuard(relaySecret),
    ...(orca.storage ? { outboxStorage: orca.storage } : {})
  })
}

export default async function activate(
  orca: PluginWorkerOrcaApi
): Promise<HindsightMemoryProvider> {
  const previous = activeProvider
  const provider = await createProviderFromHost(orca)
  await provider.startExperienceMcpServer()
  registrationDisposable?.dispose()
  registrationDisposable = null
  if (previous && previous !== provider) {
    await previous.closeExperienceMcpServer()
  }
  activeProvider = provider
  registrationDisposable = orca.memoryProviders.register(provider)
  return provider
}

export async function deactivate(): Promise<void> {
  registrationDisposable?.dispose()
  registrationDisposable = null
  const provider = activeProvider
  activeProvider = null
  await provider?.closeExperienceMcpServer()
}

export function getActiveProvider(): HindsightMemoryProvider | null {
  return activeProvider
}
