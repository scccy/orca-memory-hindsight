import type { HindsightHttpClient } from './hindsight-client.js'
import {
  filterVisibleByTags,
  isTagGroupsUnsupportedError,
  readFilterFallbackPayload,
  readFilterPayload,
  type MemoryReadFilter
} from './memory-isolation.js'
import type {
  BeforeTurnOutcomeDetails,
  BeforeTurnStrategy,
  HindsightInjectMode
} from './memory-provider-spi.js'

export type TurnInjectionOutcome = {
  result: BeforeTurnOutcomeDetails | null
  degradedState: { degraded: boolean; reason?: string }
}

function legacyFilter(tags: string[]): MemoryReadFilter {
  return { tags, tags_match: 'any', dev: false }
}

async function runInjectionStep(
  client: HindsightHttpClient,
  bankId: string,
  step: BeforeTurnStrategy,
  prompt: string,
  filter: MemoryReadFilter,
  timeoutMs: number
): Promise<string | null> {
  if (step === 'reflect') {
    const basePayload = { query: prompt, budget: 'low' as const, max_tokens: 1536 }
    let res
    try {
      res = await client.reflect(
        bankId,
        { ...basePayload, ...readFilterPayload(filter) },
        { timeoutMs }
      )
    } catch (err) {
      if (filter.tag_groups && isTagGroupsUnsupportedError(err)) {
        // Without tag_groups the server cannot exclude foreign wip memories from
        // a reflect answer, so skip reflect and let recall (with post-filter) run.
        throw new Error('reflect skipped: server does not support tag_groups isolation filters')
      }
      throw err
    }
    const basedOn = res?.based_on?.memories ?? []
    if (
      basedOn.some((memory) =>
        memory.tags === undefined
          ? filter.isolationTag !== undefined || filter.denyAll === true
          : !filterVisibleByTags([memory], filter).length
      )
    ) {
      throw new Error('reflect result referenced memories outside the current isolation scope')
    }
    return res?.text?.trim() || null
  }
  if (step === 'pages') {
    const hits = filterVisibleByTags(await client.searchPages(bankId, prompt, 3, { timeoutMs }), filter)
    if (hits.length === 0) {
      return null
    }
    const lines = hits.map((h) => `- ${h.name}${h.snippet ? `: ${h.snippet.trim()}` : ''}`)
    return `Relevant Knowledge Pages:\n${lines.join('\n')}`
  }
  const basePayload = { query: prompt, budget: 'low' as const, max_tokens: 1536 }
  let recall
  try {
    recall = await client.recall(
      bankId,
      { ...basePayload, ...readFilterPayload(filter) },
      { timeoutMs }
    )
  } catch (err) {
    if (filter.tag_groups && isTagGroupsUnsupportedError(err)) {
      recall = await client.recall(
        bankId,
        { ...basePayload, ...readFilterFallbackPayload(filter) },
        { timeoutMs }
      )
    } else {
      throw err
    }
  }
  const items = filterVisibleByTags(recall.results ?? [], filter)
    .map((r) => r.text.trim())
    .filter(Boolean)
  return items.length > 0 ? `Recalled Memories:\n${items.map((t) => `- ${t}`).join('\n')}` : null
}

export async function runBeforeTurnFallbackChain(params: {
  client: HindsightHttpClient
  bankId: string
  /** Legacy tag-only filter (OR match). Ignored when `filter` is supplied. */
  tags?: string[]
  /** Shared-baseline / dev-batch isolation read filter. */
  filter?: MemoryReadFilter
  userText: string
  mode: HindsightInjectMode
  timeoutMs?: number
  defaultTimeoutMs: number
}): Promise<TurnInjectionOutcome> {
  if (params.mode === 'off' || params.mode === 'manual' || !params.userText.trim()) {
    return { result: null, degradedState: { degraded: false } }
  }

  const filter = params.filter ?? legacyFilter(params.tags ?? [])
  const totalBudgetMs = params.timeoutMs ?? params.defaultTimeoutMs
  const started = performance.now()
  const deadline = started + Math.max(1, totalBudgetMs)
  const remainingMs = (): number => Math.max(0, Math.floor(deadline - performance.now()))
  const chain: BeforeTurnStrategy[] = []
  let primaryFailed = false
  let degradedState: { degraded: boolean; reason?: string } = { degraded: false }

  // Restricted chats may only touch their scoped session scratch tag, while
  // Hindsight knowledge pages are bank-wide owner content. Skip the pages step
  // entirely so we never issue a network request that could only return
  // out-of-scope data, and keep the timeout budget for reflect/recall.
  const restrictedChat = filter.isolationTag !== undefined || filter.denyAll === true
  const order: BeforeTurnStrategy[] =
    params.mode === 'pages'
      ? restrictedChat
        ? ['recall']
        : ['pages', 'recall']
      : params.mode === 'recall'
        ? ['recall']
        : restrictedChat
          ? ['reflect', 'recall']
          : ['reflect', 'pages', 'recall']

  for (let i = 0; i < order.length; i++) {
    const rem = remainingMs()
    if (rem <= 0) {
      break
    }
    const step = order[i]
    const stepBudgetMs = i < order.length - 1 ? Math.max(1, Math.floor(rem * 0.6)) : rem
    chain.push(step)
    try {
      const text = await runInjectionStep(
        params.client,
        params.bankId,
        step,
        params.userText,
        filter,
        stepBudgetMs
      )
      if (text) {
        degradedState = primaryFailed
          ? { degraded: true, reason: `Fallback to ${step} succeeded after ${order[0]} failure` }
          : { degraded: false }
        return {
          result: {
            context: text,
            strategyUsed: step,
            degraded: primaryFailed,
            fallbackChain: chain,
            durationMs: Math.round(performance.now() - started)
          },
          degradedState
        }
      }
    } catch (err) {
      if (i === 0) {
        primaryFailed = true
      }
      degradedState = {
        degraded: true,
        reason: err instanceof Error ? err.message : String(err)
      }
    }
  }

  return { result: null, degradedState }
}
