/**
 * Coding-agent bank template mirrored from the official
 * @vectorize-io/hindsight-coding-agents plugin (dist/dsh.js, version 0.9.1).
 *
 * The template is applied additively: existing bank config (including user
 * overrides on the control plane) is never overwritten. Missing mission
 * fields, retain strategies, the "knowledge" entity label group and
 * observation defaults are filled in; plugin-governed non-custom retain
 * strategies follow the configured extraction mode.
 */
import type { HindsightHttpClient, RequestOptions } from './hindsight-client.js'

export const GIT_MISSION = "You are ingesting a single git commit: its message and its full diff. Extract the concrete technical DECISION and the CAUSE/INVARIANT it encodes, bound to the specific code entities (functions, methods, files) and behaviors it changes. Preserve exact identifiers, paths, and literal values verbatim. Preserve the 'REF-ID: <token>' marker verbatim in every fact. Capture both WHAT changed and WHY. Issue/PR references (#123, GH-123, PROJ-123) are load-bearing: keep them VERBATIM in the fact text and emit each as an ENTITY, so a later question about that issue or PR retrieves this decision."

export const GITLOG_MISSION = "You are ingesting an aggregated block of git commit MESSAGES ONLY (no diffs) — the project's recent commit-message history, oldest first. Extract the project's INITIATIVES, FEATURES, ENHANCEMENTS, and notable changes or THEMES over time — what the project has been working on and how it has evolved. Do NOT extract per-line code detail (there is no diff to draw it from). Group related commits into a coherent initiative/theme where the messages make that clear; preserve exact identifiers and literal values verbatim when quoting a subject line. Keep issue/PR references (#123, GH-123) VERBATIM and emit each as an ENTITY — they are how future sessions will ask about this work."

export const CONVERSATION_MISSION = "You are ingesting a developer conversation as a JSONL transcript (one {role, content} turn per line): the user's requests, the assistant's narration, and compact 'action' turns naming each tool use and its target (e.g. \"Edit boltons/strutils.py\") with no arguments or outputs. It may be a SHORT decision chat or a LONG working session — scale the facts to the substance, never to the message count. Extract the FEWEST facts that capture the OUTCOME: the settled DECISIONS and their exact rules/values (quote literals VERBATIM); concrete CHANGES to specific code entities; problems and how they were resolved; conventions or invariants established; at most one fact for a notable REJECTED alternative ('initially proposed X, changed to Y because Z'). A short decision chat usually yields 1-2 facts; a substantial working session several. CRITICAL: a conversation REVISES itself — record ONLY the FINAL state as what is in effect; a superseded proposal appears ONLY inside the rejected fact, NEVER as its own 'decided' fact; if the same setting changes several times keep only the LAST, and make unmistakably clear which choice WON. Do NOT emit one fact per message, per intermediate proposal, or per action turn. Keep issue/PR references (#123, GH-123) VERBATIM and emit each as an ENTITY. Preserve the 'REF-ID: <token>' marker verbatim in every fact. When the session checked its work (a test passed or failed, a result was judged right or wrong), record the exact METHOD behind that outcome — which file, table, column, command or formula — and any caveat the session found in the data or code (a column mostly empty, a value in other units), so the same work repeats what worked and avoids what failed. Do not invent; capture only what was actually settled."

export const REFLECT_MISSION = "You are a debugging assistant with the project's past decisions in memory (git rationale and developer chats). Given a bug's SYMPTOM, find the past decision whose rationale explains the ROOT CAUSE — not one that merely shares vocabulary. Answer with the PRECISE fix: state the EXACT rule and the LITERAL values, identifiers, strings, numbers, or set members that were decided — quote them VERBATIM, never paraphrase, generalize, or omit them (give the actual decided value, not 'the project standard'). If memories CONFLICT on the same rule, the LATEST decision wins — prefer facts that explicitly amend or supersede an earlier one, state the superseded rule as no longer in effect, and never present it as the fix. Name the function/file to change and cite the REF-ID(s). If NOTHING in memory genuinely explains THIS symptom, say exactly that in one short sentence — a wrong-but-confident nearest match is worse than an honest miss; never stretch an unrelated decision to fit."

export const DOCUMENT_MISSION = "You are ingesting a standalone document (notes, docs, or structural findings). Extract the concrete facts, concepts, and structure it describes."

