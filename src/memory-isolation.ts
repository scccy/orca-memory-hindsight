/**
 * Shared-baseline + per-batch development isolation helpers.
 *
 * - Shared baseline (main worktree / non-worktree sessions): memories carry
 *   `scope:private` (+ `project:<projectKey>` when known) and no `wip` tag.
 * - Development sessions (worker dispatch or non-main git worktree): memories
 *   carry `wip` + a batch tag (`worktree:<worktreeId>:<batch>` or `run:<runId>`)
 *   and never carry the project tag. Batch tags keep parallel worktrees and
 *   reused worktrees isolated from each other and from the baseline.
 * - Promote atomically removes the temporary tags, adds the project tag and
 *   moves the document's observations into the project scope.
 */
import type { HostTrustedContextFieldMap } from './host-trusted-context.js'
import { createHash } from 'node:crypto'
import {
  MEMORY_CHAT_VISIBILITIES,
  MEMORY_SCOPE_PERMISSIONS
} from './contracts/memory-providers/memory-scope-values.js'
import type { MemoryChatVisibility, MemoryScopePermissions } from './memory-provider-spi.js'

export const EXPERIENCE_WIP_TAG = 'wip'

/**
 * Impossible tag used for fail-closed chat contexts. It is never produced by a
 * valid read or write; any memory carrying it (or without a verified chat tag)
 * is dropped by the defensive visibility post-filter.
 */
export const CHAT_ISOLATION_DENIED_TAG = '__orca-chat-isolation-denied__'

export class ChatIsolationError extends Error {
  readonly code = 'CHAT_ISOLATION_DENIED'
  constructor(message: string) {
    super(message)
    this.name = 'ChatIsolationError'
  }
}

export type MemoryIsolationContext = {
  projectKey?: string
  worktreeId?: string
  runId?: string
  dispatchId?: string
  isMainWorktree?: boolean
  branch?: string
  /** Trusted host chat visibility (read-only; never client supplied). */
  chatVisibility?: MemoryChatVisibility
  isSharedChannel?: boolean
  externalWorkspaceId?: string
  externalChannelId?: string
  requesterId?: string
  isOwnerRequester?: boolean
  permissions?: MemoryScopePermissions
}

export type DevIsolation = {
  kind: 'dev'
  /** Batch tag: `worktree:<id>:<batch>` or `run:<runId>`. */
  batchTag: string
  projectKey?: string
  projectTag?: string
  worktreeId?: string
  runId?: string
  dispatchId?: string
  batch: string
}

export type BaselineIsolation = {
  kind: 'baseline'
  projectKey?: string
  projectTag?: string
}

export type MemoryIsolation = DevIsolation | BaselineIsolation

export type MemoryTagGroup = Record<string, unknown>

export type TagsMatchMode = 'any' | 'all' | 'any_strict' | 'all_strict' | 'exact'

/**
 * A read filter for recall/reflect/pages. When `tag_groups` is present it is
 * preferred; `tags`/`tags_match` describe the fallback accepted by servers
 * without tag_groups support. `batchTag` is used for the defensive post-filter
 * that drops `wip` memories that do not belong to the current batch.
 */
export type MemoryReadFilter = {
  tags?: string[]
  tags_match?: TagsMatchMode
  tag_groups?: MemoryTagGroup[]
  batchTag?: string
  dev: boolean
  projectKey?: string
  batchTagLabel?: string
  /** Restricted chat tag: only memories carrying exactly this tag are visible. */
  isolationTag?: string
  /** Fail-closed marker: nothing is visible through this filter. */
  denyAll?: boolean
}

export type RestrictedChatIsolation = {
  kind: 'shared-channel' | 'non-owner'
  chatVisibility: 'shared-channel' | 'non-owner'
  isolationTag: string
  permissions?: MemoryScopePermissions
  canRead: boolean
  canWrite: boolean
}

export type FailClosedChatIsolation = {
  kind: 'fail-closed'
  reason: string
}

export type ChatIsolationDecision =
  | { kind: 'baseline' }
  | FailClosedChatIsolation
  | RestrictedChatIsolation

