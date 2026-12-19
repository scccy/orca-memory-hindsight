import type { HindsightHttpClient } from './hindsight-client.js'
import type { HindsightOutboxStorage } from './hindsight-outbox-storage.js'
import { createMemoryOutboxStorage } from './hindsight-outbox-storage.js'
import {
  adaptHostTrustedContext,
  createHostTrustedContextAdapter,
  HostTrustedContextError,
  type AcceptanceMode,
  type HostCaller,
  type HostCallerKind,
  type HostTrustedContext,
  type HostTrustedContextAdapter
} from './host-trusted-context.js'
import type { HindsightDocumentListItem } from './hindsight-types.js'
import { HindsightHttpError } from './hindsight-types.js'
import { botMemoryBankId } from './bank-scope.js'
import { EXPERIENCE_WIP_TAG, experienceBatchTag } from './memory-isolation.js'

export const EXPERIENCE_ACCEPTANCE_STORAGE_KEY = 'hindsight.experienceAcceptance.v1'
export const DEFAULT_EXPERIENCE_PROVIDER_ID = 'hindsight'

export const EXPERIENCE_DECISION_ACTIONS = ['accept', 'reject'] as const
export type ExperienceDecisionAction = (typeof EXPERIENCE_DECISION_ACTIONS)[number]

export const EXPERIENCE_DECISION_STATES = ['unselected', 'accepted', 'rejected'] as const
export type ExperienceDecisionState = (typeof EXPERIENCE_DECISION_STATES)[number]

export const EXPERIENCE_PROMOTION_STATES = [
  'not_selected',
  'not_applicable',
  'pending',
  'promoted',
  'failed'
] as const
export type ExperiencePromotionState = (typeof EXPERIENCE_PROMOTION_STATES)[number]

export type ExperienceOwnershipContext = Pick<
  HostTrustedContext,
  'targetBotId' | 'runId' | 'dispatchId'
> & {
  providerId: string
  projectKey?: string
  worktreeId?: string
}

export type ExperienceScope = 'private' | 'project'

export type ExperienceTagContext = ExperienceOwnershipContext & {
  bankId?: string
  scope?: ExperienceScope
}

export function experienceProviderTag(providerId: string): string {
  return `provider:${providerId}`
}

export function experienceRunTag(runId: string): string {
  return `run:${runId}`
}

export function experienceDispatchTag(dispatchId: string): string {
  return `dispatch:${dispatchId}`
}

export function experienceWorktreeTag(worktreeId: string): string {
  return `worktree:${worktreeId}`
}

/** Batch tag `worktree:<worktreeId>:<runId>` (or `run:<runId>` without a worktree). */
export function experienceWorktreeBatchTag(worktreeId: string | undefined, runId: string): string {
  return experienceBatchTag(worktreeId, runId)
}

/**
 * Central retain-side ownership tag builder for S08 experiences.
 *
 * Ownership tags fix the original Bot, Bank, scope, project/worktree (only
 * when present at retain time), run and dispatch. Missing project/worktree is
 * represented by omitting those tags; callers must never backfill them from
 * the current directory or context.
 */
export function buildExperienceTags(ctx: ExperienceTagContext): string[] {
  const providerId = ctx.providerId.trim()
  if (providerId === '') {
    throw new Error('Experience ownership tags require a non-empty providerId')
  }
  const scope: ExperienceScope = ctx.scope ?? 'private'
  if (scope === 'project' && (ctx.projectKey === undefined || ctx.projectKey === '')) {
    throw new Error('Project-scope experience tags require projectKey')
  }
  const bankId = ctx.bankId ?? botMemoryBankId(ctx.targetBotId)
  return [
    scope === 'private' ? 'scope:private' : `scope:project:${ctx.projectKey}`,
    experienceProviderTag(providerId),
    `bot:${ctx.targetBotId}`,
    `bank:${bankId}`,
    // Development documents never carry the shared project tag: the project
    // tag is added atomically at promote time. Project-scope documents keep it
    // because their scope tag requires it.
    ...(scope === 'project' && ctx.projectKey !== undefined
      ? [`project:${ctx.projectKey}`]
      : []),
    ...(ctx.worktreeId !== undefined
      ? [experienceBatchTag(ctx.worktreeId, ctx.runId)]
      : []),
    experienceRunTag(ctx.runId),
    experienceDispatchTag(ctx.dispatchId),
    EXPERIENCE_WIP_TAG
  ]
}

export function experienceDocumentId(
  ctx: ExperienceOwnershipContext,
  experienceId: string
): string {
  return `experience::${ctx.providerId}::${ctx.targetBotId}::${ctx.projectKey ?? '-'}::${ctx.worktreeId ?? '-'}::${ctx.runId}::${ctx.dispatchId}::${experienceId}`
}

export type ExperienceAcceptanceErrorCode =
  | 'INVALID_HOST_CONTEXT'
  | 'INVALID_REQUEST'
  | 'PERMISSION_DENIED'
  | 'CALLER_UNAUTHORIZED'
  | 'DECIDER_UNAUTHORIZED'
  | 'MODE_SWITCH_UNAUTHORIZED'
  | 'MODE_MISMATCH'
  | 'OWNERSHIP_MISMATCH'
  | 'NOT_READY'
  | 'ALREADY_PROMOTED'
  | 'UNSUPPORTED_OPERATION'

export type ExperienceAcceptanceErrorPayload = {
  code: ExperienceAcceptanceErrorCode
  message: string
  documentId?: string
}

export type ExperienceAcceptanceFailure = {
  ok: false
  error: ExperienceAcceptanceErrorPayload
}

export type ExperienceOwnership = {
  providerId: string
  bankId: string
  botId: string
  scope: ExperienceScope
  projectKey?: string
  worktreeId?: string
  runId: string
  dispatchId: string
}

export type ExperienceWriteStatus = 'pending' | 'complete'

export type ExperienceCandidate = {
  documentId: string
  bankId: string
  ownership: ExperienceOwnership
  tags: string[]
  textLength?: number
  memoryUnitCount?: number
  writeStatus: ExperienceWriteStatus
  decision: ExperienceDecisionState
  promotion: ExperiencePromotionState
  promotionError?: string
  decider?: HostCaller
  decidedAt?: string
  promotedAt?: string
}

export type ExperienceCandidateListResult = {
  ok: true
  providerId: string
  bankId: string
  mode: AcceptanceMode
  targetBotId: string
  projectKey?: string
  worktreeId?: string
  runId: string
  dispatchId: string
  items: ExperienceCandidate[]
}

export type ExperienceDecisionResult = {
  ok: true
  mode: AcceptanceMode
  item: ExperienceCandidate
}

export type ExperiencePromotionItemResult = {
  documentId: string
  decision: 'accepted'
  promotion: 'promoted' | 'failed'
  promotionError?: string
  warning?: string
  writeStatus?: ExperienceWriteStatus
}

export type ExperiencePromotionResult = {
  ok: true
  bankId: string
  dispatchId: string
  runId: string
  hasFailures: boolean
  allAcceptedPromoted: boolean
  items: ExperiencePromotionItemResult[]
}

export type ExperienceModeResult = {
  ok: true
  mode: AcceptanceMode
}

export type ExperienceDiscardItemResult = {
  documentId: string
  decision: 'rejected'
  status: 'discarded' | 'failed'
  error?: string
}

