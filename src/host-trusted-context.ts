import {
  MEMORY_CHAT_VISIBILITIES,
  type MemoryChatVisibility,
  type MemoryScopePermissions
} from './contracts/memory-providers/memory-provider-schemas.js'

/**
 * Draft assumptions for S08 host/plugin handoff.
 *
 * The Orca host wiring draft v1 uses a flat trusted context (botId = target
 * dispatch main Bot, caller {kind,id}, four-scope permissions, optional
 * project/worktree/run/dispatch). Those names are a replaceable preset: the
 * plugin keeps the boundary configurable through HostTrustedContextFieldMap
 * and never treats caller-supplied request parameters or HTTP headers as
 * identity. Callers may only supply operation-specific values such as
 * documentId or accept/reject; identity, ownership scope and permissions are
 * always read from this trusted context and the plugin's persisted switch.
 */
export const ACCEPTANCE_MODES = ['bot', 'human'] as const
export type AcceptanceMode = (typeof ACCEPTANCE_MODES)[number]

export const HOST_CALLER_KINDS = ['worker', 'bot', 'user'] as const
export type HostCallerKind = (typeof HOST_CALLER_KINDS)[number]

const MEMORY_SCOPE_PERMISSION_VALUES = ['rw', 'ro', 'none'] as const
type MemoryScopePermission = (typeof MEMORY_SCOPE_PERMISSION_VALUES)[number]

export type HostCaller = {
  kind: HostCallerKind
  id: string
}

export type HostTrustedContext = {
  caller: HostCaller
  /** Dispatch-main Bot / target Bot whose bank and worktree are under review. */
  targetBotId: string
  /** Present only when the original retain fixed a project/worktree ownership. */
  projectKey?: string
  worktreeId?: string
  /** true = main worktree, false = development child worktree. */
  isMainWorktree?: boolean
  branch?: string
  runId: string
  dispatchId: string
  /** Chat visibility resolved by the trusted host (read-only, host controlled). */
  chatVisibility?: MemoryChatVisibility
  isSharedChannel?: boolean
  externalWorkspaceId?: string
  externalChannelId?: string
  requesterId?: string
  isOwnerRequester?: boolean
  /** Current effective permissions resolved by the trusted host. */
  permissions: MemoryScopePermissions
  /** Optional host-observed review mode; plugin's persisted switch is authoritative. */
  reviewMode?: AcceptanceMode
}

export type HostTrustedContextFieldMap = {
  caller: string
  callerKind: string
  callerId: string
  targetBotId: string
  projectKey: string
  worktreeId: string
  isMainWorktree: string
  branch: string
  runId: string
  dispatchId: string
  chatVisibility: string
  isSharedChannel: string
  externalWorkspaceId: string
  externalChannelId: string
  requesterId: string
  isOwnerRequester: string
  permissions: string
  reviewMode: string
}

export const DRAFT_HOST_CONTEXT_FIELD_NAMES: HostTrustedContextFieldMap = {
  caller: 'caller',
  callerKind: 'kind',
  callerId: 'id',
  targetBotId: 'botId',
  projectKey: 'projectKey',
  worktreeId: 'worktreeId',
  isMainWorktree: 'isMainWorktree',
  branch: 'branch',
  runId: 'runId',
  dispatchId: 'dispatchId',
  chatVisibility: 'chatVisibility',
  isSharedChannel: 'isSharedChannel',
  externalWorkspaceId: 'externalWorkspaceId',
  externalChannelId: 'externalChannelId',
  requesterId: 'requesterId',
  isOwnerRequester: 'isOwnerRequester',
  permissions: 'permissions',
  reviewMode: 'reviewMode'
}

/** Host wiring draft v1 flat field names. Replaceable through the adapter. */
export const HOST_V1_FIELD_NAMES: HostTrustedContextFieldMap = DRAFT_HOST_CONTEXT_FIELD_NAMES

