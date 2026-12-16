import type { HindsightHttpClient } from './hindsight-client.js'
import type { HindsightPageTreeNode } from './hindsight-types.js'
import type {
  HindsightDiagnosisDetails,
  MemoryBrowseEntry,
  MemoryBrowseInput,
  MemoryBrowseResult,
  MemoryForgetInput,
  MemoryForgetResult,
  MemoryPageSummary,
  MemoryProviderConfigRecord,
  MemoryProviderStatus,
  MemoryScopeContext
} from './memory-provider-spi.js'
import { parseUriDocumentId } from './provider-config-auth.js'
import { resolveEffectiveBankId } from './shared-knowledge.js'

export function flattenPageTree(
  nodes: HindsightPageTreeNode[],
  folder?: string
): MemoryPageSummary[] {
  const pages: MemoryPageSummary[] = []
  for (const node of nodes) {
    if (node.kind === 'page') {
      pages.push({
        id: node.id,
        name: node.name,
        ...(node.description ? { description: node.description } : {}),
        ...(folder ? { folder } : {}),
        ...(node.tags?.length ? { tags: node.tags } : {}),
        ...(typeof node.is_stale === 'boolean' ? { isStale: node.is_stale } : {})
      })
    }
    if (node.children?.length) {
      pages.push(...flattenPageTree(node.children, node.kind === 'folder' ? node.name : folder))
    }
  }
  return pages
}

export async function forgetMemories(
  client: HindsightHttpClient,
  input: MemoryForgetInput,
  botConfig?: MemoryProviderConfigRecord
): Promise<MemoryForgetResult> {
  const bankId = resolveEffectiveBankId(input.ctx.botId, botConfig)
  const target = input.queryOrUri.trim()
  const documentId = target.includes('://') ? parseUriDocumentId(target, bankId) : target
  if (!documentId || documentId === '*' || documentId === '.' || documentId === '..') {
    throw new Error('An exact Hindsight document ID or URI is required')
  }
  // Never turn a missing ID or a natural-language query into a destructive fuzzy match.
  let offset = 0
  while (true) {
    const page = await client.listDocuments(bankId, { limit: 100, offset })
    const items = page.items ?? []
    if (items.some((doc) => doc.id === documentId)) {
      const removed = await client.deleteDocument(bankId, documentId)
      return { ok: true, removedCount: removed ? 1 : 0 }
    }
    offset += items.length
    if (!items.length || page.total === undefined || offset >= page.total) {
      return { ok: true, removedCount: 0 }
    }
  }
}

export async function browseBank(
  client: HindsightHttpClient,
  input: MemoryBrowseInput,
  botConfig?: MemoryProviderConfigRecord
): Promise<MemoryBrowseResult> {
  const bankId = resolveEffectiveBankId(input.ctx.botId, botConfig)
  const pathFilter = input.path?.trim().replace(/^\/+|\/+$/g, '') ?? ''
  const entries: MemoryBrowseEntry[] = []

  if (!pathFilter || pathFilter === 'pages' || pathFilter.startsWith('pages/')) {
    const roots = await client.getPageTree(bankId)
    const pages = flattenPageTree(roots)
    const needle = pathFilter.startsWith('pages/')
      ? pathFilter.slice('pages/'.length).toLowerCase()
      : ''
    for (const page of pages) {
      if (needle && !page.name.toLowerCase().includes(needle)) {
        continue
      }
      entries.push({
        path: `pages/${page.id}`,
        name: page.name,
        kind: 'item',
        ...(page.description ? { summary: page.description } : {})
      })
    }
  }

  if (!pathFilter || pathFilter === 'documents' || pathFilter.startsWith('documents/')) {
    const query = pathFilter.startsWith('documents/')
      ? pathFilter.slice('documents/'.length)
      : undefined
    const docsRes = await client.listDocuments(bankId, { q: query, limit: 50, offset: 0 })
    for (const doc of docsRes.items ?? []) {
      entries.push({
        path: `documents/${doc.id}`,
        name: doc.id,
        kind: 'item',
        summary: `${doc.memory_unit_count ?? 0} unit(s), ${doc.text_length ?? 0} chars`,
        ...(doc.updated_at ? { updatedAt: doc.updated_at } : {})
      })
    }
  }

  return { entries }
}