export type ExperienceDiscardResult = {
  ok: true
  bankId: string
  dispatchId: string
  runId: string
  hasFailures: boolean
  allDiscarded: boolean
  items: ExperienceDiscardItemResult[]
}

export type ExperienceAcceptanceRequest =
  | { op: 'list' }
  | { op: 'state' }
  | { op: 'decide'; documentId: string; decision: ExperienceDecisionAction }
  | { op: 'promote' }
  | { op: 'discard'; documentId?: string }
  | { op: 'getMode' }
  | { op: 'setMode'; mode: AcceptanceMode }

export type ExperienceAcceptanceResponse =
  | ExperienceCandidateListResult
  | ExperienceDecisionResult
  | ExperiencePromotionResult
  | ExperienceDiscardResult
  | ExperienceModeResult
  | ExperienceAcceptanceFailure

export type ExperienceAcceptanceCallOptions = {
  /** Ignored on purpose: identity is never read from HTTP headers. */
  headers?: Record<string, string>
}

/**
 * Independent trusted plugin configuration permission for switching the
 * review mode. It is intentionally separate from the caller's bank
 * permissions: only an authenticated user that is also allowed by this
 * trusted policy (and has bank write permission) may switch modes.
 */
export type ExperienceModeSwitchPolicy =
  | {
      allowedUserIds?: string[]
      allowAllUsers?: boolean
    }
  | ((ctx: HostTrustedContext) => boolean)

export type HindsightExperienceAcceptanceOptions = {
  client: HindsightHttpClient
  endpoint: string
  /**
   * Trusted plugin Provider binding identity (from the original host Provider
   * instance/config, never from tool parameters or HTTP headers). Defaults to
   * the built-in Hindsight binding when the host does not configure one.
   */
  providerId?: string
  resolveBankId: (botId: string) => string
  /**
   * Optional future Bot project-scope Bank mapping. Without a mapping,
   * project-scope candidates are listed/rejected as UNSUPPORTED_SCOPE on
   * promotion and never fall back to the private bank or shared KB.
   */
  resolveProjectScopeBankId?: (input: {
    targetBotId: string
    projectKey: string
  }) => string | undefined
  storage?: HindsightOutboxStorage
  storageKey?: string
  adapter?: HostTrustedContextAdapter
  modeSwitch?: ExperienceModeSwitchPolicy
  /** Bounded retry policy for NOT_READY / WRITE_INCOMPLETE promote retries. */
  promotionRetry?: { attempts?: number; delayMs?: number }
}

type PersistedDecision = {
  decision: 'accepted' | 'rejected'
  deciderKind: HostCallerKind
  deciderId: string
  mode: AcceptanceMode
  decidedAt: string
  promotion: 'pending' | 'promoted' | 'failed' | 'not_applicable'
  promotionError?: string
  promotedAt?: string
  /** Fixed original ownership recovered on every promotion retry. */
  ownership: ExperienceOwnership
}

type NamespaceState = {
  mode: AcceptanceMode
  decisions: Record<string, PersistedDecision>
}

type AcceptanceStore = {
  version: 1
  namespaces: Record<string, NamespaceState>
}

export class ExperienceRejection extends Error {
  readonly code: ExperienceAcceptanceErrorCode
  readonly documentId?: string

  constructor(code: ExperienceAcceptanceErrorCode, message: string, documentId?: string) {
    super(message)
    this.name = 'ExperienceRejection'
    this.code = code
    this.documentId = documentId
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasBankReadPermission(permissions: HostTrustedContext['permissions']): boolean {
  return permissions.botPrivate !== 'none' || permissions.botProject !== 'none'
}

function hasBankWritePermission(permissions: HostTrustedContext['permissions']): boolean {
  return permissions.botPrivate === 'rw' || permissions.botProject === 'rw'
}

function parsePersistedOwnership(raw: unknown): ExperienceOwnership | null {
  if (!isRecord(raw)) {
    return null
  }
  const { providerId, bankId, botId, scope, projectKey, worktreeId, runId, dispatchId } = raw
  if (
    typeof providerId !== 'string' ||
    providerId.trim() === '' ||
    typeof bankId !== 'string' ||
    bankId.trim() === '' ||
    typeof botId !== 'string' ||
    botId.trim() === '' ||
    (scope !== 'private' && scope !== 'project') ||
    (projectKey !== undefined && (typeof projectKey !== 'string' || projectKey === '')) ||
    (worktreeId !== undefined && (typeof worktreeId !== 'string' || worktreeId === '')) ||
    typeof runId !== 'string' ||
    runId.trim() === '' ||
    typeof dispatchId !== 'string' ||
    dispatchId.trim() === ''
  ) {
    return null
  }
  if (scope === 'project' && projectKey === undefined) {
    return null
  }
  return {
    providerId,
    bankId,
    botId,
    scope,
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(worktreeId !== undefined ? { worktreeId } : {}),
    runId,
    dispatchId
  }
}

function parseStore(raw: unknown): AcceptanceStore {
  const store: AcceptanceStore = { version: 1, namespaces: {} }
  if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.namespaces)) {
    return store
  }
  for (const [namespaceKey, value] of Object.entries(raw.namespaces)) {
    if (!isRecord(value)) {
      continue
    }
    const mode: AcceptanceMode = value.mode === 'human' ? 'human' : 'bot'
    const decisions: Record<string, PersistedDecision> = {}
    if (isRecord(value.decisions)) {
      for (const [documentId, entry] of Object.entries(value.decisions)) {
        if (!isRecord(entry)) {
          continue
        }
        const decision =
          entry.decision === 'accepted' || entry.decision === 'rejected' ? entry.decision : null
        if (!decision) {
          continue
        }
        if (
          typeof entry.deciderKind !== 'string' ||
          typeof entry.deciderId !== 'string' ||
          typeof entry.decidedAt !== 'string'
        ) {
          continue
        }
        const ownership = parsePersistedOwnership(entry.ownership)
        if (!ownership) {
          continue
        }
        const deciderKind: HostCallerKind =
          entry.deciderKind === 'user'
            ? 'user'
            : entry.deciderKind === 'worker'
              ? 'worker'
              : 'bot'
        const entryMode: AcceptanceMode = entry.mode === 'human' ? 'human' : 'bot'
        const promotion =
          decision === 'rejected'
            ? 'not_applicable'
            : entry.promotion === 'promoted' ||
                entry.promotion === 'failed' ||
                entry.promotion === 'pending'
              ? entry.promotion
              : 'pending'
        decisions[documentId] = {
          decision,
          deciderKind,
          deciderId: entry.deciderId,
          mode: entryMode,
          decidedAt: entry.decidedAt,
          promotion,
          ...(typeof entry.promotionError === 'string'
            ? { promotionError: entry.promotionError }
            : {}),
          ...(typeof entry.promotedAt === 'string' ? { promotedAt: entry.promotedAt } : {}),
          ownership
        }
      }
    }
    store.namespaces[namespaceKey] = { mode, decisions }
  }
  return store
}