function trimmedIdentity(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Deterministic isolation tag for a verified shared channel. */
export function sharedChannelIsolationTag(
  externalWorkspaceId: string,
  externalChannelId: string
): string {
  const digest = createHash('sha256')
    .update(`${externalWorkspaceId}\0${externalChannelId}`)
    .digest('hex')
    .slice(0, 24)
  return `shared-ch:${digest}`
}

/** Deterministic isolation tag for a verified non-owner direct chat. */
export function nonOwnerIsolationTag(
  externalWorkspaceId: string,
  externalChannelId: string,
  requesterId: string
): string {
  const digest = createHash('sha256')
    .update(`${externalWorkspaceId}\0${externalChannelId}\0${requesterId}`)
    .digest('hex')
    .slice(0, 24)
  return `nonowner:${digest}`
}

function normalizeChatVisibility(value: unknown): MemoryChatVisibility | 'invalid' | undefined {
  if (value === undefined) {
    return undefined
  }
  if (
    typeof value === 'string' &&
    (MEMORY_CHAT_VISIBILITIES as readonly string[]).includes(value)
  ) {
    return value as MemoryChatVisibility
  }
  return 'invalid'
}

/**
 * Resolve the fail-closed chat isolation decision from trusted host fields.
 *
 * - private-home (or no chat fields at all and botPrivate !== 'none'): keep the
 *   existing shared-baseline + per-worktree isolation behavior unchanged.
 * - verified shared-channel / non-owner: only a deterministic channel /
 *   requester tag, with reads/writes bounded by `sessionScratch`.
 * - unknown, missing identity fields, invalid visibility or sessionScratch
 *   'none': fail closed.
 */
export function resolveChatIsolation(ctx: MemoryIsolationContext): ChatIsolationDecision {
  const visibility = normalizeChatVisibility(ctx.chatVisibility)
  const botPrivate = ctx.permissions?.botPrivate
  if (visibility === 'private-home' && botPrivate !== 'none') {
    return { kind: 'baseline' }
  }
  if (visibility === 'private-home') {
    return { kind: 'fail-closed', reason: 'botPrivate permission is none' }
  }
  if (visibility === undefined && botPrivate !== 'none') {
    return { kind: 'baseline' }
  }
  if (visibility === 'unknown' || visibility === 'invalid' || visibility === undefined) {
    return { kind: 'fail-closed', reason: 'Chat visibility is unknown or unset' }
  }
  const workspaceId = trimmedIdentity(ctx.externalWorkspaceId)
  const channelId = trimmedIdentity(ctx.externalChannelId)
  const requesterId = trimmedIdentity(ctx.requesterId)
  if (!workspaceId || !channelId || !requesterId) {
    return {
      kind: 'fail-closed',
      reason: 'Verified chat identity (workspace, channel, requester) is incomplete'
    }
  }
  const sessionScratch = ctx.permissions?.sessionScratch ?? 'none'
  if (sessionScratch === 'none') {
    return { kind: 'fail-closed', reason: 'sessionScratch permission is none' }
  }
  if (visibility === 'shared-channel') {
    if (ctx.isSharedChannel !== true || ctx.isOwnerRequester === undefined) {
      return { kind: 'fail-closed', reason: 'Shared-channel identity is not verified' }
    }
    return {
      kind: 'shared-channel',
      chatVisibility: 'shared-channel',
      isolationTag: sharedChannelIsolationTag(workspaceId, channelId),
      ...(ctx.permissions !== undefined ? { permissions: ctx.permissions } : {}),
      canRead: sessionScratch === 'ro' || sessionScratch === 'rw',
      canWrite: sessionScratch === 'rw'
    }
  }
  if (ctx.isSharedChannel === true || ctx.isOwnerRequester !== false) {
    return { kind: 'fail-closed', reason: 'Non-owner identity is not verified' }
  }
  return {
    kind: 'non-owner',
    chatVisibility: 'non-owner',
    isolationTag: nonOwnerIsolationTag(workspaceId, channelId, requesterId),
    ...(ctx.permissions !== undefined ? { permissions: ctx.permissions } : {}),
    canRead: sessionScratch === 'ro' || sessionScratch === 'rw',
    canWrite: sessionScratch === 'rw'
  }
}

export function isRestrictedChatContext(ctx: MemoryIsolationContext): boolean {
  return resolveChatIsolation(ctx).kind !== 'baseline'
}

export function projectTagFor(projectKey: string | undefined): string | undefined {
  return projectKey ? `project:${projectKey}` : undefined
}

/** Batch tag for a worker-dispatch document (`worktree:<id>:<runId>` or `run:<runId>`). */
export function experienceBatchTag(worktreeId: string | undefined, runId: string): string {
  return worktreeId ? `worktree:${worktreeId}:${runId}` : `run:${runId}`
}

/** Legacy per-worktree tag (`worktree:<id>`) kept for historical documents. */
export function legacyWorktreeTag(worktreeId: string): string {
  return `worktree:${worktreeId}`
}

export function resolveIsolation(ctx: MemoryIsolationContext): MemoryIsolation {
  const projectTag = projectTagFor(ctx.projectKey)
  const dispatch = Boolean(ctx.runId && ctx.dispatchId)
  if (dispatch && ctx.runId) {
    const batch = ctx.runId
    return {
      kind: 'dev',
      batchTag: experienceBatchTag(ctx.worktreeId, ctx.runId),
      batch,
      ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
      ...(projectTag !== undefined ? { projectTag } : {}),
      ...(ctx.worktreeId !== undefined ? { worktreeId: ctx.worktreeId } : {}),
      runId: ctx.runId,
      dispatchId: ctx.dispatchId
    }
  }
  if (ctx.isMainWorktree === false && ctx.worktreeId) {
    const batch = ctx.runId || ctx.branch || 'dev'
    return {
      kind: 'dev',
      batchTag: `worktree:${ctx.worktreeId}:${batch}`,
      batch,
      ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
      ...(projectTag !== undefined ? { projectTag } : {}),
      worktreeId: ctx.worktreeId,
      ...(ctx.runId !== undefined ? { runId: ctx.runId } : {})
    }
  }
  return {
    kind: 'baseline',
    ...(ctx.projectKey !== undefined ? { projectKey: ctx.projectKey } : {}),
    ...(projectTag !== undefined ? { projectTag } : {})
  }
}

export function isDevIsolation(ctx: MemoryIsolationContext): boolean {
  return resolveIsolation(ctx).kind === 'dev'
}

/** Baseline tags: `scope:private` (+ `project:<projectKey>` when known) + extras. */
export function baselineRetainTags(
  ctx: Pick<MemoryIsolationContext, 'projectKey'>,
  extraTags: readonly string[] = []
): string[] {
  const tags = ['scope:private']
  const projectTag = projectTagFor(ctx.projectKey)
  if (projectTag) {
    tags.push(projectTag)
  }
  for (const tag of extraTags) {
    if (!tags.includes(tag)) {
      tags.push(tag)
    }
  }
  return tags
}

/**
 * Retain tags for ordinary (non-experience-ownership) writes:
 * - dev: `scope:private`, batch tag, optional run/dispatch, `wip`, extras;
 *   NEVER `project:<key>`.
 * - baseline: `scope:private` (+ `project:<key>`), extras.
 */
export function isolationRetainTags(
  ctx: MemoryIsolationContext,
  extraTags: readonly string[] = []
): string[] {
  const chat = resolveChatIsolation(ctx)
  if (chat.kind === 'shared-channel' || chat.kind === 'non-owner') {
    return [chat.isolationTag]
  }
  if (chat.kind === 'fail-closed') {
    return [CHAT_ISOLATION_DENIED_TAG]
  }
  const iso = resolveIsolation(ctx)
  if (iso.kind === 'baseline') {
    return baselineRetainTags(ctx, extraTags)
  }
  const tags = ['scope:private', iso.batchTag]
  if (iso.runId && !tags.includes(`run:${iso.runId}`)) {
    tags.push(`run:${iso.runId}`)
  }
  if (iso.dispatchId && !tags.includes(`dispatch:${iso.dispatchId}`)) {
    tags.push(`dispatch:${iso.dispatchId}`)
  }
  if (!tags.includes(EXPERIENCE_WIP_TAG)) {
    tags.push(EXPERIENCE_WIP_TAG)
  }
  for (const tag of extraTags) {
    if (!tags.includes(tag)) {
      tags.push(tag)
    }
  }
  return tags
}

/** Observation scopes for writes: dev keeps observations inside its batch. */
export function isolationObservationScopes(ctx: MemoryIsolationContext): string[][] {
  const chat = resolveChatIsolation(ctx)
  if (chat.kind === 'shared-channel' || chat.kind === 'non-owner') {
    return [[chat.isolationTag]]
  }
  if (chat.kind === 'fail-closed') {
    return [[CHAT_ISOLATION_DENIED_TAG]]
  }
  const iso = resolveIsolation(ctx)
  if (iso.kind === 'dev') {
    return [[iso.batchTag]]
  }
  if (iso.projectTag) {
    return [[iso.projectTag]]
  }
  return [['scope:private']]
}

function baselineTagGroup(): MemoryTagGroup {
  return {
    and: [
      { tags: ['scope:private'], match: 'any_strict' },
      { not: { tags: [EXPERIENCE_WIP_TAG], match: 'any' } }
    ]
  }
}

/**
 * Build recall/reflect read filter for the given session context.
 *
 * - dev with projectKey: OR(AND(project:<k> any_strict, NOT wip any),
 *   batchTag any_strict): the shared baseline plus the current worktree's own
 *   development memories (which carry `wip` + `batchTag`), never other
 *   worktrees' batches or unrelated `wip` documents.
 * - dev without projectKey: tags=[batchTag] + any_strict (only this batch).
 * - baseline with projectKey: AND(project:<k> any_strict, NOT wip any).
 * - baseline without projectKey (Bot Home): AND(scope:private any_strict, NOT wip any).
 *
 * The fallback fields (`tags`/`tags_match`) are used when the server rejects
 * `tag_groups`, always combined with the defensive post-filter.
 */
export function buildReadFilter(ctx: MemoryIsolationContext): MemoryReadFilter {
  const chat = resolveChatIsolation(ctx)
  if (chat.kind === 'shared-channel' || chat.kind === 'non-owner') {
    return {
      tags: [chat.isolationTag],
      tags_match: 'any_strict',
      dev: false,
      isolationTag: chat.isolationTag
    }
  }
  if (chat.kind === 'fail-closed') {
    return {
      tags: [CHAT_ISOLATION_DENIED_TAG],
      tags_match: 'any_strict',
      dev: false,
      isolationTag: CHAT_ISOLATION_DENIED_TAG,
      denyAll: true
    }
  }
  const iso = resolveIsolation(ctx)
  if (iso.kind === 'dev') {
    if (iso.projectTag) {
      return {
        tag_groups: [
          {
            or: [
              {
                and: [
                  { tags: [iso.projectTag], match: 'any_strict' },
                  { not: { tags: [EXPERIENCE_WIP_TAG], match: 'any' } }
                ]
              },
              { tags: [iso.batchTag], match: 'any_strict' }
            ]
          }
        ],
        tags: [iso.projectTag, iso.batchTag],
        tags_match: 'any_strict',
        batchTag: iso.batchTag,
        batchTagLabel: iso.batchTag,
        dev: true,
        ...(iso.projectKey !== undefined ? { projectKey: iso.projectKey } : {})
      }
    }
    return {
      tags: [iso.batchTag],
      tags_match: 'any_strict',
      batchTag: iso.batchTag,
      batchTagLabel: iso.batchTag,
      dev: true
    }
  }
  if (iso.projectTag) {
    return {
      tag_groups: [
        {
          and: [
            { tags: [iso.projectTag], match: 'any_strict' },
            { not: { tags: [EXPERIENCE_WIP_TAG], match: 'any' } }
          ]
        }
      ],
      tags: [iso.projectTag],
      tags_match: 'any_strict',
      dev: false,
      ...(iso.projectKey !== undefined ? { projectKey: iso.projectKey } : {})
    }
  }
  return {
    tag_groups: [baselineTagGroup()],
    tags: ['scope:private'],
    tags_match: 'any_strict',
    dev: false
  }
}

/** HTTP payload fragment for recall/reflect requests. */
export function readFilterPayload(filter: MemoryReadFilter): {
  tags?: string[]
  tags_match?: TagsMatchMode
  tag_groups?: MemoryTagGroup[]
} {
  if (filter.tag_groups && filter.tag_groups.length > 0) {
    return { tag_groups: filter.tag_groups }
  }
  return {
    ...(filter.tags ? { tags: filter.tags } : {}),
    ...(filter.tags_match ? { tags_match: filter.tags_match } : {})
  }
}

/** Fallback payload when tag_groups is rejected by the server. */
export function readFilterFallbackPayload(filter: MemoryReadFilter): {
  tags?: string[]
  tags_match?: TagsMatchMode
} {
  return {
    ...(filter.tags ? { tags: filter.tags } : {}),
    ...(filter.tags_match ? { tags_match: filter.tags_match } : {})
  }
}

/**
 * Defensive visibility check: `wip` memories are pending acceptance and must
 * never leak into recall/reflect/page injection or proxied MCP reads.
 */
export function isVisibleToIsolation(
  tags: readonly string[] | undefined,
  filter?: Pick<MemoryReadFilter, 'batchTag' | 'dev' | 'isolationTag' | 'denyAll'>
): boolean {
  const list = tags ?? []
  if (filter?.denyAll) {
    return false
  }
  if (filter?.isolationTag !== undefined) {
    return list.includes(filter.isolationTag) && !list.includes(EXPERIENCE_WIP_TAG)
  }
  if (!list.includes(EXPERIENCE_WIP_TAG)) {
    return true
  }
  if (!filter?.dev) {
    return false
  }
  return filter.batchTag !== undefined && list.includes(filter.batchTag)
}

export function filterVisibleByTags<T extends { tags?: string[] }>(
  items: readonly T[],
  filter: Pick<MemoryReadFilter, 'batchTag' | 'dev' | 'isolationTag' | 'denyAll'>
): T[] {
  return items.filter((item) => isVisibleToIsolation(item.tags, filter))
}

/**
 * Legacy-compatible filter helper: when only legacy `tags` are supplied, the
 * only hidden tag is wip; items with wip are dropped unless `batchTag` matches.
 */
export function filterLegacyWip<T extends { tags?: string[] }>(
  items: readonly T[],
  batchTag?: string
): T[] {
  return items.filter((item) =>
    isVisibleToIsolation(item.tags, { batchTag, dev: false })
  )
}

export function isTagGroupsUnsupportedError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const status = (error as { status?: number }).status
  const message = error.message.toLowerCase()
  if (status !== undefined && status !== 400 && status !== 422) {
    return false
  }
  return /tag_groups|tag group|tag_groups.*(unsupported|unknown|invalid)|extra fields|extra_forbidden/.test(
    message
  )
}

