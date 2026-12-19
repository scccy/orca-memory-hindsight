import { createServer, type IncomingMessage, type Server } from 'node:http'
import {
  handleKnowledgeBankRoute,
  handlePagesRoute,
  isRecordValue,
  type StoredKnowledgeDoc
} from './mock-hindsight-kb.js'

type StoredMemory = {
  id: string
  content: string
  context?: string
  documentId: string
  tags: string[]
  metadata: Record<string, string>
  observationScopes?: string[][]
}

type TagMatchMode = 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact'

function tagsMatch(tags: string[], expected: string[], mode: TagMatchMode): boolean {
  switch (mode) {
    case 'all':
      return expected.every((tag) => tags.includes(tag))
    case 'any_strict':
      return tags.length > 0 && tags.some((tag) => expected.includes(tag))
    case 'all_strict':
      return tags.length > 0 && expected.every((tag) => tags.includes(tag))
    case 'exact':
      return (
        tags.length === expected.length && expected.every((tag) => tags.includes(tag))
      )
    case 'any':
    default:
      return tags.length === 0 || tags.some((tag) => expected.includes(tag))
  }
}

function tagClauseMatches(tags: string[], clause: Record<string, unknown>): boolean {
  if (Array.isArray(clause.and)) {
    return clause.and.every((entry) => isRecordValue(entry) && tagClauseMatches(tags, entry))
  }
  if (Array.isArray(clause.or)) {
    return clause.or.some((entry) => isRecordValue(entry) && tagClauseMatches(tags, entry))
  }
  if (isRecordValue(clause.not)) {
    return !tagClauseMatches(tags, clause.not)
  }
  const expected = Array.isArray(clause.tags) ? clause.tags.map(String) : []
  const mode = typeof clause.match === 'string' ? clause.match : 'any'
  return tagsMatch(tags, expected, mode as TagMatchMode)
}

function matchesTagFilter(tags: string[], body: Record<string, unknown> | undefined): boolean {
  if (!body) {
    return true
  }
  if (Array.isArray(body.tag_groups)) {
    return body.tag_groups.every(
      (group) => isRecordValue(group) && tagClauseMatches(tags, group)
    )
  }
  if (Array.isArray(body.tags)) {
    const expected = body.tags.map(String)
    if (expected.length === 0) {
      const mode =
        typeof body.tags_match === 'string' ? body.tags_match : 'any'
      if (mode === 'exact') {
        return tags.length === 0
      }
      return true
    }
    const mode = typeof body.tags_match === 'string' ? body.tags_match : 'any'
    return tagsMatch(tags, expected, mode as TagMatchMode)
  }
  return true
}

const MOCK_HINDSIGHT_MCP_TOOLS = [
  'retain',
  'sync_retain',
  'recall',
  'reflect',
  'list_mental_models',
  'search_mental_models',
  'get_mental_model',
  'create_mental_model',
  'update_mental_model',
  'delete_mental_model',
  'refresh_mental_model',
  'clear_mental_model',
  'list_directives',
  'create_directive',
  'delete_directive',
  'list_memories',
  'get_memory',
  'update_memory',
  'invalidate_memory',
  'list_documents',
  'get_document',
  'delete_document',
  'list_operations',
  'get_operation',
  'cancel_operation',
  'list_tags',
  'get_bank',
  'update_bank',
  'delete_bank',
  'clear_memories',
  'get_page_tree',
  'search_pages',
  'get_page',
  'create_page_folder',
  'create_page',
  'update_page_node',
  'delete_page_node'
] as const

export type MockHindsightBehavior = {
  reflectDelayMs: number
  reflectStatus: number
  pagesStatus: number
  recallStatus: number
  legacyPagesOnly: boolean
  knowledgeBanksEnabled: boolean
  bankConfigApiEnabled: boolean
  bankImportApiEnabled: boolean
  deferAsyncRetain: boolean
  /** Omit text_length/memory_unit_count from document listings (simulates a server that has not reported write progress yet). */
  omitDocumentWriteFields: boolean
  failDocumentTagPatchForDocIds: Set<string>
  /**
   * Simulates a document that is not visible yet: the first PATCH for this
   * document id returns 404 and removes the id from the set.
   */
  documentTagPatchNotFoundOnceForDocIds: Set<string>
  /**
   * Optional restricted upstream MCP catalog. Undefined exposes all 37
   * single-bank Hindsight tools; tests can restrict it to e.g. recall/retain.
   */
  mcpToolsCatalog?: string[]
}