function parseRequest(raw: unknown): ExperienceAcceptanceRequest {
  if (!isRecord(raw) || typeof raw.op !== 'string') {
    throw new ExperienceRejection(
      'INVALID_REQUEST',
      'Request must be an object with a string op'
    )
  }
  switch (raw.op) {
    case 'list':
    case 'state':
    case 'promote':
    case 'getMode':
      return { op: raw.op }
    case 'decide': {
      if (typeof raw.documentId !== 'string' || raw.documentId.trim() === '') {
        throw new ExperienceRejection('INVALID_REQUEST', 'decide requires a non-empty documentId')
      }
      if (raw.decision !== 'accept' && raw.decision !== 'reject') {
        throw new ExperienceRejection(
          'INVALID_REQUEST',
          "decide requires decision 'accept' or 'reject'",
          raw.documentId
        )
      }
      return { op: 'decide', documentId: raw.documentId.trim(), decision: raw.decision }
    }
    case 'setMode': {
      if (raw.mode !== 'bot' && raw.mode !== 'human') {
        throw new ExperienceRejection('INVALID_REQUEST', "setMode requires mode 'bot' or 'human'")
      }
      return { op: 'setMode', mode: raw.mode }
    }
    case 'discard': {
      if (raw.documentId !== undefined) {
        if (typeof raw.documentId !== 'string' || raw.documentId.trim() === '') {
          throw new ExperienceRejection('INVALID_REQUEST', 'discard documentId must be a non-empty string')
        }
        return { op: 'discard', documentId: raw.documentId.trim() }
      }
      return { op: 'discard' }
    }
    default:
      throw new ExperienceRejection(
        'UNSUPPORTED_OPERATION',
        `Unsupported operation '${raw.op}'`
      )
  }
}

function collectTagValues(tags: string[], prefix: string): string[] {
  return tags.filter((tag) => tag.startsWith(prefix)).map((tag) => tag.slice(prefix.length))
}

function parseCandidateOwnership(
  ctx: HostTrustedContext,
  providerId: string,
  listingBankId: string,
  tags: string[]
): ExperienceOwnership | null {
  if (!tags.includes(EXPERIENCE_WIP_TAG)) {
    return null
  }
  const scopeTags = collectTagValues(tags, 'scope:')
  if (scopeTags.length !== 1) {
    return null
  }
  const scopeValue = scopeTags[0]
  if (scopeValue === undefined) {
    return null
  }
  let scope: ExperienceScope
  let scopeProjectKey: string | undefined
  if (scopeValue === 'private') {
    scope = 'private'
  } else if (scopeValue.startsWith('project:')) {
    scope = 'project'
    scopeProjectKey = scopeValue.slice('project:'.length)
    if (scopeProjectKey === '') {
      return null
    }
  } else {
    return null
  }
  const providerTags = collectTagValues(tags, 'provider:')
  if (providerTags.length !== 1 || providerTags[0] !== providerId) {
    return null
  }
  const botTags = collectTagValues(tags, 'bot:')
  if (botTags.length !== 1 || botTags[0] !== ctx.targetBotId) {
    return null
  }
  const bankTags = collectTagValues(tags, 'bank:')
  if (bankTags.length !== 1 || bankTags[0] !== listingBankId) {
    return null
  }
  const runTags = collectTagValues(tags, 'run:')
  if (runTags.length !== 1 || runTags[0] !== ctx.runId) {
    return null
  }
  const dispatchTags = collectTagValues(tags, 'dispatch:')
  if (dispatchTags.length !== 1 || dispatchTags[0] !== ctx.dispatchId) {
    return null
  }
  const projectTags = collectTagValues(tags, 'project:')
  let projectKey: string | undefined
  if (ctx.projectKey !== undefined) {
    // Development documents no longer carry `project:<key>` (it is added at
    // promote time); legacy development documents still carry it. Accept
    // zero project tags or exactly the current project key.
    if (
      projectTags.length > 1 ||
      (projectTags.length === 1 && projectTags[0] !== ctx.projectKey)
    ) {
      return null
    }
    projectKey = ctx.projectKey
  } else if (projectTags.length !== 0) {
    return null
  }
  const worktreeTags = collectTagValues(tags, 'worktree:')
  let worktreeId: string | undefined
  if (ctx.worktreeId !== undefined) {
    // Accept the new batch-scoped tag `worktree:<id>:<run>` and the legacy
    // `worktree:<id>` tag from historical documents.
    if (
      worktreeTags.length !== 1 ||
      (worktreeTags[0] !== `${ctx.worktreeId}:${ctx.runId}` &&
        worktreeTags[0] !== ctx.worktreeId)
    ) {
      return null
    }
    worktreeId = ctx.worktreeId
  } else if (worktreeTags.length !== 0) {
    return null
  }
  if (scope === 'project') {
    if (scopeProjectKey === undefined || scopeProjectKey !== projectKey) {
      return null
    }
  }
  return {
    providerId,
    bankId: listingBankId,
    botId: ctx.targetBotId,
    scope,
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(worktreeId !== undefined ? { worktreeId } : {}),
    runId: ctx.runId,
    dispatchId: ctx.dispatchId
  }
}

type PermanentOwnershipTags = {
  providerId: string
  bankId: string
  botId: string
  scope: ExperienceScope
  projectKey?: string
  dispatchId: string
}

/**
 * Parse the ownership tags that survive promotion (provider/bot/bank/scope/
 * project/dispatch) so a retry after temporary tags were removed can verify the
 * original document rather than trusting the request or current directory.
 */
function parsePermanentOwnership(
  ctx: HostTrustedContext,
  providerId: string,
  listingBankId: string,
  tags: string[]
): PermanentOwnershipTags | null {
  const scopeTags = collectTagValues(tags, 'scope:')
  if (scopeTags.length !== 1) {
    return null
  }
  const scopeValue = scopeTags[0]
  if (scopeValue === undefined) {
    return null
  }
  let scope: ExperienceScope
  let scopeProjectKey: string | undefined
  if (scopeValue === 'private') {
    scope = 'private'
  } else if (scopeValue.startsWith('project:')) {
    scope = 'project'
    scopeProjectKey = scopeValue.slice('project:'.length)
    if (scopeProjectKey === '') {
      return null
    }
  } else {
    return null
  }
  const providerTags = collectTagValues(tags, 'provider:')
  if (providerTags.length !== 1 || providerTags[0] !== providerId) {
    return null
  }
  const botTags = collectTagValues(tags, 'bot:')
  if (botTags.length !== 1 || botTags[0] !== ctx.targetBotId) {
    return null
  }
  const bankTags = collectTagValues(tags, 'bank:')
  if (bankTags.length !== 1 || bankTags[0] !== listingBankId) {
    return null
  }
  const dispatchTags = collectTagValues(tags, 'dispatch:')
  if (dispatchTags.length !== 1 || dispatchTags[0] !== ctx.dispatchId) {
    return null
  }
  const projectTags = collectTagValues(tags, 'project:')
  let projectKey: string | undefined
  if (ctx.projectKey !== undefined) {
    if (projectTags.length !== 1 || projectTags[0] !== ctx.projectKey) {
      return null
    }
    projectKey = ctx.projectKey
  } else if (projectTags.length !== 0) {
    return null
  }
  if (scope === 'project') {
    if (scopeProjectKey === undefined || scopeProjectKey !== projectKey) {
      return null
    }
  }
  return {
    providerId,
    bankId: listingBankId,
    botId: ctx.targetBotId,
    scope,
    ...(projectKey !== undefined ? { projectKey } : {}),
    dispatchId: ctx.dispatchId
  }
}

