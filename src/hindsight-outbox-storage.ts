import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { HindsightMemoryItemInput, HindsightRetainRequest } from './hindsight-types.js'
import type { MemoryTurnMessage } from './memory-provider-spi.js'

export const DEFAULT_OUTBOX_STORAGE_KEY = 'hindsight.turnOutbox.v1'

export type HindsightOutboxStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete?(key: string): Promise<void>
}

export type PersistedPendingTurn = {
  session: string
  endpoint: string
  bankId: string
  botId: string
  turnId: string
  payload: HindsightRetainRequest
}

export type PersistedStagingEntry = {
  key: string
  messages: MemoryTurnMessage[]
}

export type PersistedOutboxSnapshot = {
  version: 1
  pending: PersistedPendingTurn[]
  staging: PersistedStagingEntry[]
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTurnMessage(value: unknown): value is MemoryTurnMessage {
  return (
    isRecord(value) &&
    (value.role === 'user' || value.role === 'assistant' || value.role === 'system') &&
    typeof value.text === 'string'
  )
}

function isMemoryItemInput(value: unknown): value is HindsightMemoryItemInput {
  return isRecord(value) && typeof value.content === 'string'
}

function parseRetainRequest(value: unknown): HindsightRetainRequest | null {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    return null
  }
  const items = value.items.filter(isMemoryItemInput)
  if (items.length !== value.items.length) {
    return null
  }
  return {
    items,
    ...(typeof value.async === 'boolean' ? { async: value.async } : {}),
    ...(typeof value.operation_id === 'string' ? { operation_id: value.operation_id } : {})
  }
}

export function createFileOutboxStorage(filePath: string): HindsightOutboxStorage {
  return {
    get: async () => {
      try {
        return JSON.parse(await readFile(filePath, 'utf8'))
      } catch {
        return null
      }
    },
    set: async (_key, value) => {
      await mkdir(dirname(filePath), { recursive: true })
      const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`
      await writeFile(tmp, JSON.stringify(value), 'utf8')
      await rename(tmp, filePath)
    },
    delete: async () => {
      await rm(filePath, { force: true })
    }
  }
}

export function createMemoryOutboxStorage(
  seed?: Record<string, unknown>
): HindsightOutboxStorage {
  const values = new Map<string, unknown>(Object.entries(seed ?? {}))
  return {
    get: async (key) => {
      const value = values.get(key)
      return value === undefined ? null : structuredClone(value)
    },
    set: async (key, value) => {
      values.set(key, structuredClone(value))
    },
    delete: async (key) => {
      values.delete(key)
    }
  }
}

export function parseOutboxSnapshot(raw: unknown): PersistedOutboxSnapshot | null {
  if (!isRecord(raw) || raw.version !== 1) {
    return null
  }
  const staging: PersistedStagingEntry[] = []
  if (Array.isArray(raw.staging)) {
    for (const item of raw.staging) {
      if (isRecord(item) && typeof item.key === 'string' && Array.isArray(item.messages)) {
        const messages = item.messages.filter(isTurnMessage)
        if (messages.length > 0) {
          staging.push({ key: item.key, messages })
        }
      }
    }
  }
  const pending: PersistedPendingTurn[] = []
  if (Array.isArray(raw.pending)) {
    for (const item of raw.pending) {
      if (
        !isRecord(item) ||
        typeof item.session !== 'string' ||
        typeof item.endpoint !== 'string' ||
        typeof item.bankId !== 'string' ||
        typeof item.botId !== 'string' ||
        typeof item.turnId !== 'string'
      ) {
        continue
      }
      const payload = parseRetainRequest(item.payload)
      if (!payload) {
        continue
      }
      pending.push({
        session: item.session,
        endpoint: item.endpoint,
        bankId: item.bankId,
        botId: item.botId,
        turnId: item.turnId,
        payload
      })
    }
  }
  return { version: 1, pending, staging }
}