export const OBSERVATIONS_MISSION = "Consolidate durable knowledge about THIS codebase — recurring patterns, conventions, module responsibilities, and how components relate — from the ingested commits and conversations. Favor stable structural understanding over one-off details. When a new fact contradicts or supersedes an existing observation, UPDATE that observation to reflect the current state rather than creating a sibling alongside it; note that the rule was revised and when, so the superseded version is visible as history rather than as a competing claim."

export const RETAIN_EXTRACTION_MODES = [
  "concise",
  "verbose",
  "verbatim",
  "chunks"
] as const
export type RetainExtractionMode = (typeof RETAIN_EXTRACTION_MODES)[number]
export const DEFAULT_RETAIN_EXTRACTION_MODE = "concise" as const

export const RETAIN_STRATEGIES = {
  "git": {
    "retain_mission": "You are ingesting a single git commit: its message and its full diff. Extract the concrete technical DECISION and the CAUSE/INVARIANT it encodes, bound to the specific code entities (functions, methods, files) and behaviors it changes. Preserve exact identifiers, paths, and literal values verbatim. Preserve the 'REF-ID: <token>' marker verbatim in every fact. Capture both WHAT changed and WHY. Issue/PR references (#123, GH-123, PROJ-123) are load-bearing: keep them VERBATIM in the fact text and emit each as an ENTITY, so a later question about that issue or PR retrieves this decision.",
    "retain_extraction_mode": "concise"
  },
  "gitlog": {
    "retain_mission": "You are ingesting an aggregated block of git commit MESSAGES ONLY (no diffs) — the project's recent commit-message history, oldest first. Extract the project's INITIATIVES, FEATURES, ENHANCEMENTS, and notable changes or THEMES over time — what the project has been working on and how it has evolved. Do NOT extract per-line code detail (there is no diff to draw it from). Group related commits into a coherent initiative/theme where the messages make that clear; preserve exact identifiers and literal values verbatim when quoting a subject line. Keep issue/PR references (#123, GH-123) VERBATIM and emit each as an ENTITY — they are how future sessions will ask about this work.",
    "retain_extraction_mode": "concise",
    "retain_chunk_size": 12000
  },
  "conversation": {
    "retain_mission": "You are ingesting a developer conversation as a JSONL transcript (one {role, content} turn per line): the user's requests, the assistant's narration, and compact 'action' turns naming each tool use and its target (e.g. \"Edit boltons/strutils.py\") with no arguments or outputs. It may be a SHORT decision chat or a LONG working session — scale the facts to the substance, never to the message count. Extract the FEWEST facts that capture the OUTCOME: the settled DECISIONS and their exact rules/values (quote literals VERBATIM); concrete CHANGES to specific code entities; problems and how they were resolved; conventions or invariants established; at most one fact for a notable REJECTED alternative ('initially proposed X, changed to Y because Z'). A short decision chat usually yields 1-2 facts; a substantial working session several. CRITICAL: a conversation REVISES itself — record ONLY the FINAL state as what is in effect; a superseded proposal appears ONLY inside the rejected fact, NEVER as its own 'decided' fact; if the same setting changes several times keep only the LAST, and make unmistakably clear which choice WON. Do NOT emit one fact per message, per intermediate proposal, or per action turn. Keep issue/PR references (#123, GH-123) VERBATIM and emit each as an ENTITY. Preserve the 'REF-ID: <token>' marker verbatim in every fact. When the session checked its work (a test passed or failed, a result was judged right or wrong), record the exact METHOD behind that outcome — which file, table, column, command or formula — and any caveat the session found in the data or code (a column mostly empty, a value in other units), so the same work repeats what worked and avoids what failed. Do not invent; capture only what was actually settled.",
    "retain_extraction_mode": "concise",
    "retain_chunk_size": 12000
  },
  "document": {
    "retain_mission": "You are ingesting a standalone document (notes, docs, or structural findings). Extract the concrete facts, concepts, and structure it describes.",
    "retain_extraction_mode": "concise",
    "retain_chunk_size": 12000
  },
  "survey": {
    "retain_extraction_mode": "custom",
    "retain_custom_instructions": "This document belongs to the Hindsight codebase-survey lifecycle. Apply ONE of two rules: (1) If the content is an internal status marker — it says it is an internal marker, or merely announces that a survey started/completed at some commit — extract NOTHING: return an empty list of facts. (2) Otherwise the content is survey FINDINGS about the codebase: extract the concrete structural facts it states (components and their responsibilities, key concepts, conventions, tech stack), preserving identifiers verbatim.",
    "retain_chunk_size": 12000
  }
} as const