export const HOST_TRUSTED_CONTEXT_ASSUMPTIONS = [
  'Host passes trusted context separately from the request body and HTTP headers.',
  'Host wiring draft v1 is a flat context: botId, caller{kind,id}, four-scope permissions, optional worktreeId/isMainWorktree/branch/runId/dispatchId; names remain replaceable through HostTrustedContextFieldMap.',
  'caller.kind is worker, bot or user; worker callers are rejected by the plugin for every acceptance operation (defense in depth behind the host entry).',
  'Acceptance operations require non-empty caller, botId, runId and dispatchId (and caller id); missing legacy/non-dispatch contexts are rejected without affecting ordinary recall/sync.',
  'projectKey and worktreeId are optional; when absent, candidates must carry no corresponding project/worktree ownership tag. The plugin never backfills them from the current directory or context.',
  'isMainWorktree and branch are optional host hints used for shared-baseline vs development-batch isolation on ordinary (non-dispatch) sessions; absent isMainWorktree is treated as main/baseline.',
  'reviewMode is not sent by host v1; the plugin-maintained persisted switch is authoritative. If a trusted context carries reviewMode it is only a consistency hint and a mismatch returns MODE_MISMATCH.'
] as const

type HostSchemaIssue = {
  path: (string | number)[]
  message: string
}

type HostSchemaResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: HostSchemaIssue[] } }

type HostSchema<T> = {
  safeParse(input: unknown): HostSchemaResult<T>
  parse(input: unknown): T
}

function receivedType(value: unknown): string {
  if (value === null) {
    return 'null'
  }
  if (Array.isArray(value)) {
    return 'array'
  }
  return typeof value
}

function pushIssue(
  issues: HostSchemaIssue[],
  path: (string | number)[],
  message: string
): void {
  issues.push({ path, message })
}

function optionList(values: readonly string[]): string {
  return values.map((entry) => `"${entry}"`).join('|')
}

function parseNonEmptyString(
  value: unknown,
  path: (string | number)[],
  issues: HostSchemaIssue[]
): string | undefined {
  if (typeof value !== 'string') {
    pushIssue(issues, path, `Invalid input: expected string, received ${receivedType(value)}`)
    return undefined
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    pushIssue(issues, path, 'Too small: expected string to have >=1 characters')
    return undefined
  }
  return trimmed
}

function isHostCallerKind(value: unknown): value is HostCallerKind {
  return typeof value === 'string' && (HOST_CALLER_KINDS as readonly string[]).includes(value)
}

function isAcceptanceMode(value: unknown): value is AcceptanceMode {
  return typeof value === 'string' && (ACCEPTANCE_MODES as readonly string[]).includes(value)
}

function isMemoryChatVisibility(value: unknown): value is MemoryChatVisibility {
  return (
    typeof value === 'string' &&
    (MEMORY_CHAT_VISIBILITIES as readonly string[]).includes(value)
  )
}

function isMemoryScopePermission(value: unknown): value is MemoryScopePermission {
  return (
    typeof value === 'string' &&
    (MEMORY_SCOPE_PERMISSION_VALUES as readonly string[]).includes(value)
  )
}

function parseHostCaller(
  value: unknown,
  path: (string | number)[],
  issues: HostSchemaIssue[]
): HostCaller | undefined {
  if (!isRecord(value)) {
    pushIssue(issues, path, `Invalid input: expected object, received ${receivedType(value)}`)
    return undefined
  }
  const kind = value.kind
  if (!isHostCallerKind(kind)) {
    pushIssue(
      issues,
      [...path, 'kind'],
      `Invalid option: expected one of ${optionList(HOST_CALLER_KINDS)}`
    )
  }
  const id = parseNonEmptyString(value.id, [...path, 'id'], issues)
  if (!isHostCallerKind(kind) || id === undefined) {
    return undefined
  }
  return { kind, id }
}

