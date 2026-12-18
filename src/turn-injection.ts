import type { HindsightHttpClient } from './hindsight-client.js'
import { EXPERIENCE_WIP_TAG } from './experience-acceptance.js'
import type {
  BeforeTurnOutcomeDetails,
  BeforeTurnStrategy,
  HindsightInjectMode
} from './memory-provider-spi.js'

export type TurnInjectionOutcome = {
  result: BeforeTurnOutcomeDetails | null
  degradedState: { degraded: boolean; reason?: string }
}

async function runInjectionStep(
  client: HindsightHttpClient,
  bankId: string,
  step: BeforeTurnStrategy,
  prompt: string,
  tags: string[],
  timeoutMs: number
): Promise<string | null> {
  if (step === 'reflect') {
    const res = await client.reflect(
      bankId,
      { query: prompt, budget: 'low', max_tokens: 1536, tags, tags_match: 'any' },
      { timeoutMs }
    )
    return res?.text?.trim() || null
  }
  if (step === 'pages') {
    const hits = await client.searchPages(bankId, prompt, 3, { timeoutMs })
    if (hits.length === 0) {
      return null
    }
    const lines = hits.map((h) => `- ${h.name}${h.snippet ? `: ${h.snippet.trim()}` : ''}`)
    return `Relevant Knowledge Pages:\n${lines.join('\n')}`
  }
  const recall = await client.recall(
    bankId,
    { query: prompt, budget: 'low', max_tokens: 1536, tags, tags_match: 'any' },
    { timeoutMs }
  )
  const items = (recall.results ?? [])
    .filter((r) => !(r.tags ?? []).includes(EXPERIENCE_WIP_TAG))
    .map((r) => r.text.trim())
    .filter(Boolean)
  return items.length > 0 ? `Recalled Memories:\n${items.map((t) => `- ${t}`).join('\n')}` : null
}

export async function runBeforeTurnFallbackChain(params: {
  client: HindsightHttpClient
  bankId: string
  tags: string[]
  userText: string
  mode: HindsightInjectMode
  timeoutMs?: number
  defaultTimeoutMs: number
}): Promise<TurnInjectionOutcome> {
  if (params.mode === 'off' || params.mode === 'manual' || !params.userText.trim()) {
    return { result: null, degradedState: { degraded: false } }
  }

  const totalBudgetMs = params.timeoutMs ?? params.defaultTimeoutMs
  const started = performance.now()
  const deadline = started + Math.max(1, totalBudgetMs)
  const remainingMs = (): number => Math.max(0, Math.floor(deadline - performance.now()))
  const chain: BeforeTurnStrategy[] = []
  let primaryFailed = false
  let degradedState: { degraded: boolean; reason?: string } = { degraded: false }

  const order: BeforeTurnStrategy[] =
    params.mode === 'pages'
      ? ['pages', 'recall']
      : params.mode === 'recall'
        ? ['recall']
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
        params.tags,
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
