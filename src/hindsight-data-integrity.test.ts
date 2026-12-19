import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createPluginWorkerApiTables,
  createPluginWorkerOrcaApi
} from './testing/plugin-worker-host.js'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'
import { HindsightMemoryProvider } from './hindsight-provider.js'
import type { MemoryScopeContext } from './memory-provider-spi.js'
import { activateWorker } from './index.js'

const ctx: MemoryScopeContext = {
  botId: 'editor',
  botName: 'Editor',
  actorId: 'actor',
  projectKey: 'orca',
  sessionId: 'session',
  lineageRootId: 'session',
  sessionRole: 'bot-chat',
  permissions: { botPrivate: 'rw', botProject: 'rw', projectShared: 'ro', sessionScratch: 'rw' }
}
const bankId = 'orca::bot::editor'

function readRetainSummary(rawBody: unknown): {
  operation_id?: string
  document_id?: string
} {
  const parsed: unknown = JSON.parse(String(rawBody ?? '{}'))
  if (typeof parsed !== 'object' || parsed === null) {
    return {}
  }
  const opId = Object.getOwnPropertyDescriptor(parsed, 'operation_id')?.value
  const items = Object.getOwnPropertyDescriptor(parsed, 'items')?.value
  const firstItem = Array.isArray(items) && items.length > 0 ? items[0] : undefined
  const docId =
    typeof firstItem === 'object' && firstItem !== null
      ? Object.getOwnPropertyDescriptor(firstItem, 'document_id')?.value
      : undefined
  return {
    operation_id: typeof opId === 'string' ? opId : undefined,
    document_id: typeof docId === 'string' ? docId : undefined
  }
}

function readParamString(params: unknown, key: string): string {
  if (typeof params !== 'object' || params === null) {
    return ''
  }
  const value = Object.getOwnPropertyDescriptor(params, key)?.value
  return typeof value === 'string' ? value : ''
}

function readParamValue(params: unknown, key: string): unknown {
  if (typeof params !== 'object' || params === null) {
    return undefined
  }
  return Object.getOwnPropertyDescriptor(params, key)?.value
}