function readMemoryScopePermission(
  record: Record<string, unknown>,
  key: keyof MemoryScopePermissions,
  path: (string | number)[],
  issues: HostSchemaIssue[]
): MemoryScopePermission | undefined {
  const value = record[key]
  if (isMemoryScopePermission(value)) {
    return value
  }
  pushIssue(
    issues,
    [...path, key],
    typeof value === 'string'
      ? `Invalid option: expected one of ${optionList(MEMORY_SCOPE_PERMISSION_VALUES)}`
      : `Invalid input: expected string, received ${receivedType(value)}`
  )
  return undefined
}

function parseMemoryScopePermissions(
  value: unknown,
  path: (string | number)[],
  issues: HostSchemaIssue[]
): MemoryScopePermissions | undefined {
  if (!isRecord(value)) {
    pushIssue(issues, path, `Invalid input: expected object, received ${receivedType(value)}`)
    return undefined
  }
  const botPrivate = readMemoryScopePermission(value, 'botPrivate', path, issues)
  const botProject = readMemoryScopePermission(value, 'botProject', path, issues)
  const projectShared = readMemoryScopePermission(value, 'projectShared', path, issues)
  const sessionScratch = readMemoryScopePermission(value, 'sessionScratch', path, issues)
  if (
    botPrivate === undefined ||
    botProject === undefined ||
    projectShared === undefined ||
    sessionScratch === undefined
  ) {
    return undefined
  }
  return { botPrivate, botProject, projectShared, sessionScratch }
}

function readAcceptanceMode(
  value: unknown,
  path: (string | number)[],
  issues: HostSchemaIssue[]
): AcceptanceMode | undefined {
  if (isAcceptanceMode(value)) {
    return value
  }
  pushIssue(
    issues,
    path,
    typeof value === 'string'
      ? `Invalid option: expected one of ${optionList(ACCEPTANCE_MODES)}`
      : `Invalid input: expected string, received ${receivedType(value)}`
  )
  return undefined
}