export class MockHindsightServer {
  private server: Server | null = null
  private nextMcpMemoryId = 1
  baseUrl = ''
  readonly behavior: MockHindsightBehavior = {
    reflectDelayMs: 0,
    reflectStatus: 200,
    pagesStatus: 200,
    recallStatus: 200,
    legacyPagesOnly: false,
    knowledgeBanksEnabled: true,
    bankConfigApiEnabled: true,
    bankImportApiEnabled: true,
    deferAsyncRetain: false,
    omitDocumentWriteFields: false,
    failDocumentTagPatchForDocIds: new Set<string>(),
    documentTagPatchNotFoundOnceForDocIds: new Set<string>()
  }

  readonly banks = new Map<
    string,
    {
      name?: string
      knowledgeBanks: string[]
      overrides?: Record<string, unknown>
      memories: StoredMemory[]
      pendingMemories: StoredMemory[]
      pages: { id: string; name: string; description?: string; snippet?: string }[]
    }
  >()

  readonly knowledgeBanks = new Map<string, StoredKnowledgeDoc[]>()
  readonly requests: {
    method: string
    path: string
    body?: unknown
    headers: Record<string, string>
  }[] = []
  readonly mcpRequests: {
    method: string
    path: string
    body?: unknown
    headers: Record<string, string>
  }[] = []

  private ensureBankState(bankId: string) {
    let state = this.banks.get(bankId)
    if (!state) {
      state = {
        name: bankId,
        knowledgeBanks: [],
        overrides: {},
        memories: [],
        pendingMemories: [],
        pages: []
      }
      this.banks.set(bankId, state)
    }
    return state
  }

  seedDocument(
    bankId: string,
    input: {
      documentId: string
      content: string
      tags: string[]
      metadata?: Record<string, string>
      pending?: boolean
    }
  ): void {
    const state = this.ensureBankState(bankId)
    const idNumber = state.memories.length + state.pendingMemories.length + 1
    const memory: StoredMemory = {
      id: `mem-${idNumber}`,
      content: input.content,
      documentId: input.documentId,
      tags: [...input.tags],
      metadata: { ...(input.metadata ?? {}) }
    }
    if (input.pending) {
      state.pendingMemories.push(memory)
    } else {
      state.memories.push(memory)
    }
  }

