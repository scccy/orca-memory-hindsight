import type { HindsightHttpClient } from './hindsight-client.js'
import {
  createFileOutboxStorage,
  DEFAULT_OUTBOX_STORAGE_KEY,
  parseOutboxSnapshot,
  type HindsightOutboxStorage,
  type PersistedOutboxSnapshot,
  type PersistedPendingTurn
} from './hindsight-outbox-storage.js'
import type { HindsightRetainRequest } from './hindsight-types.js'
import type { MemoryAfterTurnInput, MemoryProviderResolvedAuth } from './memory-provider-spi.js'
import { buildAfterTurnRetain } from './provider-config-auth.js'
import { formatTurnMessages, LocalSessionStagingBuffer } from './session-staging.js'

export type { HindsightOutboxStorage }

export type HindsightAfterTurnInput = MemoryAfterTurnInput & {
  auth?: MemoryProviderResolvedAuth
  flushBuffer?: boolean
}

export type HindsightTurnOutboxOptions = {
  storage?: HindsightOutboxStorage
  filePath?: string
  storageKey?: string
  providerId?: string
}

type PendingTurnEntry = {
  turnId: string
  botId: string
  payload: HindsightRetainRequest
}

type PendingSessionQueue = {
  session: string
  endpoint: string
  bankId: string
  botId: string
  turns: Map<string, PendingTurnEntry>
}

export class HindsightTurnOutbox {
  private readonly staging = new LocalSessionStagingBuffer()
  private readonly pending = new Map<string, PendingSessionQueue>()
  private readonly flushingByBank = new Map<string, Promise<void>>()
  private readonly storage: HindsightOutboxStorage | null
  private readonly storageKey: string
  private readonly providerId?: string
  private loadedPromise: Promise<void> | null = null
  private persistChain: Promise<void> = Promise.resolve()

  constructor(options: HindsightTurnOutboxOptions = {}) {
    this.storage =
      options.storage ?? (options.filePath ? createFileOutboxStorage(options.filePath) : null)
    this.storageKey = options.storageKey ?? DEFAULT_OUTBOX_STORAGE_KEY
    this.providerId = options.providerId
  }

  private async ensureLoaded(): Promise<void> {
    if (!this.storage) {
      return
    }
    if (!this.loadedPromise) {
      this.loadedPromise = (async () => {
        try {
          const snapshot = parseOutboxSnapshot(await this.storage!.get(this.storageKey))
          if (!snapshot) {
            return
          }
          this.staging.restoreSnapshot(snapshot.staging)
          for (const item of snapshot.pending) {
            const queue = this.getOrCreateQueue(
              item.session,
              item.endpoint,
              item.bankId,
              item.botId
            )
            if (!queue.turns.has(item.turnId)) {
              queue.turns.set(item.turnId, {
                turnId: item.turnId,
                botId: item.botId,
                payload: item.payload
              })
            }
          }
        } catch {
          // Unreadable persisted outbox state must not block runtime turns.
        }
      })()
    }
    await this.loadedPromise
  }

  private getOrCreateQueue(
    session: string,
    endpoint: string,
    bankId: string,
    botId: string
  ): PendingSessionQueue {
    const existing = this.pending.get(session)
    if (existing) {
      return existing
    }
    const created: PendingSessionQueue = {
      session,
      endpoint,
      bankId,
      botId,
      turns: new Map()
    }
    this.pending.set(session, created)
    return created
  }

  private buildSnapshot(): PersistedOutboxSnapshot {
    const pending: PersistedPendingTurn[] = []
    for (const queue of this.pending.values()) {
      for (const entry of queue.turns.values()) {
        pending.push({
          session: queue.session,
          endpoint: queue.endpoint,
          bankId: queue.bankId,
          botId: entry.botId,
          turnId: entry.turnId,
          payload: entry.payload
        })
      }
    }
    return {
      version: 1,
      pending,
      staging: this.staging.exportSnapshot()
    }
  }