/** Extract isolation fields from a raw trusted/scope record using field names. */
export function isolationContextFromRawScope(
  rawScope: Record<string, unknown>,
  fields: Partial<HostTrustedContextFieldMap>
): MemoryIsolationContext {
  const readString = (key: keyof HostTrustedContextFieldMap): string | undefined => {
    const name = fields[key]
    if (!name) {
      return undefined
    }
    const value = rawScope[name]
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
  }
  const readBoolean = (key: keyof HostTrustedContextFieldMap): boolean | undefined => {
    const name = fields[key]
    if (!name) {
      return undefined
    }
    const value = rawScope[name]
    return typeof value === 'boolean' ? value : undefined
  }
  const projectKey = readString('projectKey')
  const worktreeId = readString('worktreeId')
  const runId = readString('runId')
  const dispatchId = readString('dispatchId')
  const branch = readString('branch')
  const isMainWorktree = readBoolean('isMainWorktree')
  const rawChatVisibility =
    fields.chatVisibility !== undefined ? rawScope[fields.chatVisibility] : undefined
  const chatVisibility = normalizeChatVisibility(rawChatVisibility)
  const isSharedChannel = readBoolean('isSharedChannel')
  const externalWorkspaceId = readString('externalWorkspaceId')
  const externalChannelId = readString('externalChannelId')
  const requesterId = readString('requesterId')
  const isOwnerRequester = readBoolean('isOwnerRequester')
  let permissions: MemoryScopePermissions | undefined
  if (fields.permissions !== undefined && rawScope[fields.permissions] !== undefined) {
    const rawPermissions = rawScope[fields.permissions]
    if (
      typeof rawPermissions === 'object' &&
      rawPermissions !== null &&
      !Array.isArray(rawPermissions)
    ) {
      const record = rawPermissions as Record<string, unknown>
      const permissionValue = (key: string): 'rw' | 'ro' | 'none' | undefined => {
        const value = record[key]
        return typeof value === 'string' &&
          (MEMORY_SCOPE_PERMISSIONS as readonly string[]).includes(value)
          ? (value as 'rw' | 'ro' | 'none')
          : undefined
      }
      const botPrivate = permissionValue('botPrivate')
      const botProject = permissionValue('botProject')
      const projectShared = permissionValue('projectShared')
      const sessionScratch = permissionValue('sessionScratch')
      if (
        botPrivate !== undefined &&
        botProject !== undefined &&
        projectShared !== undefined &&
        sessionScratch !== undefined
      ) {
        permissions = { botPrivate, botProject, projectShared, sessionScratch }
      } else {
        permissions = {
          botPrivate: 'none',
          botProject: 'none',
          projectShared: 'none',
          sessionScratch: 'none'
        }
      }
    } else {
      permissions = {
        botPrivate: 'none',
        botProject: 'none',
        projectShared: 'none',
        sessionScratch: 'none'
      }
    }
  }
  return {
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(worktreeId !== undefined ? { worktreeId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(isMainWorktree !== undefined ? { isMainWorktree } : {}),
    ...(chatVisibility !== undefined && chatVisibility !== 'invalid'
      ? { chatVisibility }
      : chatVisibility === 'invalid'
        ? { chatVisibility: 'unknown' as const }
        : {}),
    ...(isSharedChannel !== undefined ? { isSharedChannel } : {}),
    ...(externalWorkspaceId !== undefined ? { externalWorkspaceId } : {}),
    ...(externalChannelId !== undefined ? { externalChannelId } : {}),
    ...(requesterId !== undefined ? { requesterId } : {}),
    ...(isOwnerRequester !== undefined ? { isOwnerRequester } : {}),
    ...(permissions !== undefined ? { permissions } : {})
  }
}