function parseHostTrustedContext(
  value: unknown,
  issues: HostSchemaIssue[]
): HostTrustedContext | undefined {
  if (!isRecord(value)) {
    pushIssue(issues, [], `Invalid input: expected object, received ${receivedType(value)}`)
    return undefined
  }
  const caller = parseHostCaller(value.caller, ['caller'], issues)
  const targetBotId = parseNonEmptyString(value.targetBotId, ['targetBotId'], issues)
  const projectKey =
    value.projectKey === undefined
      ? undefined
      : parseNonEmptyString(value.projectKey, ['projectKey'], issues)
  const worktreeId =
    value.worktreeId === undefined
      ? undefined
      : parseNonEmptyString(value.worktreeId, ['worktreeId'], issues)
  let isMainWorktree: boolean | undefined
  if (value.isMainWorktree !== undefined) {
    if (typeof value.isMainWorktree === 'boolean') {
      isMainWorktree = value.isMainWorktree
    } else {
      pushIssue(
        issues,
        ['isMainWorktree'],
        `Invalid input: expected boolean, received ${receivedType(value.isMainWorktree)}`
      )
    }
  }
  const branch =
    value.branch === undefined
      ? undefined
      : parseNonEmptyString(value.branch, ['branch'], issues)
  const runId = parseNonEmptyString(value.runId, ['runId'], issues)
  const dispatchId = parseNonEmptyString(value.dispatchId, ['dispatchId'], issues)
  let chatVisibility: MemoryChatVisibility | undefined
  if (value.chatVisibility !== undefined) {
    if (isMemoryChatVisibility(value.chatVisibility)) {
      chatVisibility = value.chatVisibility
    } else {
      pushIssue(
        issues,
        ['chatVisibility'],
        typeof value.chatVisibility === 'string'
          ? `Invalid option: expected one of ${optionList(MEMORY_CHAT_VISIBILITIES)}`
          : `Invalid input: expected string, received ${receivedType(value.chatVisibility)}`
      )
    }
  }
  const readOptionalBoolean = (
    field: string,
    fieldPath: string
  ): boolean | undefined => {
    const raw = value[field]
    if (raw === undefined) {
      return undefined
    }
    if (typeof raw === 'boolean') {
      return raw
    }
    pushIssue(
      issues,
      [fieldPath],
      `Invalid input: expected boolean, received ${receivedType(raw)}`
    )
    return undefined
  }
  const isSharedChannel = readOptionalBoolean('isSharedChannel', 'isSharedChannel')
  const isOwnerRequester = readOptionalBoolean('isOwnerRequester', 'isOwnerRequester')
  const externalWorkspaceId =
    value.externalWorkspaceId === undefined
      ? undefined
      : parseNonEmptyString(value.externalWorkspaceId, ['externalWorkspaceId'], issues)
  const externalChannelId =
    value.externalChannelId === undefined
      ? undefined
      : parseNonEmptyString(value.externalChannelId, ['externalChannelId'], issues)
  const requesterId =
    value.requesterId === undefined
      ? undefined
      : parseNonEmptyString(value.requesterId, ['requesterId'], issues)
  const permissions = parseMemoryScopePermissions(value.permissions, ['permissions'], issues)
  const reviewMode =
    value.reviewMode === undefined
      ? undefined
      : readAcceptanceMode(value.reviewMode, ['reviewMode'], issues)
  if (
    issues.length > 0 ||
    caller === undefined ||
    targetBotId === undefined ||
    runId === undefined ||
    dispatchId === undefined ||
    permissions === undefined
  ) {
    return undefined
  }
  return {
    caller,
    targetBotId,
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(worktreeId !== undefined ? { worktreeId } : {}),
    ...(isMainWorktree !== undefined ? { isMainWorktree } : {}),
    ...(branch !== undefined ? { branch } : {}),
    runId,
    dispatchId,
    ...(chatVisibility !== undefined ? { chatVisibility } : {}),
    ...(isSharedChannel !== undefined ? { isSharedChannel } : {}),
    ...(externalWorkspaceId !== undefined ? { externalWorkspaceId } : {}),
    ...(externalChannelId !== undefined ? { externalChannelId } : {}),
    ...(requesterId !== undefined ? { requesterId } : {}),
    ...(isOwnerRequester !== undefined ? { isOwnerRequester } : {}),
    permissions,
    ...(reviewMode !== undefined ? { reviewMode } : {})
  }
}

function createHostSchema<T>(
  validate: (input: unknown, issues: HostSchemaIssue[]) => T | undefined
): HostSchema<T> {
  const safeParse = (input: unknown): HostSchemaResult<T> => {
    const issues: HostSchemaIssue[] = []
    const data = validate(input, issues)
    if (issues.length > 0 || data === undefined) {
      return { success: false, error: { issues } }
    }
    return { success: true, data }
  }
  return {
    safeParse,
    parse(input: unknown): T {
      const result = safeParse(input)
      if (!result.success) {
        const details = result.error.issues
          .map((issue) => `${issue.path.join('.') || 'context'}: ${issue.message}`)
          .join('; ')
        throw new HostTrustedContextError(`Invalid trusted host context (${details})`)
      }
      return result.data
    }
  }
}

export const HostCallerSchema: HostSchema<HostCaller> = createHostSchema((input, issues) =>
  parseHostCaller(input, [], issues)
)

export const HostTrustedContextSchema: HostSchema<HostTrustedContext> =
  createHostSchema(parseHostTrustedContext)

export class HostTrustedContextError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostTrustedContextError'
  }
}