function permanentOwnershipMatches(
  permanent: PermanentOwnershipTags,
  ownership: ExperienceOwnership
): boolean {
  return (
    permanent.providerId === ownership.providerId &&
    permanent.bankId === ownership.bankId &&
    permanent.botId === ownership.botId &&
    permanent.scope === ownership.scope &&
    permanent.projectKey === ownership.projectKey &&
    permanent.dispatchId === ownership.dispatchId
  )
}

function ownershipEquals(a: ExperienceOwnership, b: ExperienceOwnership): boolean {
  return (
    a.providerId === b.providerId &&
    a.bankId === b.bankId &&
    a.botId === b.botId &&
    a.scope === b.scope &&
    a.projectKey === b.projectKey &&
    a.worktreeId === b.worktreeId &&
    a.runId === b.runId &&
    a.dispatchId === b.dispatchId
  )
}

function isWriteComplete(doc: HindsightDocumentListItem): boolean {
  // Missing write-progress fields means the server has not reported the
  // document as written yet: default to pending, never assume complete.
  if (doc.text_length === undefined || doc.memory_unit_count === undefined) {
    return false
  }
  return doc.text_length > 0 && doc.memory_unit_count > 0
}

function promotionRemovalTags(ownership: Pick<ExperienceOwnership, 'runId' | 'worktreeId'>): string[] {
  const tags = [EXPERIENCE_WIP_TAG, experienceRunTag(ownership.runId)]
  if (ownership.worktreeId !== undefined) {
    tags.push(experienceBatchTag(ownership.worktreeId, ownership.runId))
    const legacy = experienceWorktreeTag(ownership.worktreeId)
    if (!tags.includes(legacy)) {
      tags.push(legacy)
    }
  }
  return tags
}

function promotionAddTags(ownership: Pick<ExperienceOwnership, 'projectKey'>): string[] {
  return ownership.projectKey !== undefined ? [`project:${ownership.projectKey}`] : []
}

function promotionObservationScopes(
  ownership: Pick<ExperienceOwnership, 'projectKey'>
): string[][] {
  return ownership.projectKey !== undefined
    ? [[`project:${ownership.projectKey}`]]
    : [['scope:private']]
}

export class HindsightExperienceAcceptance {
  readonly storageKey: string
  readonly providerId: string
  private readonly client: HindsightHttpClient
  private readonly endpoint: string
  private readonly resolveBankId: (botId: string) => string
  private readonly resolveProjectScopeBankId: HindsightExperienceAcceptanceOptions['resolveProjectScopeBankId']
  private readonly storage: HindsightOutboxStorage
  private readonly adapter: HostTrustedContextAdapter
  private readonly modeSwitch?: ExperienceModeSwitchPolicy
  private readonly promotionRetryAttempts: number
  private readonly promotionRetryDelayMs: number

  constructor(options: HindsightExperienceAcceptanceOptions) {
    this.client = options.client
    this.endpoint = options.endpoint.replace(/\/+$/, '')
    const providerId = (options.providerId ?? DEFAULT_EXPERIENCE_PROVIDER_ID).trim()
    if (providerId === '') {
      throw new Error('Experience acceptance requires a non-empty providerId')
    }
    this.providerId = providerId
    this.resolveBankId = options.resolveBankId
    this.resolveProjectScopeBankId = options.resolveProjectScopeBankId
    this.storage = options.storage ?? createMemoryOutboxStorage()
    this.storageKey = options.storageKey ?? EXPERIENCE_ACCEPTANCE_STORAGE_KEY
    this.adapter = options.adapter ?? createHostTrustedContextAdapter()
    this.modeSwitch = options.modeSwitch
    this.promotionRetryAttempts = Math.max(1, Math.floor(options.promotionRetry?.attempts ?? 4))
    this.promotionRetryDelayMs = Math.max(0, Math.floor(options.promotionRetry?.delayMs ?? 200))
  }

