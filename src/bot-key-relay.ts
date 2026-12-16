import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { BotScopeViolationError } from './hindsight-types.js'
import type { BotKeyClaims, ProvisionBotKeyResult } from './memory-provider-spi.js'

const TOKEN_PREFIX = 'orca_hs_bot_v1.'

function encodeBase64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function decodeBase64Url(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseBotKeyClaims(raw: unknown): BotKeyClaims {
  if (!isRecord(raw)) {
    throw new BotScopeViolationError('unknown', '*', 'read', 'Invalid bot key claims object')
  }
  if (
    raw.version !== 1 ||
    typeof raw.botId !== 'string' ||
    typeof raw.memoryBankId !== 'string' ||
    !Array.isArray(raw.linkedKBIds) ||
    !isRecord(raw.permissions) ||
    typeof raw.issuedAt !== 'string'
  ) {
    throw new BotScopeViolationError('unknown', '*', 'read', 'Incomplete bot key claims')
  }
  const permissions: Record<string, 'rw' | 'ro'> = {}
  for (const [key, value] of Object.entries(raw.permissions)) {
    if (value !== 'rw' && value !== 'ro') {
      throw new BotScopeViolationError(raw.botId, key, 'read', 'Invalid claim permission')
    }
    permissions[key] = value
  }
  return {
    version: 1,
    botId: raw.botId,
    memoryBankId: raw.memoryBankId,
    linkedKBIds: raw.linkedKBIds.filter((x): x is string => typeof x === 'string'),
    permissions,
    issuedAt: raw.issuedAt
  }
}

export class BotToolRelayScopeGuard {
  private readonly signingSecret: string

  constructor(signingSecret?: string) {
    this.signingSecret = signingSecret ?? randomBytes(32).toString('hex')
  }

  provisionBotKey(
    botId: string,
    memoryBankId: string,
    linkedKBIds: string[]
  ): ProvisionBotKeyResult {
    const permissions: Record<string, 'rw' | 'ro'> = {
      [memoryBankId]: 'rw'
    }
    for (const kbId of linkedKBIds) {
      permissions[kbId] = 'ro'
    }
    const claims: BotKeyClaims = {
      version: 1,
      botId,
      memoryBankId,
      linkedKBIds: [...new Set(linkedKBIds)],
      permissions,
      issuedAt: new Date().toISOString()
    }
    const payload = encodeBase64Url(JSON.stringify(claims))
    const sig = createHmac('sha256', this.signingSecret).update(payload).digest('base64url')
    return {
      token: `${TOKEN_PREFIX}${payload}.${sig}`,
      claims
    }
  }

  verifyBotKey(token: string): BotKeyClaims {
    if (!token.startsWith(TOKEN_PREFIX)) {
      throw new BotScopeViolationError('unknown', '*', 'read', 'Malformed bot key prefix')
    }
    const rest = token.slice(TOKEN_PREFIX.length)
    const dot = rest.indexOf('.')
    if (dot <= 0) {
      throw new BotScopeViolationError('unknown', '*', 'read', 'Malformed bot key signature')
    }
    const payload = rest.slice(0, dot)
    const providedSig = rest.slice(dot + 1)
    const expectedSig = createHmac('sha256', this.signingSecret).update(payload).digest('base64url')
    const a = Buffer.from(providedSig, 'utf8')
    const b = Buffer.from(expectedSig, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new BotScopeViolationError('unknown', '*', 'read', 'Invalid bot key signature')
    }
    return parseBotKeyClaims(JSON.parse(decodeBase64Url(payload)))
  }

  authorizeBankRequest(
    tokenOrClaims: string | BotKeyClaims,
    targetBankId: string,
    action: 'read' | 'write',
    expectedBotId?: string
  ): BotKeyClaims {
    const claims =
      typeof tokenOrClaims === 'string' ? this.verifyBotKey(tokenOrClaims) : tokenOrClaims
    if (expectedBotId && claims.botId !== expectedBotId) {
      throw new BotScopeViolationError(
        claims.botId,
        targetBankId,
        action,
        `botId "${expectedBotId}" is outside bot scope (${claims.botId})`
      )
    }
    const granted = claims.permissions[targetBankId]
    if (!granted) {
      throw new BotScopeViolationError(
        claims.botId,
        targetBankId,
        action,
        `bankId "${targetBankId}" is outside bot scope (${claims.memoryBankId})`
      )
    }
    if (action === 'write' && granted !== 'rw') {
      throw new BotScopeViolationError(
        claims.botId,
        targetBankId,
        action,
        `target "${targetBankId}" is mounted read-only (permission="${granted}")`
      )
    }
    return claims
  }
}
