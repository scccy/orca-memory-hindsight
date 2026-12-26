import { expect, it } from 'vitest'
import activate, { deactivate, type Provider } from '../upstream/main.js'
import { MockHindsightServer } from './__fixtures__/mock-hindsight-server.js'

it('keeps upstream Home Chat documents private and idempotent across redelivery', async () => {
  const server = new MockHindsightServer()
  const endpoint = await server.start()
  const signal = new AbortController().signal
  const owner = { botId: 'alpha', text: 'private sample note' }
  const bank = 'orca::bot::alpha'
  server.seedDocument(bank, {
    documentId: 'draft',
    content: 'unpublished sample note',
    tags: ['scope:private', 'wip']
  })
  let provider!: Provider
  try {
    activate({
      settings: { get: async () => endpoint },
      secrets: { get: async () => null },
      memoryProviders: {
        register(value) {
          provider = value
          return { dispose() {} }
        }
      }
    })
    await provider.afterTurn(owner, signal)
    await provider.afterTurn(owner, signal)
    const query = { botId: 'alpha', text: 'sample' }
    expect(await provider.beforeTurn(query, signal)).toBe('private sample note')
    expect(await provider.beforeTurn({ ...query, botId: 'beta' }, signal)).toBeNull()
    const denied = { ...query, chatVisibility: 'non-owner', personalMemoryAllowed: false }
    expect(await provider.beforeTurn(denied, signal)).toBeNull()
    await provider.afterTurn(denied, signal)
    expect(server.banks.get(bank)?.memories.map((item) => item.content)).toEqual([
      'unpublished sample note',
      'private sample note'
    ])
  } finally {
    deactivate()
    await server.stop()
  }
})