export type HostTrustedContextAdapter = {
  fieldNames: HostTrustedContextFieldMap
  adapt(input: unknown): HostTrustedContext
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readField(
  record: Record<string, unknown>,
  fieldNames: HostTrustedContextFieldMap,
  key: keyof HostTrustedContextFieldMap
): unknown {
  return record[fieldNames[key]]
}

export function createHostTrustedContextAdapter(
  fieldNames: Partial<HostTrustedContextFieldMap> = {}
): HostTrustedContextAdapter {
  const merged: HostTrustedContextFieldMap = {
    ...DRAFT_HOST_CONTEXT_FIELD_NAMES,
    ...fieldNames
  }
  return {
    fieldNames: merged,
    adapt(input: unknown): HostTrustedContext {
      if (!isRecord(input)) {
        throw new HostTrustedContextError('Trusted host context must be an object')
      }
      const callerRaw = readField(input, merged, 'caller')
      const caller = isRecord(callerRaw)
        ? {
            kind: callerRaw[merged.callerKind],
            id: callerRaw[merged.callerId]
          }
        : undefined
      const rawReviewMode = readField(input, merged, 'reviewMode')
      const rawProjectKey = readField(input, merged, 'projectKey')
      const rawWorktreeId = readField(input, merged, 'worktreeId')
      const rawIsMainWorktree = readField(input, merged, 'isMainWorktree')
      const rawBranch = readField(input, merged, 'branch')
      const rawChatVisibility = readField(input, merged, 'chatVisibility')
      const rawIsSharedChannel = readField(input, merged, 'isSharedChannel')
      const rawExternalWorkspaceId = readField(input, merged, 'externalWorkspaceId')
      const rawExternalChannelId = readField(input, merged, 'externalChannelId')
      const rawRequesterId = readField(input, merged, 'requesterId')
      const rawIsOwnerRequester = readField(input, merged, 'isOwnerRequester')
      const candidate: Record<string, unknown> = {
        caller,
        targetBotId: readField(input, merged, 'targetBotId'),
        ...(rawProjectKey === undefined ? {} : { projectKey: rawProjectKey }),
        ...(rawWorktreeId === undefined ? {} : { worktreeId: rawWorktreeId }),
        ...(rawIsMainWorktree === undefined ? {} : { isMainWorktree: rawIsMainWorktree }),
        ...(rawBranch === undefined ? {} : { branch: rawBranch }),
        runId: readField(input, merged, 'runId'),
        dispatchId: readField(input, merged, 'dispatchId'),
        ...(rawChatVisibility === undefined ? {} : { chatVisibility: rawChatVisibility }),
        ...(rawIsSharedChannel === undefined ? {} : { isSharedChannel: rawIsSharedChannel }),
        ...(rawExternalWorkspaceId === undefined
          ? {}
          : { externalWorkspaceId: rawExternalWorkspaceId }),
        ...(rawExternalChannelId === undefined
          ? {}
          : { externalChannelId: rawExternalChannelId }),
        ...(rawRequesterId === undefined ? {} : { requesterId: rawRequesterId }),
        ...(rawIsOwnerRequester === undefined
          ? {}
          : { isOwnerRequester: rawIsOwnerRequester }),
        permissions: readField(input, merged, 'permissions'),
        ...(rawReviewMode === undefined ? {} : { reviewMode: rawReviewMode })
      }
      const parsed = HostTrustedContextSchema.safeParse(candidate)
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'context'}: ${issue.message}`)
          .join('; ')
        throw new HostTrustedContextError(`Invalid trusted host context (${issues})`)
      }
      return parsed.data
    }
  }
}

const defaultAdapter = createHostTrustedContextAdapter()

export function createHostV1ContextAdapter(
  fieldNames: Partial<HostTrustedContextFieldMap> = {}
): HostTrustedContextAdapter {
  return createHostTrustedContextAdapter({ ...HOST_V1_FIELD_NAMES, ...fieldNames })
}

export function adaptHostTrustedContext(
  input: unknown,
  adapter: HostTrustedContextAdapter = defaultAdapter
): HostTrustedContext {
  return adapter.adapt(input)
}