export async function readProviderStatus(
  client: HindsightHttpClient,
  scope: Partial<MemoryScopeContext> | undefined,
  degradedState: { degraded: boolean; reason?: string },
  botConfig?: MemoryProviderConfigRecord
): Promise<MemoryProviderStatus> {
  if (!client.endpoint) {
    return {
      ok: false,
      state: 'unconfigured',
      message: 'Hindsight endpoint is not configured'
    }
  }

  const bankId = scope?.botId ? resolveEffectiveBankId(scope.botId, botConfig) : 'default'
  try {
    const health = await client.health()
    const version = await client.version()
    let bankExists = false
    let linkedKBIds: string[] = []
    if (scope?.botId) {
      try {
        const cfg = await client.getBankConfig(bankId)
        bankExists = cfg !== null
        const kbs = cfg?.config.knowledge_banks ?? cfg?.overrides.knowledge_banks
        linkedKBIds = Array.isArray(kbs)
          ? kbs.filter((x): x is string => typeof x === 'string')
          : []
      } catch {
        bankExists = false
      }
    }
    const knowledgeBanks = version.features?.knowledge_banks !== false
    const bankConfigApi = version.features?.bank_config_api !== false
    const pages = client.pagesSupported !== false
    const observations = version.features?.observations !== false
    const degraded = !health.ok || degradedState.degraded || !knowledgeBanks
    const degradedReason = !health.ok
      ? `Health check failed (${health.status})`
      : !knowledgeBanks
        ? 'Server features.knowledge_banks is disabled'
        : degradedState.reason

    const checks: HindsightDiagnosisDetails['checks'] = [
      {
        name: 'endpoint_health',
        ok: health.ok,
        detail: health.ok
          ? `Reachable (${health.latencyMs}ms, api=${version.api_version ?? 'unknown'})`
          : (degradedReason ?? 'Unreachable')
      },
      ...(scope?.botId
        ? [
            {
              name: 'memory_bank',
              ok: bankExists,
              detail: bankExists
                ? `Memory bank ${bankId} configured`
                : `Memory bank ${bankId} not initialized yet`
            }
          ]
        : []),
      {
        name: 'knowledge_banks_feature',
        ok: knowledgeBanks,
        detail: knowledgeBanks
          ? `Linked KBs: ${linkedKBIds.length > 0 ? linkedKBIds.join(', ') : 'none'}`
          : 'Knowledge Banks feature disabled on Hindsight server (degraded mode)'
      }
    ]

    const details: HindsightDiagnosisDetails = {
      apiVersion: version.api_version,
      bankId,
      bankExists,
      linkedKBIds,
      features: {
        knowledgeBanks,
        bankConfigApi,
        pages,
        observations
      },
      checks
    }

    const state = !health.ok ? 'error' : degraded ? 'degraded' : 'connected'
    const message =
      degradedReason ??
      `Connected to Hindsight ${version.api_version ?? ''} (${health.latencyMs}ms)`.trim()

    return {
      ok: health.ok,
      state,
      message,
      latencyMs: health.latencyMs,
      details
    }
  } catch (err) {
    return {
      ok: false,
      state: 'error',
      message: err instanceof Error ? err.message : String(err),
      latencyMs: 0,
      details: {
        bankId,
        bankExists: false,
        linkedKBIds: [],
        features: {
          knowledgeBanks: false,
          bankConfigApi: false,
          pages: false,
          observations: false
        },
        checks: [
          {
            name: 'endpoint_health',
            ok: false,
            detail: err instanceof Error ? err.message : String(err)
          }
        ]
      }
    }
  }
}