  completePendingDocument(bankId: string, documentId?: string): number {
    const bank = this.banks.get(bankId)
    if (!bank) {
      return 0
    }
    const completed = bank.pendingMemories.filter(
      (m) => documentId === undefined || m.documentId === documentId
    )
    bank.pendingMemories = bank.pendingMemories.filter(
      (m) => documentId !== undefined && m.documentId !== documentId
    )
    bank.memories.push(...completed)
    return completed.length
  }

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      const bodyText = await this.readBody(req)
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const parsedBody: unknown = bodyText ? JSON.parse(bodyText) : undefined
      const body = isRecordValue(parsedBody) ? parsedBody : undefined
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') {
          headers[key.toLowerCase()] = value
        } else if (Array.isArray(value)) {
          headers[key.toLowerCase()] = value.join(', ')
        }
      }
      if (!url.pathname.startsWith('/mcp/')) {
        this.requests.push({ method: req.method ?? 'GET', path: url.pathname, body, headers })
      }

      const send = (status: number, payload: unknown) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(payload))
      }

      if (url.pathname === '/health') {
        return send(200, { status: 'healthy' })
      }
      if (url.pathname === '/v1/version') {
        return send(200, {
          api_version: '1.3.1',
          features: {
            observations: true,
            knowledge_banks: this.behavior.knowledgeBanksEnabled,
            bank_config_api: this.behavior.bankConfigApiEnabled
          }
        })
      }
      if (url.pathname.startsWith('/v1/default/knowledge-banks')) {
        if (!this.behavior.knowledgeBanksEnabled) {
          return send(404, { detail: 'Not Found' })
        }
        return handleKnowledgeBankRoute(
          this.knowledgeBanks,
          req.method ?? 'GET',
          url.pathname,
          body,
          send
        )
      }
      if (url.pathname === '/v1/default/banks' || url.pathname === '/v1/default/banks/') {
        return send(200, {
          banks: [...this.banks.entries()].map(([bank_id, state]) => ({
            bank_id,
            name: state.name ?? bank_id,
            knowledge_banks: state.knowledgeBanks
          }))
        })
      }
      if (url.pathname.startsWith('/v1/default/banks/')) {
        return this.handleMemoryBank(req.method ?? 'GET', url, body, send)
      }
      if (url.pathname.startsWith('/mcp/')) {
        this.mcpRequests.push({
          method: req.method ?? 'GET',
          path: url.pathname,
          body: bodyWithId(parsedBody),
          headers
        })
        return this.handleMcpRoute(url, parsedBody, send)
      }
      return send(404, { detail: 'Not Found' })
    })

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to resolve mock server address')
    }
    this.baseUrl = `http://127.0.0.1:${addr.port}`
    return this.baseUrl
  }

  async stop(): Promise<void> {
    if (!this.server) {
      return
    }
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()))
    })
    this.server = null
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks).toString('utf8')
  }

  private async handleMemoryBank(
    method: string,
    url: URL,
    body: Record<string, unknown> | undefined,
    send: (status: number, payload: unknown) => void
  ): Promise<void> {
    const parts = url.pathname.slice('/v1/default/banks/'.length).split('/').map(decodeURIComponent)
    const bankId = parts[0]
    const sub = parts.slice(1)

    if (method === 'PUT' && sub.length === 0) {
      const state = this.ensureBankState(bankId)
      if (typeof body?.name === 'string') {
        state.name = body.name
      }
      return send(200, { bank_id: bankId, name: state.name })
    }

    if (sub[0] === 'import' && sub.length === 1 && method === 'POST') {
      if (!this.behavior.bankImportApiEnabled) {
        return send(404, { detail: 'Not Found' })
      }
      const state = this.ensureBankState(bankId)
      const stateOverrides = (state.overrides ??= {})
      const manifestBank = isRecordValue(body?.bank) ? body.bank : {}
      for (const [key, value] of Object.entries(manifestBank)) {
        if (key === 'knowledge_banks' && Array.isArray(value)) {
          state.knowledgeBanks = value.map(String)
          stateOverrides.knowledge_banks = [...state.knowledgeBanks]
          continue
        }
        stateOverrides[key] = value
      }
      return send(200, {
        success: true,
        bank_id: bankId,
        version: typeof body?.version === 'string' ? body.version : '1'
      })
    }

    const bank = this.banks.get(bankId)
    if (!bank) {
      return send(404, { detail: `Bank '${bankId}' not found` })
    }

    if (sub[0] === 'config') {
      if (method === 'GET') {
        const bankOverrides = bank.overrides ?? {}
        const overrides: Record<string, unknown> = {
          ...bankOverrides,
          knowledge_banks: bank.knowledgeBanks
        }
        return send(200, {
          bank_id: bankId,
          config: { ...overrides },
          overrides
        })
      }
      if (method === 'PATCH') {
        if (!this.behavior.bankConfigApiEnabled) {
          return send(404, { detail: 'Not Found' })
        }
        const updates = isRecordValue(body?.updates) ? body.updates : {}
        const bankOverrides = (bank.overrides ??= {})
        for (const [key, value] of Object.entries(updates)) {
          if (key === 'knowledge_banks' && Array.isArray(value)) {
            bank.knowledgeBanks = value.map(String)
            bankOverrides.knowledge_banks = [...bank.knowledgeBanks]
            continue
          }
          bankOverrides[key] = value
        }
        const overrides: Record<string, unknown> = {
          ...bankOverrides,
          knowledge_banks: bank.knowledgeBanks
        }
        return send(200, {
          bank_id: bankId,
          config: { ...overrides },
          overrides
        })
      }
    }

    if (sub[0] === 'memories' && sub.length === 1) {
      if (method === 'POST') {
        const items = Array.isArray(body?.items) ? body.items.filter(isRecordValue) : []
        const defer = Boolean(body?.async) && this.behavior.deferAsyncRetain
        for (const item of items) {
          const docId = String(
            item.document_id ?? `doc-${bank.memories.length + bank.pendingMemories.length + 1}`
          )
          if (item.update_mode === 'replace') {
            bank.memories = bank.memories.filter((m) => m.documentId !== docId)
            bank.pendingMemories = bank.pendingMemories.filter((m) => m.documentId !== docId)
          }
          const metadata: Record<string, string> = {}
          if (isRecordValue(item.metadata)) {
            for (const [k, v] of Object.entries(item.metadata)) {
              metadata[k] = String(v)
            }
          }
          const memory: StoredMemory = {
            id: `mem-${bank.memories.length + bank.pendingMemories.length + 1}`,
            content: String(item.content ?? ''),
            context: typeof item.context === 'string' ? item.context : undefined,
            documentId: docId,
            tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
            metadata,
            ...(Array.isArray(item.observation_scopes)
              ? {
                  observationScopes: item.observation_scopes
                    .filter(Array.isArray)
                    .map((group) => group.map(String))
                }
              : {})
          }
          if (defer) {
            bank.pendingMemories.push(memory)
          } else {
            bank.memories.push(memory)
          }
        }
        return send(200, {
          success: true,
          bank_id: bankId,
          items_count: items.length,
          async: Boolean(body?.async),
          operation_id: String(body?.operation_id ?? 'op-1')
        })
      }
      if (method === 'DELETE') {
        bank.memories = []
        bank.pendingMemories = []
        return send(200, { success: true })
      }
    }

    if (sub[0] === 'memories' && sub[1] === 'recall' && method === 'POST') {
      if (this.behavior.recallStatus !== 200) {
        return send(this.behavior.recallStatus, { detail: 'recall error' })
      }
      const q = String(body?.query ?? '').toLowerCase()
      const isolated = bank.memories.filter((m) => matchesTagFilter(m.tags, body))
      const matched = isolated.filter((m) => !q || m.content.toLowerCase().includes(q))
      const visible = matched.length > 0 ? matched : isolated
      const results = visible.map((m) => ({
        id: m.id,
        text: m.content,
        type: 'experience',
        context: m.context,
        tags: m.tags,
        document_id: m.documentId
      }))
      return send(200, { results })
    }

    if (sub[0] === 'reflect' && method === 'POST') {
      if (this.behavior.reflectDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.behavior.reflectDelayMs))
      }
      if (this.behavior.reflectStatus !== 200) {
        return send(this.behavior.reflectStatus, { detail: 'reflect failed' })
      }
      const filteredMemories = bank.memories.filter((m) => matchesTagFilter(m.tags, body))
      const memLines = filteredMemories.map((m) => m.content)
      const kbLines = bank.knowledgeBanks.flatMap((kbId) =>
        (this.knowledgeBanks.get(kbId) ?? []).map((d) => `[KB:${kbId}] ${d.text}`)
      )
      const combined = [...memLines, ...kbLines]
      return send(200, {
        text: combined.length > 0 ? combined.join('\n') : '',
        based_on: {
          memories: filteredMemories.map((m) => ({
            id: m.id,
            text: m.content,
            tags: m.tags
          }))
        }
      })
    }

    if (sub[0] === 'documents') {
      if (method === 'GET' && sub.length === 1) {
        const seen = new Map<string, { memory: StoredMemory; pending: boolean }>()
        for (const m of bank.pendingMemories) {
          seen.set(m.documentId, { memory: m, pending: true })
        }
        for (const m of bank.memories) {
          seen.set(m.documentId, { memory: m, pending: false })
        }
        const q = (url.searchParams.get('q') ?? '').toLowerCase()
        const limit = Number(url.searchParams.get('limit') ?? '0') || undefined
        const offset = Number(url.searchParams.get('offset') ?? '0') || 0
        const allItems = [...seen.values()]
          .filter(({ memory }) => !q || memory.documentId.toLowerCase().includes(q))
          .map(({ memory, pending }) => ({
            id: memory.documentId,
            bank_id: bankId,
            tags: memory.tags,
            ...(this.behavior.omitDocumentWriteFields
              ? {}
              : {
                  text_length: pending ? 0 : memory.content.length,
                  memory_unit_count: pending ? 0 : 1
                })
          }))
        const items = allItems.slice(offset, limit ? offset + limit : undefined)
        return send(200, { items, total: allItems.length, limit: limit ?? 50, offset })
      }
      if (method === 'PATCH' && sub.length >= 2) {
        const docId = sub.slice(1).join('/')
        if (this.behavior.failDocumentTagPatchForDocIds.has(docId)) {
          return send(500, { detail: 'document patch failed' })
        }
        if (this.behavior.documentTagPatchNotFoundOnceForDocIds.has(docId)) {
          this.behavior.documentTagPatchNotFoundOnceForDocIds.delete(docId)
          return send(404, { detail: `Document '${docId}' not found` })
        }
        const targetMemories = bank.memories.filter((m) => m.documentId === docId)
        const targetPending = bank.pendingMemories.filter((m) => m.documentId === docId)
        if (targetMemories.length === 0 && targetPending.length === 0) {
          return send(404, { detail: `Document '${docId}' not found` })
        }
        const hasReplace = Array.isArray(body?.tags)
        const hasAdd = Array.isArray(body?.add_tags)
        const hasRemove = Array.isArray(body?.remove_tags)
        if (hasReplace && (hasAdd || hasRemove)) {
          return send(422, { detail: 'cannot combine tags with add_tags/remove_tags' })
        }
        const currentTags = [...(targetMemories[0] ?? targetPending[0]).tags]
        let nextTags = currentTags
        if (hasReplace) {
          nextTags = (body!.tags as unknown[]).map(String)
        } else {
          const next = new Set(currentTags)
          if (hasAdd) {
            for (const tag of body!.add_tags as unknown[]) {
              next.add(String(tag))
            }
          }
          if (hasRemove) {
            for (const tag of body!.remove_tags as unknown[]) {
              next.delete(String(tag))
            }
          }
          nextTags = [...next]
        }
        for (const m of [...targetMemories, ...targetPending]) {
          m.tags = [...nextTags]
          if (Array.isArray(body?.observation_scopes)) {
            m.observationScopes = (body!.observation_scopes as unknown[])
              .filter(Array.isArray)
              .map((group) => group.map(String))
          }
        }
        return send(200, {
          success: true,
          document_id: docId,
          tags: nextTags,
          ...(Array.isArray(body?.observation_scopes)
            ? { observation_scopes: body!.observation_scopes }
            : {})
        })
      }
      if (method === 'DELETE' && sub.length >= 2) {
        const docId = sub.slice(1).join('/')
        bank.memories = bank.memories.filter((m) => m.documentId !== docId)
        bank.pendingMemories = bank.pendingMemories.filter((m) => m.documentId !== docId)
        return send(200, { success: true })
      }
    }

    const isLegacyPages = sub[0] === 'knowledge-base'
    const isModernPages = sub[0] === 'pages'
    if (isModernPages && this.behavior.legacyPagesOnly) {
      return send(404, { detail: 'Not Found' })
    }
    if (isModernPages || isLegacyPages) {
      if (this.behavior.pagesStatus !== 200) {
        return send(this.behavior.pagesStatus, { detail: 'pages error' })
      }
      return handlePagesRoute(sub, url, bank.pages, isLegacyPages, send)
    }

    return send(404, { detail: 'Not Found' })
  }

  private handleMcpRoute(
    url: URL,
    parsedBody: unknown,
    send: (status: number, payload: unknown) => void
  ): void {
    const bankId = url.pathname.slice('/mcp/'.length).split('/')[0]
    if (!isRecordValue(parsedBody)) {
      return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const method = typeof parsedBody.method === 'string' ? parsedBody.method : ''
    const id = parsedBody.id ?? null
    if (method === 'initialize') {
      return send(200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-hindsight-mcp', version: '1.0.0' }
        }
      })
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return send(202, {})
    }
    if (method === 'tools/list') {
      const catalog = this.behavior.mcpToolsCatalog ?? MOCK_HINDSIGHT_MCP_TOOLS
      return send(200, {
        jsonrpc: '2.0',
        id,
        result: {
          tools: catalog.map((name) => ({
            name,
            description: `Mock upstream Hindsight ${name} tool`,
            inputSchema:
              name === 'retain' || name === 'sync_retain'
                ? {
                    type: 'object',
                    properties: {
                      content: { type: 'string' },
                      context: { type: 'string' },
                      tags: { type: 'array', items: { type: 'string' } },
                      metadata: { type: 'object' },
                      document_id: { type: 'string' },
                      strategy: { type: 'string' },
                      update_mode: { type: 'string' }
                    },
                    additionalProperties: true
                  }
                : name === 'recall'
                  ? {
                      type: 'object',
                      properties: {
                        query: { type: 'string' },
                        tags: { type: 'array', items: { type: 'string' } },
                        tags_match: { type: 'string' }
                      },
                      additionalProperties: true
                    }
                  : {
                      type: 'object',
                      properties: {},
                      additionalProperties: true
                    }
          }))
        }
      })
    }
    if (method === 'tools/call') {
      const params = isRecordValue(parsedBody.params) ? parsedBody.params : {}
      const name = typeof params.name === 'string' ? params.name : ''
      const catalog = this.behavior.mcpToolsCatalog ?? MOCK_HINDSIGHT_MCP_TOOLS
      if (!(catalog as readonly string[]).includes(name)) {
        return send(200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown upstream tool: ${name}` }
        })
      }
      const bankKey = decodeURIComponent(bankId)
      const args = isRecordValue(params.arguments) ? params.arguments : {}
      if (name === 'retain' || name === 'sync_retain') {
        const bank = this.ensureBankState(bankKey)
        const documentId =
          typeof args.document_id === 'string' && args.document_id.trim() !== ''
            ? args.document_id
            : `mcp-doc-${this.nextMcpMemoryId++}`
        const tags = Array.isArray(args.tags)
          ? args.tags.filter((tag): tag is string => typeof tag === 'string')
          : []
        const metadata: Record<string, string> = {}
        if (isRecordValue(args.metadata)) {
          for (const [key, value] of Object.entries(args.metadata)) {
            metadata[key] = typeof value === 'string' ? value : JSON.stringify(value)
          }
        }
        const memory: StoredMemory = {
          id: `mcp-mem-${this.nextMcpMemoryId++}`,
          content: typeof args.content === 'string' ? args.content : '',
          ...(typeof args.context === 'string' ? { context: args.context } : {}),
          documentId,
          tags: [...tags],
          metadata
        }
        const deferred = name === 'retain' && this.behavior.deferAsyncRetain
        if (deferred) {
          bank.pendingMemories.push(memory)
        } else {
          bank.memories.push(memory)
        }
        const resultPayload =
          name === 'sync_retain'
            ? {
                upstream: true,
                bankId: bankKey,
                tool: name,
                args,
                document_id: documentId,
                status: 'completed',
                message: 'Memory stored successfully',
                memory_ids: [memory.id]
              }
            : {
                upstream: true,
                bankId: bankKey,
                tool: name,
                args,
                document_id: documentId,
                status: 'accepted',
                message: 'Memory storage initiated',
                operation_id: `mock-op-${this.nextMcpMemoryId++}`
              }
        return send(200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(resultPayload)
              }
            ]
          }
        })
      }
      return send(200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                upstream: true,
                bankId: bankKey,
                tool: name,
                args
              })
            }
          ]
        }
      })
    }
    return send(200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    })
  }
}

function bodyWithId(parsedBody: unknown): unknown {
  if (!isRecordValue(parsedBody)) {
    return parsedBody
  }
  return { ...parsedBody }
}
