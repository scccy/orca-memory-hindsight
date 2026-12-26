import { createHash } from 'node:crypto'

type Turn = {
  botId: string
  text: string
  chatVisibility?: string
  isSharedChannel?: boolean
  isOwnerRequester?: boolean
  personalMemoryAllowed?: boolean
}

export type Provider = {
  beforeTurn(input: Turn, signal: AbortSignal): Promise<string | null>
  afterTurn(input: Turn, signal: AbortSignal): Promise<void>
}

type Registration = { dispose(): void }
type Host = {
  settings: { get(key: string): Promise<unknown> }
  secrets: { get(key: string): Promise<string | null> }
  memoryProviders: { register(provider: Provider): Registration }
}

let registration: Registration | undefined

function privateTurn(input: Turn): boolean {
  if (!input.botId.trim() || !input.text.trim()) return false
  // #74239 sends only botId and text. A scope-aware host must verify the owner.
  return (
    Object.keys(input).every((key) => key === 'botId' || key === 'text') ||
    (input.chatVisibility === 'private-home' &&
      input.isSharedChannel === false &&
      input.isOwnerRequester === true &&
      input.personalMemoryAllowed === true)
  )
}

function endpointUrl(raw: unknown): string {
  const url = new URL(typeof raw === 'string' ? raw : 'http://127.0.0.1:8888')
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
  ) {
    throw new Error(
      'Use an HTTPS or loopback Hindsight endpoint without credentials or query strings'
    )
  }
  return url.href.replace(/\/+$/, '')
}

async function request(
  orca: Host,
  botId: string,
  action: 'recall' | 'retain',
  body: unknown,
  signal: AbortSignal
) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(action === 'recall' ? 1200 : 4500)])
  deadline.throwIfAborted()
  const [raw, token] = await Promise.all([
    orca.settings.get('endpoint'),
    orca.secrets.get('adminToken')
  ])
  deadline.throwIfAborted()
  const bank = encodeURIComponent(`orca::bot::${botId}`)
  const suffix = action === 'recall' ? '/recall' : ''
  const url = `${endpointUrl(raw)}/v1/default/banks/${bank}/memories${suffix}`
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: deadline,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (action === 'recall' && response.status === 404) return null
    throw new Error(`Hindsight ${action} failed (HTTP ${response.status})`)
  }
  const rawBody = await response.text()
  if (!rawBody && action === 'retain') return null
  let data: unknown
  try {
    data = JSON.parse(rawBody)
  } catch {
    throw new Error(`Invalid Hindsight ${action} response`)
  }
  if (!data || typeof data !== 'object' || ('success' in data && data.success === false)) {
    throw new Error(`Hindsight ${action} failed`)
  }
  return data
}

function privateNote(item: unknown): string {
  if (
    !item ||
    typeof item !== 'object' ||
    !('text' in item) ||
    typeof item.text !== 'string' ||
    !('tags' in item) ||
    !Array.isArray(item.tags) ||
    !item.tags.includes('scope:private') ||
    item.tags.some(
      (tag) =>
        typeof tag !== 'string' ||
        tag === 'wip' ||
        tag.startsWith('shared-ch:') ||
        tag.startsWith('nonowner:')
    )
  ) {
    return ''
  }
  return item.text.trim()
}

export default function activate(orca: Host): void {
  registration?.dispose()
  registration = orca.memoryProviders.register({
    async beforeTurn(input, signal) {
      if (!privateTurn(input)) return null
      const data = await request(
        orca,
        input.botId,
        'recall',
        {
          query: input.text,
          budget: 'low',
          max_tokens: 1000,
          tag_groups: [
            { tags: ['scope:private'], match: 'any_strict' },
            { not: { tags: ['wip'], match: 'any_strict' } }
          ]
        },
        signal
      )
      if (!data || !('results' in data) || !Array.isArray(data.results)) return null
      const note = data.results.map(privateNote).filter(Boolean).join('\n')
      return note.slice(0, 4000).replace(/[\uD800-\uDBFF]$/, '') || null
    },
    async afterTurn(input, signal) {
      if (!privateTurn(input)) return
      // The upstream contract has no turn ID. Redelivery of identical text replaces one document.
      const id = createHash('sha256')
        .update(JSON.stringify([input.botId, input.text]))
        .digest('hex')
      await request(
        orca,
        input.botId,
        'retain',
        {
          async: true,
          items: [
            {
              document_id: `orca-home::${id}`,
              update_mode: 'replace',
              content: input.text,
              tags: ['scope:private'],
              observation_scopes: [['scope:private']],
              metadata: { source: 'orca-home', botId: input.botId }
            }
          ]
        },
        signal
      )
    }
  })
}

export function deactivate(): void {
  registration?.dispose()
  registration = undefined
}