  async handleHostCall(
    trustedContext: unknown,
    request: unknown,
    _options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperienceAcceptanceResponse> {
    try {
      const ctx = this.adaptTrustedContext(trustedContext)
      this.assertNotWorker(ctx)
      const parsed = parseRequest(request)
      switch (parsed.op) {
        case 'list':
        case 'state':
          return await this.listCandidatesInternal(ctx)
        case 'getMode':
          return await this.getModeInternal(ctx)
        case 'setMode':
          return await this.setModeInternal(ctx, parsed.mode)
        case 'decide':
          return await this.decideInternal(ctx, parsed.documentId, parsed.decision)
        case 'promote':
          return await this.promoteInternal(ctx)
        case 'discard':
          return await this.discardInternal(ctx, parsed.documentId)
      }
    } catch (error) {
      if (error instanceof ExperienceRejection) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.documentId !== undefined ? { documentId: error.documentId } : {})
          }
        }
      }
      throw error
    }
  }

  async listCandidates(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperienceCandidateListResult | ExperienceAcceptanceFailure> {
    return (await this.handleHostCall(trustedContext, { op: 'list' }, options)) as
      | ExperienceCandidateListResult
      | ExperienceAcceptanceFailure
  }

  async decide(
    trustedContext: unknown,
    input: { documentId: string; decision: ExperienceDecisionAction },
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperienceDecisionResult | ExperienceAcceptanceFailure> {
    return (await this.handleHostCall(
      trustedContext,
      { op: 'decide', documentId: input.documentId, decision: input.decision },
      options
    )) as ExperienceDecisionResult | ExperienceAcceptanceFailure
  }

  async promoteAccepted(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperiencePromotionResult | ExperienceAcceptanceFailure> {
    return (await this.handleHostCall(trustedContext, { op: 'promote' }, options)) as
      | ExperiencePromotionResult
      | ExperienceAcceptanceFailure
  }

  async retryPromotion(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperiencePromotionResult | ExperienceAcceptanceFailure> {
    return this.promoteAccepted(trustedContext, options)
  }

  async discardRejected(
    trustedContext: unknown,
    input: { documentId?: string } = {},
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperienceDiscardResult | ExperienceAcceptanceFailure> {
    return (await this.handleHostCall(
      trustedContext,
      { op: 'discard', ...(input.documentId !== undefined ? { documentId: input.documentId } : {}) },
      options
    )) as ExperienceDiscardResult | ExperienceAcceptanceFailure
  }

  async getMode(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperienceModeResult | ExperienceAcceptanceFailure> {
    return (await this.handleHostCall(trustedContext, { op: 'getMode' }, options)) as
      | ExperienceModeResult
      | ExperienceAcceptanceFailure
  }

  async setMode(
    trustedContext: unknown,
    mode: AcceptanceMode,
    options?: ExperienceAcceptanceCallOptions
  ): Promise<ExperienceModeResult | ExperienceAcceptanceFailure> {
    return (await this.handleHostCall(trustedContext, { op: 'setMode', mode }, options)) as
      | ExperienceModeResult
      | ExperienceAcceptanceFailure
  }

  /**
   * Check whether a trusted scope may list or call a specific tool.
   *
   * This reads only trusted context + plugin state; it never touches Hindsight
   * so tools/list filtering and call-time prechecks have zero side effects.
   */
  async checkToolAccess(
    trustedContext: unknown,
    toolName: string
  ): Promise<{ ok: true } | ExperienceAcceptanceFailure> {
    try {
      const ctx = this.adaptTrustedContext(trustedContext)
      this.assertNotWorker(ctx)
      switch (toolName) {
        case 'experience.list':
        case 'experience.getMode': {
          this.authorizeReadCaller(ctx)
          const bankId = this.resolveBankIdFor(ctx)
          const store = await this.readStore()
          const ns = this.namespaceFor(store, this.namespaceKey(bankId, ctx.projectKey), false)
          this.assertHostModeMatches(ctx, ns.mode)
          return { ok: true }
        }
        case 'experience.decide':
        case 'experience.promote': {
          const bankId = this.resolveBankIdFor(ctx)
          const store = await this.readStore()
          const ns = this.namespaceFor(store, this.namespaceKey(bankId, ctx.projectKey), false)
          this.authorizeReviewer(ctx, ns.mode)
          this.assertHostModeMatches(ctx, ns.mode)
          return { ok: true }
        }
        case 'experience.discard': {
          const bankId = this.resolveBankIdFor(ctx)
          const store = await this.readStore()
          const ns = this.namespaceFor(store, this.namespaceKey(bankId, ctx.projectKey), false)
          this.authorizeReviewer(ctx, ns.mode)
          this.assertHostModeMatches(ctx, ns.mode)
          return { ok: true }
        }
        case 'experience.setMode': {
          this.assertCanSwitchMode(ctx)
          return { ok: true }
        }
        default:
          throw new ExperienceRejection(
            'UNSUPPORTED_OPERATION',
            `Unknown experience acceptance tool: ${toolName}`
          )
      }
    } catch (error) {
      if (error instanceof ExperienceRejection) {
        return {
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(error.documentId !== undefined ? { documentId: error.documentId } : {})
          }
        }
      }
      throw error
    }
  }

  protected adaptTrustedContext(input: unknown): HostTrustedContext {
    try {
      return adaptHostTrustedContext(input, this.adapter)
    } catch (error) {
      if (error instanceof HostTrustedContextError) {
        throw new ExperienceRejection('INVALID_HOST_CONTEXT', error.message)
      }
      throw error
    }
  }

  private async readStore(): Promise<AcceptanceStore> {
    return parseStore(await this.storage.get(this.storageKey))
  }

  private async writeStore(store: AcceptanceStore): Promise<void> {
    await this.storage.set(this.storageKey, store)
  }

  private namespaceKey(bankId: string, projectKey?: string): string {
    return `${this.providerId}|${this.endpoint}|${bankId}|${projectKey ?? ''}`
  }

  private assertNotWorker(ctx: HostTrustedContext): void {
    if (ctx.caller.kind === 'worker') {
      throw new ExperienceRejection(
        'CALLER_UNAUTHORIZED',
        'Worker callers are not allowed to use the experience acceptance flow'
      )
    }
  }

  private namespaceFor(
    store: AcceptanceStore,
    key: string,
    create: boolean
  ): NamespaceState {
    const existing = store.namespaces[key]
    if (existing) {
      return existing
    }
    const fresh: NamespaceState = { mode: 'bot', decisions: {} }
    if (create) {
      store.namespaces[key] = fresh
    }
    return fresh
  }

  private resolveBankIdFor(ctx: HostTrustedContext): string {
    const bankId = this.resolveBankId(ctx.targetBotId)
    if (!bankId) {
      throw new ExperienceRejection(
        'INVALID_HOST_CONTEXT',
        'Trusted host context did not resolve to a Hindsight Bank'
      )
    }
    return bankId
  }

  private authorizeReadCaller(ctx: HostTrustedContext): void {
    if (!hasBankReadPermission(ctx.permissions)) {
      throw new ExperienceRejection(
        'PERMISSION_DENIED',
        'Current effective permissions do not include the Bot memory bank'
      )
    }
    if (ctx.caller.kind === 'bot' && ctx.caller.id !== ctx.targetBotId) {
      throw new ExperienceRejection(
        'CALLER_UNAUTHORIZED',
        'Only the dispatch-main Bot or a user reviewer may access this dispatch review'
      )
    }
  }

  private authorizeReviewer(ctx: HostTrustedContext, mode: AcceptanceMode): void {
    if (!hasBankWritePermission(ctx.permissions)) {
      throw new ExperienceRejection(
        'PERMISSION_DENIED',
        'Current effective permissions do not allow reviewing Bot memory bank experiences'
      )
    }
    if (mode === 'bot') {
      if (ctx.caller.kind !== 'bot' || ctx.caller.id !== ctx.targetBotId) {
        throw new ExperienceRejection(
          'DECIDER_UNAUTHORIZED',
          'In Bot review mode only the dispatch-main Bot may decide or promote'
        )
      }
      return
    }
    if (ctx.caller.kind !== 'user') {
      throw new ExperienceRejection(
        'DECIDER_UNAUTHORIZED',
        'In human review mode only the user may decide or promote; Bot proxy is rejected'
      )
    }
  }

  private assertHostModeMatches(ctx: HostTrustedContext, mode: AcceptanceMode): void {
    if (ctx.reviewMode !== undefined && ctx.reviewMode !== mode) {
      throw new ExperienceRejection(
        'MODE_MISMATCH',
        `Host-reported review mode '${ctx.reviewMode}' does not match plugin mode '${mode}'`
      )
    }
  }

  private async listAllDocuments(bankId: string): Promise<HindsightDocumentListItem[]> {
    const limit = 50
    const seen = new Map<string, HindsightDocumentListItem>()
    // Walk up to 1000 pages (50k documents) instead of the old 1000-document
    // hard ceiling, stopping on short pages, declared totals or no progress.
    for (let page = 0; page < 1000; page++) {
      const res = await this.client.listDocuments(bankId, { limit, offset: page * limit })
      const items = res.items ?? []
      let added = 0
      for (const item of items) {
        if (typeof item.id !== 'string' || item.id === '' || seen.has(item.id)) {
          continue
        }
        seen.set(item.id, item)
        added += 1
      }
      if (items.length < limit) {
        break
      }
      if (typeof res.total === 'number' && seen.size >= res.total) {
        break
      }
      if (added === 0) {
        break
      }
    }
    return [...seen.values()]
  }

  private async findDocumentById(
    bankId: string,
    documentId: string
  ): Promise<HindsightDocumentListItem | null> {
    const docs = await this.listAllDocuments(bankId)
    return docs.find((doc) => doc.id === documentId) ?? null
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0) {
      return Promise.resolve()
    }
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private candidateFromDoc(
    ownership: ExperienceOwnership,
    doc: HindsightDocumentListItem,
    persisted: PersistedDecision | undefined
  ): ExperienceCandidate {
    const writeStatus: ExperienceWriteStatus = isWriteComplete(doc) ? 'complete' : 'pending'
    let decision: ExperienceDecisionState = 'unselected'
    let promotion: ExperiencePromotionState = 'not_selected'
    let promotionError: string | undefined
    let decider: HostCaller | undefined
    let decidedAt: string | undefined
    let promotedAt: string | undefined
    if (persisted) {
      decision = persisted.decision
      if (persisted.decision === 'rejected') {
        promotion = 'not_applicable'
      } else {
        promotion = persisted.promotion === 'not_applicable' ? 'pending' : persisted.promotion
      }
      promotionError = persisted.promotionError
      decider = { kind: persisted.deciderKind, id: persisted.deciderId }
      decidedAt = persisted.decidedAt
      promotedAt = persisted.promotedAt
    }
    return {
      documentId: doc.id,
      bankId: ownership.bankId,
      ownership,
      tags: [...(doc.tags ?? [])],
      ...(doc.text_length !== undefined ? { textLength: doc.text_length } : {}),
      ...(doc.memory_unit_count !== undefined ? { memoryUnitCount: doc.memory_unit_count } : {}),
      writeStatus,
      decision,
      promotion,
      ...(promotionError ? { promotionError } : {}),
      ...(decider ? { decider } : {}),
      ...(decidedAt ? { decidedAt } : {}),
      ...(promotedAt ? { promotedAt } : {})
    }
  }

  private async scanBankDocuments(
    ctx: HostTrustedContext,
    privateBankId: string
  ): Promise<{ bankId: string; docs: HindsightDocumentListItem[] }[]> {
    const bankIds = [privateBankId]
    if (ctx.projectKey !== undefined && this.resolveProjectScopeBankId) {
      const mapped = this.resolveProjectScopeBankId({
        targetBotId: ctx.targetBotId,
        projectKey: ctx.projectKey
      })
      if (mapped && !bankIds.includes(mapped)) {
        bankIds.push(mapped)
      }
    }
    const scanned: { bankId: string; docs: HindsightDocumentListItem[] }[] = []
    for (const listingBankId of bankIds) {
      scanned.push({ bankId: listingBankId, docs: await this.listAllDocuments(listingBankId) })
    }
    return scanned
  }

  private buildCandidateItems(
    ctx: HostTrustedContext,
    scanned: { bankId: string; docs: HindsightDocumentListItem[] }[],
    state: NamespaceState
  ): ExperienceCandidate[] {
    const items: ExperienceCandidate[] = []
    const seen = new Set<string>()
    for (const { bankId: listingBankId, docs } of scanned) {
      for (const doc of docs) {
        const ownership = parseCandidateOwnership(
          ctx,
          this.providerId,
          listingBankId,
          doc.tags ?? []
        )
        if (!ownership) {
          continue
        }
        const key = `${listingBankId}\u0000${doc.id}`
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        items.push(this.candidateFromDoc(ownership, doc, state.decisions[doc.id]))
      }
    }
    items.sort((a, b) => a.documentId.localeCompare(b.documentId))
    return items
  }

  private async computeCandidateItems(
    ctx: HostTrustedContext,
    privateBankId: string,
    state: NamespaceState
  ): Promise<ExperienceCandidate[]> {
    const scanned = await this.scanBankDocuments(ctx, privateBankId)
    return this.buildCandidateItems(ctx, scanned, state)
  }

  /**
   * Verify persisted original ownership against the original Provider, the
   * trusted current context and the current bank/scope mapping. A mismatch
   * never falls back to another bank or to the shared knowledge base.
   */
  private checkPersistedOwnership(
    ownership: ExperienceOwnership,
    ctx: HostTrustedContext,
    privateBankId: string,
    opts: { allowCrossRun?: boolean } = {}
  ): 'ok' | 'OWNERSHIP_MISMATCH' | 'UNSUPPORTED_SCOPE' {
    if (
      ownership.providerId !== this.providerId ||
      ownership.botId !== ctx.targetBotId
    ) {
      return 'OWNERSHIP_MISMATCH'
    }
    if (!opts.allowCrossRun) {
      if (ownership.runId !== ctx.runId || ownership.dispatchId !== ctx.dispatchId) {
        return 'OWNERSHIP_MISMATCH'
      }
    }
    if (ctx.projectKey === undefined) {
      if (ownership.projectKey !== undefined) {
        return 'OWNERSHIP_MISMATCH'
      }
    } else if (ownership.projectKey !== ctx.projectKey) {
      return 'OWNERSHIP_MISMATCH'
    }
    if (!opts.allowCrossRun) {
      if (ctx.worktreeId === undefined) {
        if (ownership.worktreeId !== undefined) {
          return 'OWNERSHIP_MISMATCH'
        }
      } else if (ownership.worktreeId !== ctx.worktreeId) {
        return 'OWNERSHIP_MISMATCH'
      }
    }
    if (ownership.scope === 'private') {
      return ownership.bankId === privateBankId ? 'ok' : 'OWNERSHIP_MISMATCH'
    }
    if (ctx.projectKey === undefined || ownership.projectKey !== ctx.projectKey) {
      return 'OWNERSHIP_MISMATCH'
    }
    const mappedBankId = this.resolveProjectScopeBankId?.({
      targetBotId: ctx.targetBotId,
      projectKey: ctx.projectKey
    })
    if (!mappedBankId) {
      return 'UNSUPPORTED_SCOPE'
    }
    return mappedBankId === ownership.bankId ? 'ok' : 'OWNERSHIP_MISMATCH'
  }

  private async listCandidatesInternal(
    ctx: HostTrustedContext
  ): Promise<ExperienceCandidateListResult> {
    this.authorizeReadCaller(ctx)
    const bankId = this.resolveBankIdFor(ctx)
    const store = await this.readStore()
    const ns = this.namespaceFor(store, this.namespaceKey(bankId, ctx.projectKey), false)
    const items = await this.computeCandidateItems(ctx, bankId, ns)
    return {
      ok: true,
      providerId: this.providerId,
      bankId,
      mode: ns.mode,
      targetBotId: ctx.targetBotId,
      ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
      ...(ctx.worktreeId !== undefined ? { worktreeId: ctx.worktreeId } : {}),
      runId: ctx.runId,
      dispatchId: ctx.dispatchId,
      items
    }
  }

  private async getModeInternal(ctx: HostTrustedContext): Promise<ExperienceModeResult> {
    this.authorizeReadCaller(ctx)
    const bankId = this.resolveBankIdFor(ctx)
    const store = await this.readStore()
    const ns = this.namespaceFor(store, this.namespaceKey(bankId, ctx.projectKey), false)
    return { ok: true, mode: ns.mode }
  }

  private isModeSwitchAuthorized(ctx: HostTrustedContext): boolean {
    const policy = this.modeSwitch
    if (!policy) {
      return false
    }
    if (typeof policy === 'function') {
      try {
        return policy(ctx) === true
      } catch {
        return false
      }
    }
    if (policy.allowAllUsers === true) {
      return true
    }
    return Array.isArray(policy.allowedUserIds) && policy.allowedUserIds.includes(ctx.caller.id)
  }

  private assertCanSwitchMode(ctx: HostTrustedContext): void {
    if (!hasBankWritePermission(ctx.permissions)) {
      throw new ExperienceRejection(
        'PERMISSION_DENIED',
        'Current effective permissions do not allow switching the experience review mode'
      )
    }
    if (ctx.caller.kind !== 'user') {
      throw new ExperienceRejection(
        'MODE_SWITCH_UNAUTHORIZED',
        'Only an authenticated user with independent configuration permission may switch the review mode; Bot and Worker cannot switch themselves'
      )
    }
    if (!this.isModeSwitchAuthorized(ctx)) {
      throw new ExperienceRejection(
        'MODE_SWITCH_UNAUTHORIZED',
        'The authenticated user is not allowed by trusted plugin configuration to switch the review mode'
      )
    }
  }

  private async setModeInternal(
    ctx: HostTrustedContext,
    mode: AcceptanceMode
  ): Promise<ExperienceModeResult> {
    this.assertCanSwitchMode(ctx)
    const bankId = this.resolveBankIdFor(ctx)
    const store = await this.readStore()
    const key = this.namespaceKey(bankId, ctx.projectKey)
    const ns = this.namespaceFor(store, key, true)
    ns.mode = mode
    await this.writeStore(store)
    return { ok: true, mode }
  }

  private async decideInternal(
    ctx: HostTrustedContext,
    documentId: string,
    action: ExperienceDecisionAction
  ): Promise<ExperienceDecisionResult> {
    const bankId = this.resolveBankIdFor(ctx)
    const store = await this.readStore()
    const key = this.namespaceKey(bankId, ctx.projectKey)
    const ns = this.namespaceFor(store, key, false)
    const mode = ns.mode
    this.authorizeReviewer(ctx, mode)
    this.assertHostModeMatches(ctx, mode)
    const items = await this.computeCandidateItems(ctx, bankId, ns)
    const candidate = items.find((item) => item.documentId === documentId)
    if (!candidate) {
      // Distinguish a document that is not visible yet (retain still in
      // flight / not yet written) from one that exists but belongs to another
      // owner. Rejecting with NOT_READY asks the reviewer to retry later.
      const scanned = await this.scanBankDocuments(ctx, bankId)
      const existsSomewhere = scanned.some(({ docs }) =>
        docs.some((doc) => doc.id === documentId)
      )
      if (!existsSomewhere) {
        throw new ExperienceRejection(
          'NOT_READY',
          `Document '${documentId}' is not yet visible in dispatch '${ctx.dispatchId}'; wait for retain to finish and retry`,
          documentId
        )
      }
      throw new ExperienceRejection(
        'OWNERSHIP_MISMATCH',
        `Document is not a pending experience of dispatch '${ctx.dispatchId}' in this run/worktree/bank`,
        documentId
      )
    }
    const desired: 'accepted' | 'rejected' = action === 'accept' ? 'accepted' : 'rejected'
    const existing = ns.decisions[documentId]
    if (existing) {
      if (existing.decision === desired) {
        return { ok: true, mode, item: candidate }
      }
      if (existing.promotion === 'promoted') {
        throw new ExperienceRejection(
          'ALREADY_PROMOTED',
          'Cannot change the decision of an already promoted experience',
          documentId
        )
      }
    }
    const mutableNs = this.namespaceFor(store, key, true)
    const now = new Date().toISOString()
    const persisted: PersistedDecision = {
      decision: desired,
      deciderKind: ctx.caller.kind,
      deciderId: ctx.caller.id,
      mode,
      decidedAt: now,
      promotion: desired === 'accepted' ? 'pending' : 'not_applicable',
      ownership: { ...candidate.ownership }
    }
    mutableNs.decisions[documentId] = persisted
    await this.writeStore(store)
    const updated: ExperienceCandidate = {
      documentId: candidate.documentId,
      bankId: candidate.bankId,
      ownership: candidate.ownership,
      tags: candidate.tags,
      ...(candidate.textLength !== undefined ? { textLength: candidate.textLength } : {}),
      ...(candidate.memoryUnitCount !== undefined
        ? { memoryUnitCount: candidate.memoryUnitCount }
        : {}),
      writeStatus: candidate.writeStatus,
      decision: desired,
      promotion: desired === 'accepted' ? 'pending' : 'not_applicable',
      decider: { kind: ctx.caller.kind, id: ctx.caller.id },
      decidedAt: now
    }
    return { ok: true, mode, item: updated }
  }

  private async discardInternal(
    ctx: HostTrustedContext,
    documentId?: string
  ): Promise<ExperienceDiscardResult> {
    const bankId = this.resolveBankIdFor(ctx)
    const store = await this.readStore()
    const key = this.namespaceKey(bankId, ctx.projectKey)
    const ns = this.namespaceFor(store, key, false)
    this.authorizeReviewer(ctx, ns.mode)
    this.assertHostModeMatches(ctx, ns.mode)
    const targets = Object.entries(ns.decisions)
      .filter(
        ([id, entry]) =>
          entry.decision === 'rejected' && (documentId === undefined || id === documentId)
      )
      .sort(([a], [b]) => a.localeCompare(b))
    if (documentId !== undefined && targets.length === 0) {
      const existing = ns.decisions[documentId]
      if (!existing) {
        throw new ExperienceRejection(
          'INVALID_REQUEST',
          `Document '${documentId}' has no persisted acceptance decision in this namespace`,
          documentId
        )
      }
      throw new ExperienceRejection(
        'INVALID_REQUEST',
        `Document '${documentId}' is not a rejected experience; only rejected experiences can be discarded`,
        documentId
      )
    }
    const mutableNs = this.namespaceFor(store, key, true)
    const items: ExperienceDiscardItemResult[] = []
    for (const [id, entry] of targets) {
      const ownership = entry.ownership
      const ownershipError = this.checkPersistedOwnership(ownership, ctx, bankId, {
        allowCrossRun: true
      })
      if (ownershipError !== 'ok') {
        items.push({ documentId: id, decision: 'rejected', status: 'failed', error: ownershipError })
        continue
      }
      try {
        await this.client.deleteDocument(ownership.bankId, id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        items.push({ documentId: id, decision: 'rejected', status: 'failed', error: message })
        continue
      }
      delete mutableNs.decisions[id]
      await this.writeStore(store)
      items.push({ documentId: id, decision: 'rejected', status: 'discarded' })
    }
    const hasFailures = items.some((item) => item.status === 'failed')
    return {
      ok: true,
      bankId,
      dispatchId: ctx.dispatchId,
      runId: ctx.runId,
      hasFailures,
      allDiscarded: !hasFailures,
      items
    }
  }

  private async promoteInternal(ctx: HostTrustedContext): Promise<ExperiencePromotionResult> {
    const bankId = this.resolveBankIdFor(ctx)
    const store = await this.readStore()
    const key = this.namespaceKey(bankId, ctx.projectKey)
    const ns = this.namespaceFor(store, key, false)
    const mode = ns.mode
    this.authorizeReviewer(ctx, mode)
    this.assertHostModeMatches(ctx, mode)
    const scanned = await this.scanBankDocuments(ctx, bankId)
    const items = this.buildCandidateItems(ctx, scanned, ns)
    const candidateById = new Map(items.map((item) => [item.documentId, item]))
    const allDocs = new Map<string, { doc: HindsightDocumentListItem; bankId: string }>()
    for (const { bankId: listingBankId, docs } of scanned) {
      for (const doc of docs) {
        if (typeof doc.id === 'string' && doc.id !== '') {
          allDocs.set(`${listingBankId}\u0000${doc.id}`, { doc, bankId: listingBankId })
        }
      }
    }
    const mutableNs = this.namespaceFor(store, key, true)
    const acceptedDocumentIds = Object.entries(mutableNs.decisions)
      .filter(([, entry]) => entry.decision === 'accepted')
      .map(([docId]) => docId)
      .sort((a, b) => a.localeCompare(b))
    const results: ExperiencePromotionItemResult[] = []
    const failItem = async (
      persisted: PersistedDecision,
      documentId: string,
      promotionError: string,
      writeStatus?: ExperienceWriteStatus
    ): Promise<void> => {
      persisted.promotion = 'failed'
      persisted.promotionError = promotionError
      delete persisted.promotedAt
      await this.writeStore(store)
      results.push({
        documentId,
        decision: 'accepted',
        promotion: 'failed',
        promotionError,
        ...(writeStatus !== undefined ? { writeStatus } : {})
      })
    }
    for (const documentId of acceptedDocumentIds) {
      const persisted = mutableNs.decisions[documentId]
      if (!persisted) {
        continue
      }
      const candidate = candidateById.get(documentId)
      const ownership = persisted.ownership
      const ownershipError = this.checkPersistedOwnership(ownership, ctx, bankId, {
        allowCrossRun: persisted.promotion === 'failed'
      })
      if (ownershipError !== 'ok') {
        await failItem(persisted, documentId, ownershipError, candidate?.writeStatus)
        continue
      }
      const located = allDocs.get(`${ownership.bankId}\u0000${documentId}`)
      if (persisted.promotion === 'promoted') {
        if (!located) {
          // A previously promoted document that is temporarily not listed
          // (server-side eventual consistency or transient listing error) must
          // not be demoted back to failed: keep the promoted state and warn.
          results.push({
            documentId,
            decision: 'accepted',
            promotion: 'promoted',
            warning: 'DOCUMENT_NOT_FOUND',
            writeStatus: candidate?.writeStatus ?? 'complete'
          })
          continue
        }
        const permanent = parsePermanentOwnership(
          ctx,
          this.providerId,
          located.bankId,
          located.doc.tags ?? []
        )
        if (!permanent || !permanentOwnershipMatches(permanent, ownership)) {
          await failItem(persisted, documentId, 'OWNERSHIP_MISMATCH', candidate?.writeStatus)
          continue
        }
        results.push({
          documentId,
          decision: 'accepted',
          promotion: 'promoted',
          writeStatus: candidate?.writeStatus ?? 'complete'
        })
        continue
      }
      let active = candidate
      if (!active && located) {
        // Retry an accepted document whose original run differs from the
        // current trusted context (failed promotions from an earlier run).
        const syntheticCtx: HostTrustedContext = {
          ...ctx,
          runId: ownership.runId,
          dispatchId: ownership.dispatchId,
          worktreeId: ownership.worktreeId,
          projectKey: ownership.projectKey
        }
        const retryOwnership = parseCandidateOwnership(
          syntheticCtx,
          this.providerId,
          located.bankId,
          located.doc.tags ?? []
        )
        if (retryOwnership && ownershipEquals(retryOwnership, ownership)) {
          active = this.candidateFromDoc(ownership, located.doc, persisted)
        }
      }
      if (!active) {
        if (!located) {
          await failItem(persisted, documentId, 'DOCUMENT_NOT_FOUND')
          continue
        }
        const permanent = parsePermanentOwnership(
          ctx,
          this.providerId,
          located.bankId,
          located.doc.tags ?? []
        )
        if (!permanent || !permanentOwnershipMatches(permanent, ownership)) {
          await failItem(persisted, documentId, 'OWNERSHIP_MISMATCH')
          continue
        }
        const locatedTags = located.doc.tags ?? []
        const tempTagsStillPresent =
          locatedTags.includes(EXPERIENCE_WIP_TAG) ||
          locatedTags.includes(experienceRunTag(ownership.runId)) ||
          (ownership.worktreeId !== undefined &&
            (locatedTags.includes(experienceBatchTag(ownership.worktreeId, ownership.runId)) ||
              locatedTags.includes(experienceWorktreeTag(ownership.worktreeId))))
        if (tempTagsStillPresent) {
          await failItem(persisted, documentId, 'OWNERSHIP_MISMATCH')
          continue
        }
        // The tag patch already removed temporary tags before the plugin
        // persisted its promotion state; recover as promoted without
        // re-patching and without touching any other bank/document.
        persisted.promotion = 'promoted'
        delete persisted.promotionError
        persisted.promotedAt = persisted.promotedAt ?? new Date().toISOString()
        await this.writeStore(store)
        results.push({
          documentId,
          decision: 'accepted',
          promotion: 'promoted',
          writeStatus: isWriteComplete(located.doc) ? 'complete' : 'pending'
        })
        continue
      }
      if (candidate && !ownershipEquals(active.ownership, ownership)) {
        await failItem(persisted, documentId, 'OWNERSHIP_MISMATCH', active.writeStatus)
        continue
      }
      if (ownership.scope === 'private') {
        if (ctx.permissions.botPrivate !== 'rw') {
          await failItem(persisted, documentId, 'PERMISSION_DENIED', active.writeStatus)
          continue
        }
      } else {
        if (ctx.permissions.botProject !== 'rw') {
          await failItem(persisted, documentId, 'PERMISSION_DENIED', active.writeStatus)
          continue
        }
      }
      // Bounded retry/backoff: an async retain may not have finished writing
      // the document yet (pending write status or a 404 on PATCH).
      let docState: HindsightDocumentListItem | undefined = located?.doc
      let writeStatus: ExperienceWriteStatus = active.writeStatus
      let promotedNow = false
      let finalError: { code: string; writeStatus?: ExperienceWriteStatus } | undefined
      for (let attempt = 1; attempt <= this.promotionRetryAttempts; attempt += 1) {
        if (docState) {
          writeStatus = isWriteComplete(docState) ? 'complete' : 'pending'
        }
        if (writeStatus !== 'complete') {
          if (attempt < this.promotionRetryAttempts) {
            await this.delay(this.promotionRetryDelayMs)
            docState = (await this.findDocumentById(ownership.bankId, documentId)) ?? undefined
            continue
          }
          finalError = { code: 'WRITE_INCOMPLETE', writeStatus }
          break
        }
        try {
          await this.client.updateDocumentTags(active.bankId, documentId, {
            removeTags: promotionRemovalTags(ownership),
            addTags: promotionAddTags(ownership),
            observationScopes: promotionObservationScopes(ownership)
          })
          promotedNow = true
          break
        } catch (error) {
          if (error instanceof HindsightHttpError && error.status === 404) {
            if (attempt < this.promotionRetryAttempts) {
              await this.delay(this.promotionRetryDelayMs)
              docState = (await this.findDocumentById(ownership.bankId, documentId)) ?? undefined
              continue
            }
            finalError = { code: 'NOT_READY', writeStatus }
            break
          }
          const message = error instanceof Error ? error.message : String(error)
          finalError = { code: message, writeStatus }
          break
        }
      }
      if (!promotedNow) {
        await failItem(
          persisted,
          documentId,
          finalError?.code ?? 'NOT_READY',
          finalError?.writeStatus ?? writeStatus
        )
        continue
      }
      persisted.promotion = 'promoted'
      delete persisted.promotionError
      persisted.promotedAt = new Date().toISOString()
      await this.writeStore(store)
      results.push({
        documentId,
        decision: 'accepted',
        promotion: 'promoted',
        writeStatus
      })
    }
    const hasFailures = results.some((result) => result.promotion === 'failed')
    return {
      ok: true,
      bankId,
      dispatchId: ctx.dispatchId,
      runId: ctx.runId,
      hasFailures,
      allAcceptedPromoted: !hasFailures,
      items: results
    }
  }
}