export const PAGE_LABELS = {
  "key": "knowledge",
  "type": "multi-values",
  "optional": true,
  "tag": true,
  "description": "Routing labels for this project's Hindsight PAGES — curated, human-readable summaries of the repo's DURABLE engineering knowledge (architecture, key decisions, conventions, ongoing initiatives), each page rebuilt automatically from the facts labeled for it. Mark a fact only when it is durable, reusable knowledge a developer would still want surfaced in future sessions. IMPORTANT: leave this EMPTY for routine, transient, or operational facts — a passing test, a one-off command, a status update, a debugging dead-end. MOST facts should get no label here. Assign more than one value only when the fact genuinely fits several.",
  "values": [
    {
      "value": "feature-work",
      "description": "A new feature, initiative, or enhancement being planned or built — the capability being added and the intent behind it. Not routine bug-fixes or chores."
    },
    {
      "value": "decision",
      "description": "A technical decision that will constrain future work, with its rationale — why this approach was chosen over alternatives, or a rule deliberately adopted."
    },
    {
      "value": "convention",
      "description": "An established way this project does things — naming, structure, testing, error handling, or another recurring pattern a contributor is expected to follow."
    },
    {
      "value": "component",
      "description": "What a specific module, file, service, or subsystem is responsible for, or how components depend on and connect to one another."
    },
    {
      "value": "concept",
      "description": "A domain concept, key abstraction, or piece of project vocabulary a new contributor must understand to work effectively."
    }
  ]
} as const

export const CODING_BANK_TEMPLATE = {
  version: '1',
  bank: {
    reflect_mission: REFLECT_MISSION,
    enable_observations: true,
    observations_mission: OBSERVATIONS_MISSION,
    retain_mission: GIT_MISSION,
    retain_extraction_mode: DEFAULT_RETAIN_EXTRACTION_MODE,
    retain_default_strategy: 'git',
    retain_strategies: RETAIN_STRATEGIES,
    entity_labels: [PAGE_LABELS],
    entities_allow_free_form: true
  }
} as const

export const MISSION_FIELDS = ['reflect_mission', 'retain_mission', 'observations_mission'] as const
export const PLUGIN_GOVERNED_BANK_FIELDS = [
  'retain_strategies',
  'entity_labels',
  'retain_extraction_mode'
] as const

export type BankTemplateOverrides = Record<string, unknown>
export type CodingBankManifestBank = Record<string, unknown>
export type CodingBankManifest = { version: '1'; bank: CodingBankManifestBank }

export function normalizeExtractionMode(value: unknown): RetainExtractionMode {
  return typeof value === 'string' && (RETAIN_EXTRACTION_MODES as readonly string[]).includes(value)
    ? (value as RetainExtractionMode)
    : DEFAULT_RETAIN_EXTRACTION_MODE
}

function isSet(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false
  }
  if (typeof value === 'string') {
    return value.trim() !== ''
  }
  return true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Additive merge of the official coding bank template over existing per-bank
 * overrides. Mirrors the official codingBankManifest implementation.
 */
export function codingBankManifest(
  overrides: BankTemplateOverrides | undefined,
  mode: RetainExtractionMode = DEFAULT_RETAIN_EXTRACTION_MODE,
  defaults: Record<string, unknown> = {}
): CodingBankManifest | undefined {
  const current = overrides ?? {}
  const template = CODING_BANK_TEMPLATE.bank
  const bank: CodingBankManifestBank = {}
  if (!MISSION_FIELDS.some((field) => isSet(current[field]))) {
    bank.reflect_mission = template.reflect_mission
    bank.enable_observations = template.enable_observations
    bank.observations_mission = template.observations_mission
    bank.retain_mission = template.retain_mission
    bank.retain_extraction_mode = mode
  }
  if (!isSet(current.retain_default_strategy)) {
    bank.retain_default_strategy = template.retain_default_strategy
  }
  if (!isSet(current.entities_allow_free_form)) {
    bank.entities_allow_free_form = template.entities_allow_free_form
  }
  const existingStrategies = isRecord(current.retain_strategies) ? current.retain_strategies : {}
  const updates: Record<string, unknown> = {}
  for (const [name, def] of Object.entries(template.retain_strategies)) {
    const synced = def.retain_extraction_mode === 'custom' ? {} : { retain_extraction_mode: mode }
    const have = existingStrategies[name]
    if (!isRecord(have)) {
      updates[name] = { ...def, ...synced }
    } else if (
      'retain_extraction_mode' in synced &&
      have.retain_extraction_mode !== 'custom' &&
      have.retain_extraction_mode !== mode
    ) {
      updates[name] = { ...have, ...synced }
    }
  }
  if (Object.keys(updates).length > 0) {
    bank.retain_strategies = { ...existingStrategies, ...updates }
  }
  const labels = Array.isArray(current.entity_labels) ? current.entity_labels : []
  const [knowledgeGroup] = template.entity_labels
  if (!labels.some((group) => isRecord(group) && group.key === knowledgeGroup.key)) {
    bank.entity_labels = [...labels, knowledgeGroup]
  }
  for (const [key, value] of Object.entries(defaults)) {
    if (
      (PLUGIN_GOVERNED_BANK_FIELDS as readonly string[]).includes(key) ||
      !isSet(value) ||
      isSet(current[key])
    ) {
      continue
    }
    bank[key] = value
  }
  return Object.keys(bank).length > 0 ? { version: '1', bank } : undefined
}