describe('Hindsight data integrity', () => {
  let server: MockHindsightServer
  let endpoint: string
  let provider: HindsightMemoryProvider
  const tempDirs: string[] = []

  beforeEach(async () => {
    server = new MockHindsightServer()
    endpoint = await server.start()
    provider = new HindsightMemoryProvider({ adminConfig: { endpoint } })
  })

  afterEach(async () => {
    await server.stop()
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('rejects cross-bank URIs and wildcards, and never deletes semantic matches', async () => {
    const note = await provider.write({ ctx, content: 'keep this note' })
    const other = `hindsight://orca%3A%3Abot%3A%3Aother/${encodeURIComponent(note.id!)}`
    await expect(provider.forget({ ctx, queryOrUri: other })).rejects.toThrow('current memory bank')
    await expect(provider.write({ ctx, uri: other, content: 'wrong' })).rejects.toThrow(
      'current memory bank'
    )
    await expect(provider.forget({ ctx, queryOrUri: '*' })).rejects.toThrow('exact')
    for (const queryOrUri of ['keep this', 'note::missing']) {
      await expect(provider.forget({ ctx, queryOrUri })).resolves.toEqual({
        ok: true,
        removedCount: 0
      })
    }
    expect(server.requests.some((r) => r.method === 'DELETE' || r.path.endsWith('/recall'))).toBe(
      false
    )
    await expect(provider.forget({ ctx, queryOrUri: note.uri! })).resolves.toEqual({
      ok: true,
      removedCount: 1
    })
    expect(server.banks.get(bankId)?.memories).toHaveLength(0)
  })

  it('checks the next page before deleting an exact ID', async () => {
    const note = await provider.write({ ctx, content: 'late page' })
    const docs = vi.spyOn(provider.client, 'listDocuments')
    docs.mockResolvedValueOnce({ items: [{ id: 'other' }], total: 2 })
    docs.mockResolvedValueOnce({ items: [{ id: note.id! }], total: 2 })
    await expect(provider.forget({ ctx, queryOrUri: note.id! })).resolves.toEqual({
      ok: true,
      removedCount: 1
    })
    expect(docs).toHaveBeenLastCalledWith(bankId, { limit: 100, offset: 1 })
  })

  it('keeps separate notes and non-ASCII corrections independently addressable', async () => {
    const first = await provider.write({ ctx, title: '接口规范', content: 'first' })
    const second = await provider.write({ ctx, title: '部署说明', content: 'second' })
    expect(first.id).not.toEqual(second.id)
    const correction = await provider.write({ ctx, content: 'Correction: 接口规范: first version' })
    const other = await provider.write({ ctx, content: 'Correction: 部署说明: independent' })
    const update = await provider.write({ ctx, content: 'Correction: 接口规范: revised' })
    expect(correction.id).not.toEqual(other.id)
    expect(update.id).toEqual(correction.id)
    expect(server.banks.get(bankId)?.memories).toHaveLength(4)
  })

  it('retries a failed retain with the same payload and no lost or duplicate deltas', async () => {
    const attempts: unknown[] = []
    provider = new HindsightMemoryProvider({
      adminConfig: { endpoint },
      fetchImpl: async (url, init) => {
        if (init?.method === 'POST' && String(url).endsWith('/memories')) {
          attempts.push(init.body)
          if (attempts.length === 1) {
            return new Response('not found', { status: 404 })
          }
        }
        return fetch(url, init)
      }
    })
    await provider.afterTurn({
      ctx,
      turnId: '1',
      messages: [{ role: 'user', text: 'first' }],
      outcome: 'in_progress'
    })
    const finish = () =>
      provider.afterTurn({ ctx, turnId: '1', messages: [{ role: 'assistant', text: 'last' }] })
    await expect(finish()).rejects.toMatchObject({ status: 404 })
    await finish()
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toEqual(attempts[1])
    expect(server.banks.get(bankId)?.memories.map((m) => m.content)).toEqual([
      '[user] first\n\n[assistant] last'
    ])
  })

  it('does not acknowledge a failed write or drop the previous turn when a later turn arrives', async () => {
    const retain = vi.spyOn(provider.client, 'retain')
    retain.mockRejectedValueOnce(new Error('offline'))
    await expect(
      provider.afterTurn({ ctx, turnId: 'a', messages: [{ role: 'user', text: 'one' }] })
    ).rejects.toThrow('offline')
    await provider.afterTurn({ ctx, turnId: 'b', messages: [{ role: 'user', text: 'two' }] })
    expect(server.banks.get(bankId)?.memories.map((m) => m.documentId)).toEqual([
      'turn::session::a',
      'turn::session::b'
    ])
  })

  it('ingests unchanged local files again after backend deletion or a backend switch', async () => {
    const kb = provider.sharedKnowledge
    const { kbId } = await kb.ensureProjectKB({ projectKey: 'orca' })
    const sources = [{ documentId: 'README.md', content: 'unchanged' }]
    await kb.ingestDocSources(kbId, sources)
    server.knowledgeBanks.set(kbId, [])
    expect((await kb.ingestDocSources(kbId, sources)).ingestedCount).toBe(1)
    const second = new MockHindsightServer()
    try {
      const auth = { adminConfig: { endpoint: await second.start() } }
      expect(await kb.listLinkedKBs(auth)).toEqual([])
      await kb.ensureProjectKB({ projectKey: 'orca', ...auth })
      expect((await kb.ingestDocSources(kbId, sources, auth)).ingestedCount).toBe(1)
      expect(second.knowledgeBanks.get(kbId)).toHaveLength(1)
    } finally {
      await second.stop()
    }
  })

  it('persists outbox and staged deltas to disk and recovers across provider restarts with original operation_id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orca-hs-outbox-'))
    tempDirs.push(dir)
    const outboxFilePath = join(dir, 'turn-outbox.json')

    const failedPayloads: { operation_id?: string; document_id?: string }[] = []
    let failWrites = true
    const fetchWithOutage: typeof fetch = async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/memories') && failWrites) {
        failedPayloads.push(readRetainSummary(init.body))
        return new Response('unavailable', { status: 503 })
      }
      return fetch(url, init)
    }

    const firstInstance = new HindsightMemoryProvider({
      adminConfig: { endpoint },
      fetchImpl: fetchWithOutage,
      outboxFilePath
    })
    await expect(
      firstInstance.afterTurn({
        ctx,
        turnId: 'turn-fail',
        messages: [{ role: 'user', text: 'remember before crash' }]
      })
    ).rejects.toMatchObject({ status: 503 })
    await firstInstance.afterTurn({
      ctx,
      turnId: 'turn-staged',
      messages: [{ role: 'user', text: 'first half before restart' }],
      outcome: 'in_progress'
    })
    expect(existsSync(outboxFilePath)).toBe(true)
    expect(failedPayloads).toHaveLength(1)
    expect(failedPayloads[0]?.operation_id).toBeTruthy()

    // Restart: new provider instance reads persisted outbox & staging from disk.
    failWrites = false
    const restartedBodies: { operation_id?: string; document_id?: string }[] = []
    const secondInstance = new HindsightMemoryProvider({
      adminConfig: { endpoint },
      outboxFilePath,
      fetchImpl: async (url, init) => {
        if (init?.method === 'POST' && String(url).endsWith('/memories')) {
          restartedBodies.push(readRetainSummary(init.body))
        }
        return fetch(url, init)
      }
    })

    // Complete the staged turn and send a follow-up turn in a different session on the same bank.
    await secondInstance.afterTurn({
      ctx,
      turnId: 'turn-staged',
      messages: [{ role: 'assistant', text: 'second half after restart' }],
      outcome: 'completed'
    })
    await secondInstance.afterTurn({
      ctx: { ...ctx, sessionId: 'session-next' },
      turnId: 'turn-next',
      messages: [{ role: 'user', text: 'new session after restart' }]
    })

    expect(restartedBodies[0]).toEqual({
      operation_id: failedPayloads[0]?.operation_id,
      document_id: 'turn::session::turn-fail'
    })
    expect(server.banks.get(bankId)?.memories.map((m) => [m.documentId, m.content])).toEqual([
      ['turn::session::turn-fail', '[user] remember before crash'],
      [
        'turn::session::turn-staged',
        '[user] first half before restart\n\n[assistant] second half after restart'
      ],
      ['turn::session-next::turn-next', '[user] new session after restart']
    ])
    expect(existsSync(outboxFilePath)).toBe(false)
  })

  it('persists failed worker afterTurn writes via orca.storage across worker restarts', async () => {
    const storageMap = new Map<string, unknown>()
    const secretsMap = new Map<string, string>()

    const makeOrca = () => {
      const tables = createPluginWorkerApiTables()
      const orca = createPluginWorkerOrcaApi({
        tables,
        grantedCapabilities: ['storage:own', 'secrets:own', 'settings:own'],
        log: () => undefined,
        postToPanels: () => undefined,
        hostCall: async (method, params) => {
          if (method === 'settings.get') {
            return { settings: { endpoint, reflectTimeoutMs: '3000', extractionMode: 'concise' } }
          }
          if (method === 'secrets.get') {
            return { value: secretsMap.get(readParamString(params, 'key')) ?? null }
          }
          if (method === 'secrets.set') {
            secretsMap.set(readParamString(params, 'key'), readParamString(params, 'value'))
            return {}
          }
          if (method === 'storage.get') {
            return { value: storageMap.get(readParamString(params, 'key')) ?? null }
          }
          if (method === 'storage.set') {
            storageMap.set(readParamString(params, 'key'), readParamValue(params, 'value'))
            return {}
          }
          if (method === 'storage.delete') {
            storageMap.delete(readParamString(params, 'key'))
            return {}
          }
          return {}
        }
      })
      return { tables, orca }
    }

    let failWrites = true
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/memories') && failWrites) {
        return new Response('unavailable', { status: 503 })
      }
      return originalFetch(url, init)
    })

    try {
      const first = makeOrca()
      await activateWorker(first.orca)
      const workerProvider1 = first.tables.memoryProviders.get('hindsight')!
      await expect(
        workerProvider1.afterTurn!({
          ctx,
          turnId: 'w-1',
          messages: [{ role: 'user', text: 'persisted across worker restart' }]
        })
      ).rejects.toMatchObject({ status: 503 })
      expect(storageMap.size).toBe(1)

      failWrites = false
      const second = makeOrca()
      await activateWorker(second.orca)
      const workerProvider2 = second.tables.memoryProviders.get('hindsight')!
      await workerProvider2.afterTurn!({
        ctx,
        turnId: 'w-2',
        messages: [{ role: 'user', text: 'after worker restart' }]
      })

      expect(server.banks.get(bankId)?.memories.map((m) => m.documentId)).toEqual([
        'turn::session::w-1',
        'turn::session::w-2'
      ])
      expect(storageMap.size).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
