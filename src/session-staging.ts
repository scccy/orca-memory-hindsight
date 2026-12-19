import type {
  MemoryProviderConfigRecord,
  MemoryScopeBinding,
  MemoryScopeBindingPermission,
  MemoryScopeContext,
  MemoryTurnMessage
} from './memory-provider-spi.js'
import {
  isCustomMemoryBankId,
  projectKnowledgeBankId,
  resolveEffectiveBankId
} from './shared-knowledge.js'
import {
  isolationObservationScopes,
  isolationRetainTags,
  resolveIsolation
} from './memory-isolation.js'

const CORRECTION_RE = /^Correction:\s*(?:([^\n:]+?)\s*[:\n]|([^\s:]+))/i

export function slugifyTopic(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'topic'
  )
}

export function parseCorrectionTopic(content: string, explicitTopic?: string): string | undefined {
  if (explicitTopic && explicitTopic.trim()) {
    return explicitTopic.trim()
  }
  const match = CORRECTION_RE.exec(content.trim())
  return (match?.[1] ?? match?.[2])?.trim() || undefined
}

export function resolveScopeTags(
  ctx: Pick<MemoryScopeContext, 'projectKey'>,
  extraTags?: readonly string[]
): string[] {
  const tags = new Set<string>(['scope:private'])
  if (ctx.projectKey) {
    tags.add(`project:${ctx.projectKey}`)
  }
  for (const tag of extraTags ?? []) {
    if (tag.trim()) {
      tags.add(tag.trim())
    }
  }
  return [...tags]
}

export function formatTurnMessages(messages: readonly MemoryTurnMessage[]): string {
  return messages
    .map((m) => {
      const text = m.text.trim()
      const tools =
        m.toolCalls && m.toolCalls.length > 0
          ? m.toolCalls
              .map((call) => (call.summary ? `${call.name}: ${call.summary}` : call.name))
              .join('; ')
          : ''
      if (!text && !tools) {
        return ''
      }
      const body = [text, tools ? `[tools: ${tools}]` : ''].filter(Boolean).join(' ')
      return `[${m.role}] ${body}`
    })
    .filter(Boolean)
    .join('\n\n')
}

export function buildScopeSourceContext(
  ctx: Pick<MemoryScopeContext, 'botId' | 'projectKey' | 'sessionId'>
): string {
  const parts = ['orca', `bot:${ctx.botId}`]
  if (ctx.projectKey) {
    parts.push(`project:${ctx.projectKey}`)
  }
  if (ctx.sessionId) {
    parts.push(`session:${ctx.sessionId}`)
  }
  return parts.join(':')
}

function mergeBankPermission(ctx: MemoryScopeContext): MemoryScopeBindingPermission {
  const priv = ctx.permissions.botPrivate
  const proj = ctx.permissions.botProject
  if (priv === 'rw' || proj === 'rw') {
    return 'rw'
  }
  if (priv === 'ro' || proj === 'ro') {
    return 'ro'
  }
  return 'none'
}

export function buildHindsightScopes(
  ctx: MemoryScopeContext,
  botConfig?: MemoryProviderConfigRecord
): MemoryScopeBinding[] {
  const bankId = resolveEffectiveBankId(ctx.botId, botConfig)
  const isCustom = isCustomMemoryBankId(ctx.botId, bankId)
  const kbId = ctx.projectKey ? projectKnowledgeBankId(ctx.projectKey) : undefined
  const iso = resolveIsolation(ctx)
  const tags = iso.kind === 'dev' ? isolationRetainTags(ctx) : resolveScopeTags(ctx)
  const observationScopes = isolationObservationScopes(ctx)
    .map((group) => `[${group.map((tag) => `"${tag}"`).join(', ')}]`)
    .join(', ')
  const kbPermission: MemoryScopeBindingPermission =
    kbId && ctx.permissions.projectShared !== 'none' ? 'ro' : 'none'
  const stagingPermission: MemoryScopeBindingPermission =
    ctx.permissions.sessionScratch === 'none' ? 'none' : 'local'

  return [
    {
      id: 'l1-l2-memory-bank',
      label: 'L1+L2 Merged Memory Bank',
      permission: mergeBankPermission(ctx),
      location: `Bank: ${bankId} [${isCustom ? 'custom/existing bank' : 'default per-bot bank'}] (tags: ${tags.join(', ')}, observation_scopes=[${observationScopes}])`,
      description: isCustom
        ? iso.kind === 'dev'
          ? 'Bound to a custom or existing Hindsight Memory Bank; development batch writes use wip + worktree:<id>:<batch> tags and batch-scoped observations until promoted.'
          : 'Bound to a custom or existing Hindsight Memory Bank using shared-baseline scope:private and project:<projectKey> tags with project-scoped observations.'
        : iso.kind === 'dev'
          ? 'Default auto-created L1+L2 Hindsight Memory Bank; development batch writes use wip + worktree:<id>:<batch> tags and batch-scoped observations until promoted.'
          : 'Default auto-created L1+L2 Hindsight Memory Bank using shared-baseline scope:private and project:<projectKey> tags with project-scoped observations.'
    },
    {
      id: 'l3-project-kb',
      label: 'L3 Linked Knowledge Bank (RO)',
      permission: kbPermission,
      location: kbId
        ? `Knowledge Bank: ${kbId} -> ${bankId}`
        : 'Knowledge Bank: kb::proj::<projectKey> (unlinked)',
      description:
        'Authoritative project Knowledge Bank natively linked read-only onto the bot Memory Bank for single-reflect retrieval.'
    },
    {
      id: 'l4-session-staging',
      label: 'L4 Orca Local Staging',
      permission: stagingPermission,
      location: `Local buffer (${ctx.sessionId})`,
      description:
        'Local Orca turn staging buffer flushed incrementally to L1+L2 via retain without creating fragmented session banks.'
    }
  ]
}

export class LocalSessionStagingBuffer {
  private readonly buffers = new Map<string, MemoryTurnMessage[]>()

  private key(ctx: Pick<MemoryScopeContext, 'botId' | 'sessionId'>): string {
    return `${ctx.botId}::${ctx.sessionId}`
  }

  append(
    ctx: Pick<MemoryScopeContext, 'botId' | 'sessionId'>,
    delta: readonly MemoryTurnMessage[]
  ): number {
    const k = this.key(ctx)
    const current = this.buffers.get(k) ?? []
    const next = [...current, ...delta]
    this.buffers.set(k, next)
    return next.length
  }

  drain(ctx: Pick<MemoryScopeContext, 'botId' | 'sessionId'>): MemoryTurnMessage[] {
    const k = this.key(ctx)
    const messages = this.buffers.get(k) ?? []
    this.buffers.delete(k)
    return messages
  }

  pendingCount(ctx: Pick<MemoryScopeContext, 'botId' | 'sessionId'>): number {
    return (this.buffers.get(this.key(ctx)) ?? []).length
  }

  exportSnapshot(): { key: string; messages: MemoryTurnMessage[] }[] {
    return [...this.buffers.entries()]
      .filter(([, messages]) => messages.length > 0)
      .map(([key, messages]) => ({ key, messages: [...messages] }))
  }

  restoreSnapshot(
    entries: readonly { key: string; messages: readonly MemoryTurnMessage[] }[]
  ): void {
    for (const entry of entries) {
      if (entry.key && entry.messages.length > 0) {
        const existing = this.buffers.get(entry.key) ?? []
        this.buffers.set(entry.key, [...entry.messages, ...existing])
      }
    }
  }
}