  private persist(): Promise<void> {
    if (!this.storage) {
      return Promise.resolve()
    }
    const write = async (): Promise<void> => {
      try {
        const snapshot = this.buildSnapshot()
        if (snapshot.pending.length === 0 && snapshot.staging.length === 0) {
          await (this.storage!.delete
            ? this.storage!.delete(this.storageKey)
            : this.storage!.set(this.storageKey, snapshot))
          return
        }
        await this.storage!.set(this.storageKey, snapshot)
      } catch {
        // Keep in-memory outbox intact if backing storage rejects a write.
      }
    }
    this.persistChain = this.persistChain.then(write, write)
    return this.persistChain
  }

  private pendingQueuesForBank(endpoint: string, bankId: string): PendingSessionQueue[] {
    const queues: PendingSessionQueue[] = []
    for (const queue of this.pending.values()) {
      if (queue.endpoint === endpoint && queue.bankId === bankId && queue.turns.size > 0) {
        queues.push(queue)
      }
    }
    return queues
  }

  async flushPending(
    client: HindsightHttpClient,
    bankId: string,
    fallbackBotId?: string,
    extractionMode?: unknown,
    syncTemplate = false
  ): Promise<void> {
    await this.ensureLoaded()
    const bankKey = JSON.stringify([client.endpoint, bankId])
    if (this.pendingQueuesForBank(client.endpoint, bankId).length === 0) {
      return
    }
    const inFlight = this.flushingByBank.get(bankKey)
    if (inFlight) {
      await inFlight
      if (this.pendingQueuesForBank(client.endpoint, bankId).length === 0) {
        return
      }
    }
    let run: Promise<void> | undefined
    run = (async () => {
      try {
        while (true) {
          const queues = this.pendingQueuesForBank(client.endpoint, bankId)
          if (queues.length === 0) {
            break
          }
          const botLabel = queues[0].botId || fallbackBotId || bankId
          await client.ensureMemoryBank(bankId, `Orca Bot ${botLabel}`, {
            extractionMode,
            syncTemplate
          })
          for (const queue of queues) {
            for (const [turnId, entry] of queue.turns) {
              await client.retain(bankId, entry.payload)
              queue.turns.delete(turnId)
              if (queue.turns.size === 0) {
                this.pending.delete(queue.session)
              }
              await this.persist()
            }
          }
        }
      } finally {
        if (this.flushingByBank.get(bankKey) === run) {
          this.flushingByBank.delete(bankKey)
        }
      }
    })()
    this.flushingByBank.set(bankKey, run)
    await run
  }

  async stageAndFlush(
    client: HindsightHttpClient,
    bankId: string,
    input: HindsightAfterTurnInput,
    options: { extractionMode?: unknown; syncTemplate?: boolean } = {}
  ): Promise<void> {
    await this.ensureLoaded()
    const session = JSON.stringify([
      client.endpoint,
      bankId,
      input.ctx.projectKey,
      input.ctx.sessionId
    ])
    const stage = { botId: input.ctx.botId, sessionId: JSON.stringify([session, input.turnId]) }
    const shouldFlush =
      input.flushBuffer === true || (input.flushBuffer !== false && input.outcome !== 'in_progress')
    if (!shouldFlush) {
      this.staging.append(stage, input.messages)
      await this.persist()
      return
    }

    // Move completed turns into an outbox before any I/O. A retry reuses the original
    // operation_id and messages instead of appending the final delta a second time.
    const existingQueue = this.pending.get(session)
    if (!existingQueue?.turns.has(input.turnId)) {
      this.staging.append(stage, input.messages)
      const content = formatTurnMessages(this.staging.drain(stage))
      if (content) {
        const queue = this.getOrCreateQueue(session, client.endpoint, bankId, input.ctx.botId)
        queue.turns.set(input.turnId, {
          turnId: input.turnId,
          botId: input.ctx.botId,
          payload: buildAfterTurnRetain(input, content, {
            bankId,
            providerId: this.providerId,
            syncTemplate: options.syncTemplate
          })
        })
      }
      await this.persist()
    }
    await this.flushPending(
      client,
      bankId,
      input.ctx.botId,
      options.extractionMode ?? input.auth?.adminConfig?.extractionMode,
      options.syncTemplate
    )
  }
}