export type CodingBankTemplateSyncResult =
  | { status: 'skipped'; reason: string }
  | { status: 'up-to-date' }
  | { status: 'synced'; transport: 'import' | 'patch' }

const syncCache = new Map<string, Promise<CodingBankTemplateSyncResult>>()

export function templateSyncCacheKey(
  client: Pick<HindsightHttpClient, 'endpoint'>,
  bankId: string,
  mode: RetainExtractionMode
): string {
  return `${client.endpoint}|${bankId}|${mode}`
}

/** Test helper: forget in-process template sync dedupe state. */
export function resetCodingBankTemplateSyncCache(): void {
  syncCache.clear()
}

export type TemplateSyncClient = Pick<
  HindsightHttpClient,
  'endpoint' | 'getBankConfig' | 'importBankManifest' | 'patchBankConfig'
>

/**
 * Ensure the coding bank template has been applied to a memory bank at most
 * once per process (endpoint|bank|mode). Knowledge banks (kb::proj::*) are
 * never templated. Returns 'skipped' when the bank does not exist yet so a
 * later contact after creation can retry.
 */
export async function syncCodingBankTemplate(
  client: TemplateSyncClient,
  bankId: string,
  extractionMode: unknown,
  opts: RequestOptions = {}
): Promise<CodingBankTemplateSyncResult> {
  if (bankId.startsWith('kb::proj::')) {
    return { status: 'skipped', reason: 'knowledge bank' }
  }
  const mode = normalizeExtractionMode(extractionMode)
  const key = templateSyncCacheKey(client, bankId, mode)
  const existing = syncCache.get(key)
  if (existing) {
    return existing
  }
  const pending = (async (): Promise<CodingBankTemplateSyncResult> => {
    const config = await client.getBankConfig(bankId, opts)
    if (config === null) {
      return { status: 'skipped', reason: 'bank missing' }
    }
    const manifest = codingBankManifest(config.overrides ?? {}, mode)
    if (!manifest) {
      return { status: 'up-to-date' }
    }
    const imported = await client.importBankManifest(bankId, manifest, opts)
    if (imported) {
      return { status: 'synced', transport: 'import' }
    }
    await client.patchBankConfig(bankId, manifest.bank, opts)
    return { status: 'synced', transport: 'patch' }
  })()
  syncCache.set(key, pending)
  try {
    const result = await pending
    if (result.status === 'skipped') {
      syncCache.delete(key)
    }
    return result
  } catch (error) {
    syncCache.delete(key)
    throw error
  }
}

/**
 * Best-effort wrapper used on hot write/read paths: never lets template sync
 * failures break memory operations, but logs a warning instead of swallowing.
 */
export async function syncCodingBankTemplateBestEffort(
  client: TemplateSyncClient,
  bankId: string,
  extractionMode: unknown,
  opts: RequestOptions & { onWarning?: (message: string) => void } = {}
): Promise<CodingBankTemplateSyncResult | null> {
  try {
    return await syncCodingBankTemplate(client, bankId, extractionMode, opts)
  } catch (error) {
    const message = `[hindsight] coding bank template sync failed for ${bankId}: ${
      error instanceof Error ? error.message : String(error)
    }`
    if (opts.onWarning) {
      opts.onWarning(message)
    } else {
      console.warn(message)
    }
    return null
  }
}
