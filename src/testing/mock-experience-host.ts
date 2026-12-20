import type {
  ExperienceAcceptanceCallOptions,
  HindsightExperienceAcceptance
} from '../experience-acceptance.js'
import type {
  MemoryChatVisibility,
  MemoryScopeContext,
  MemoryScopePermissions
} from '../memory-provider-spi.js'

/**
 * In-memory mock of the Orca host boundary for S08 plugin-side tests.
 *
 * Mirrors the host wiring draft v1: the host reads the trusted
 * MemoryScopeContext, resolves the original dispatch record inside the host
 * (resolveDispatchMemoryTools), and passes a flat v1 trusted context (botId,
 * caller{kind,id}, four-scope permissions, optional project/worktree/run/
 * dispatch) separately from the untrusted request body and headers.
 *
 * The host entry helper also models pre-plugin rejection: rejected callers
 * never forward to the plugin, and host errors use
 * { ok:false, code:"FORBIDDEN", reason, status?, message }.
 */
export type MockHostCallerKind = 'worker' | 'bot' | 'user'
export type MockHostCaller = { kind: MockHostCallerKind; id: string }
export type MockHostSessionRole = MemoryScopeContext['sessionRole']
export type MockHostReviewMode = 'bot' | 'human'

export type MockHostV1Context = {
  /** Target dispatch main Bot (host v1 flat field). */
  botId: string
  botName: string
  actorId: string
  projectKey?: string
  projectName?: string
  repoRoot?: string
  worktreeId?: string
  runId?: string
  dispatchId?: string
  isMainWorktree?: boolean
  branch?: string
  sessionId: string
  lineageRootId: string
  sessionRole: MockHostSessionRole
  permissions: MemoryScopePermissions
  chatVisibility?: MemoryChatVisibility
  isSharedChannel?: boolean
  externalWorkspaceId?: string
  externalChannelId?: string
  requesterId?: string
  isOwnerRequester?: boolean
  /** Optional so tests can model legacy/partial contexts and missing caller. */
  caller?: MockHostCaller
  /** Not passed by host v1; kept only to test optional consistency hint behavior. */
  reviewMode?: MockHostReviewMode
}

export type MockHostTrustedContextInput = {
  botId?: string
  /** Accepted as an input alias; output is always the host v1 `botId` field. */
  targetBotId?: string
  botName?: string
  actorId?: string
  projectKey?: string | null
  projectName?: string
  repoRoot?: string
  worktreeId?: string | null
  runId?: string | null
  dispatchId?: string | null
  isMainWorktree?: boolean | null
  branch?: string | null
  sessionId?: string
  lineageRootId?: string
  sessionRole?: MockHostSessionRole
  permissions?: Partial<MemoryScopePermissions>
  chatVisibility?: MemoryChatVisibility
  isSharedChannel?: boolean
  externalWorkspaceId?: string
  externalChannelId?: string
  requesterId?: string
  isOwnerRequester?: boolean
  caller?: { kind?: MockHostCallerKind; id?: string } | null
  reviewMode?: MockHostReviewMode
}

export const DEFAULT_MOCK_HOST_PERMISSIONS: MemoryScopePermissions = {
  botPrivate: 'rw',
  botProject: 'rw',
  projectShared: 'none',
  sessionScratch: 'rw'
}

/** Redacted host v1 released-session permission samples. */
export const HOST_V1_BOT_PERMISSIONS: MemoryScopePermissions = {
  botPrivate: 'rw',
  botProject: 'rw',
  projectShared: 'ro',
  sessionScratch: 'none'
}

export const HOST_V1_USER_PERMISSIONS: MemoryScopePermissions = {
  botPrivate: 'rw',
  botProject: 'rw',
  projectShared: 'ro',
  sessionScratch: 'none'
}

function optionalOverride(
  input: MockHostTrustedContextInput,
  key: 'projectKey' | 'worktreeId' | 'runId' | 'dispatchId',
  fallback: string | undefined
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(input, key)) {
    const value = input[key]
    if (value === null) {
      return undefined
    }
    if (typeof value === 'string') {
      return value
    }
  }
  return fallback
}

export function createMockHostTrustedContext(
  overrides: MockHostTrustedContextInput = {}
): MockHostV1Context {
  const botId = overrides.botId ?? overrides.targetBotId ?? 'bot-main'
  const callerInput = overrides.caller
  const callerKind = callerInput?.kind ?? 'bot'
  const caller: MockHostCaller | undefined =
    callerInput === null
      ? undefined
      : {
          kind: callerKind,
          id:
            callerInput?.id ??
            (callerKind === 'user'
              ? 'user-reviewer'
              : callerKind === 'worker'
                ? 'worker-codex-d1'
                : botId)
        }
  const projectKey = optionalOverride(overrides, 'projectKey', 'proj-alpha')
  const worktreeId = optionalOverride(overrides, 'worktreeId', 'W1')
  const runId = optionalOverride(overrides, 'runId', 'R1')
  const dispatchId = optionalOverride(overrides, 'dispatchId', 'D1')
  const isMainWorktree =
    Object.prototype.hasOwnProperty.call(overrides, 'isMainWorktree')
      ? overrides.isMainWorktree === null
        ? undefined
        : (overrides.isMainWorktree ?? undefined)
      : undefined
  const branch =
    Object.prototype.hasOwnProperty.call(overrides, 'branch')
      ? overrides.branch === null
        ? undefined
        : typeof overrides.branch === 'string'
          ? overrides.branch
          : undefined
      : undefined
  const sessionId =
    overrides.sessionId ??
    (caller?.kind === 'user'
      ? 'user-accept-home'
      : caller?.kind === 'worker'
        ? `worker-${botId}-${runId ?? 'no-run'}-${dispatchId ?? 'no-dispatch'}`
        : `chat-${botId}-${runId ?? 'no-run'}-${dispatchId ?? 'no-dispatch'}`)
  const sessionRole: MockHostSessionRole =
    overrides.sessionRole ?? (caller?.kind === 'worker' ? 'worker-dispatch' : 'bot-chat')
  return {
    botId,
    botName: overrides.botName ?? 'Main Bot',
    actorId: overrides.actorId ?? 'user-accept',
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(overrides.projectName !== undefined ? { projectName: overrides.projectName } : {}),
    ...(overrides.repoRoot !== undefined ? { repoRoot: overrides.repoRoot } : {}),
    ...(worktreeId !== undefined ? { worktreeId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    ...(isMainWorktree !== undefined ? { isMainWorktree } : {}),
    ...(branch !== undefined ? { branch } : {}),
    sessionId,
    lineageRootId: overrides.lineageRootId ?? sessionId,
    sessionRole,
    permissions: {
      ...DEFAULT_MOCK_HOST_PERMISSIONS,
      ...(overrides.permissions ?? {})
    },
    ...(overrides.chatVisibility !== undefined
      ? { chatVisibility: overrides.chatVisibility }
      : {}),
    ...(overrides.isSharedChannel !== undefined
      ? { isSharedChannel: overrides.isSharedChannel }
      : {}),
    ...(overrides.externalWorkspaceId !== undefined
      ? { externalWorkspaceId: overrides.externalWorkspaceId }
      : {}),
    ...(overrides.externalChannelId !== undefined
      ? { externalChannelId: overrides.externalChannelId }
      : {}),
    ...(overrides.requesterId !== undefined ? { requesterId: overrides.requesterId } : {}),
    ...(overrides.isOwnerRequester !== undefined
      ? { isOwnerRequester: overrides.isOwnerRequester }
      : {}),
    ...(caller ? { caller } : {}),
    ...(overrides.reviewMode ? { reviewMode: overrides.reviewMode } : {})
  }
}

export type MockHostChannel = {
  trustedContext: typeof createMockHostTrustedContext
  call(
    trustedContext: unknown,
    request: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): ReturnType<HindsightExperienceAcceptance['handleHostCall']>
  list(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): ReturnType<HindsightExperienceAcceptance['listCandidates']>
  decide(
    trustedContext: unknown,
    documentId: string,
    decision: 'accept' | 'reject',
    options?: ExperienceAcceptanceCallOptions
  ): ReturnType<HindsightExperienceAcceptance['decide']>
  promote(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): ReturnType<HindsightExperienceAcceptance['promoteAccepted']>
  getMode(
    trustedContext: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): ReturnType<HindsightExperienceAcceptance['getMode']>
  setMode(
    trustedContext: unknown,
    mode: MockHostReviewMode,
    options?: ExperienceAcceptanceCallOptions
  ): ReturnType<HindsightExperienceAcceptance['setMode']>
}

export function createMockHostChannel(acceptance: HindsightExperienceAcceptance): MockHostChannel {
  return {
    trustedContext: createMockHostTrustedContext,
    call: (trustedContext, request, options) =>
      acceptance.handleHostCall(trustedContext, request, options),
    list: (trustedContext, options) => acceptance.listCandidates(trustedContext, options),
    decide: (trustedContext, documentId, decision, options) =>
      acceptance.decide(trustedContext, { documentId, decision }, options),
    promote: (trustedContext, options) => acceptance.promoteAccepted(trustedContext, options),
    getMode: (trustedContext, options) => acceptance.getMode(trustedContext, options),
    setMode: (trustedContext, mode, options) => acceptance.setMode(trustedContext, mode, options)
  }
}

export type MockHostDispatchRecord = {
  dispatchId: string
  botId: string
  runId: string
  worktreeId?: string
  projectKey?: string
}

export const MOCK_HOST_DEFAULT_DISPATCH_RECORDS: MockHostDispatchRecord[] = [
  {
    dispatchId: 'D1',
    botId: 'bot-main',
    runId: 'R1',
    worktreeId: 'W1',
    projectKey: 'proj-alpha'
  },
  {
    dispatchId: 'D2',
    botId: 'bot-main',
    runId: 'R1',
    worktreeId: 'W1',
    projectKey: 'proj-alpha'
  },
  {
    dispatchId: 'D3',
    botId: 'bot-main',
    runId: 'R2',
    worktreeId: 'W1',
    projectKey: 'proj-alpha'
  },
  {
    dispatchId: 'D4',
    botId: 'bot-main',
    runId: 'R4',
    worktreeId: 'W2',
    projectKey: 'proj-alpha'
  }
]

export const MOCK_HOST_ACCEPTANCE_TOOL_NAMES = [
  'experience.list',
  'experience.decide',
  'experience.promote',
  'experience.getMode',
  'experience.setMode'
] as const

export type MockHostEntryFailureReason =
  | 'invalid_dispatch'
  | 'invalid_caller'
  | 'worker_caller'
  | 'caller_not_allowed'
  | 'project_not_authorized'
  | 'provider_unavailable'
  | 'tools_unavailable'
  | 'invalid_credential'
  | 'revoked'
  | 'impersonation'

export type MockHostEntryFailure = {
  ok: false
  code: 'FORBIDDEN'
  reason: MockHostEntryFailureReason
  status: number
  message: string
}

export type MockHostEntryInput = {
  targetDispatchId: string
  caller?: MockHostCaller | null
  permissions?: Partial<MemoryScopePermissions>
  session?: {
    sessionId?: string
    actorId?: string
    sessionRole?: MockHostSessionRole
  }
  credential?: 'valid' | 'expired' | 'revoked' | 'impersonated'
  authorizedProjectKeys?: string[]
  /** Simulates revoking the main Bot's route while a user keeps own auth. */
  botAccessRevoked?: boolean
}

export type MockHostEntrySuccess = {
  ok: true
  ctx: MockHostV1Context
  tools: string[]
  dispatchId: string
  runId: string
  worktreeId?: string
}

export type MockHostEntryResolution = MockHostEntrySuccess | MockHostEntryFailure

function entryRejection(
  reason: MockHostEntryFailureReason,
  status: number,
  message: string
): MockHostEntryFailure {
  return { ok: false, code: 'FORBIDDEN', reason, status, message }
}

export type MockHostEntry = {
  readonly forwardedCalls: number
  resolve(input: MockHostEntryInput): MockHostEntryResolution
  invoke(
    input: MockHostEntryInput,
    request: unknown,
    options?: ExperienceAcceptanceCallOptions
  ): Promise<{ entry: MockHostEntryFailure; result: undefined } | { entry: MockHostEntrySuccess; result: unknown }>
  reset(): void
}

/**
 * Mock host entry modelled on resolveDispatchMemoryTools:
 * - host rejects before the plugin for invalid/worker callers, revoked
 *   credentials and unknown dispatches, so the plugin is never forwarded;
 * - host resolves the original dispatch record by targetDispatchId and builds
 *   the trusted v1 context from that record (not from the caller's request);
 * - the generic plugin tool request forwards only business args; identity
 *   fields in request/headers are ignored by the plugin.
 */
export function createMockHostEntry(
  acceptance: HindsightExperienceAcceptance,
  options: { dispatchRecords?: MockHostDispatchRecord[] } = {}
): MockHostEntry {
  const records = options.dispatchRecords ?? MOCK_HOST_DEFAULT_DISPATCH_RECORDS
  let forwardedCalls = 0

  function resolve(input: MockHostEntryInput): MockHostEntryResolution {
    if (input.credential === 'expired') {
      return entryRejection('invalid_credential', 401, 'Host credential is invalid or expired')
    }
    if (input.credential === 'revoked') {
      return entryRejection('revoked', 404, 'Dispatch route has been revoked')
    }
    if (input.credential === 'impersonated') {
      return entryRejection('impersonation', 403, 'Caller identity does not match the credential')
    }
    const record = records.find((entry) => entry.dispatchId === input.targetDispatchId)
    if (!record) {
      return entryRejection(
        'invalid_dispatch',
        404,
        `Dispatch '${input.targetDispatchId}' was not found or is not released`
      )
    }
    if (!input.caller || !input.caller.id || input.caller.id.trim() === '') {
      return entryRejection('invalid_caller', 403, 'Trusted caller is missing')
    }
    if (input.caller.kind === 'worker') {
      return entryRejection(
        'worker_caller',
        403,
        'Active dispatch workers are not allowed to review acceptance'
      )
    }
    if (input.caller.kind === 'bot' && input.caller.id !== record.botId) {
      return entryRejection(
        'caller_not_allowed',
        403,
        'Only the dispatch-main Bot may review this dispatch'
      )
    }
    if (input.caller.kind === 'bot' && input.botAccessRevoked) {
      return entryRejection(
        'caller_not_allowed',
        403,
        'The dispatch-main Bot no longer has access to this dispatch'
      )
    }
    if (
      input.authorizedProjectKeys &&
      record.projectKey !== undefined &&
      !input.authorizedProjectKeys.includes(record.projectKey)
    ) {
      return entryRejection(
        'project_not_authorized',
        403,
        'Caller is not authorized for this project'
      )
    }
    const sessionId =
      input.session?.sessionId ??
      (input.caller.kind === 'user' ? 'user-accept-home' : 'chat-bot-a')
    const ctx = createMockHostTrustedContext({
      botId: record.botId,
      projectKey: record.projectKey ?? null,
      worktreeId: record.worktreeId ?? null,
      runId: record.runId,
      dispatchId: record.dispatchId,
      actorId: input.session?.actorId ?? (input.caller.kind === 'user' ? input.caller.id : 'user-accept'),
      sessionId,
      lineageRootId: sessionId,
      sessionRole: input.session?.sessionRole ?? 'bot-chat',
      permissions: input.permissions,
      caller: input.caller
    })
    return {
      ok: true,
      ctx,
      tools: [...MOCK_HOST_ACCEPTANCE_TOOL_NAMES],
      dispatchId: record.dispatchId,
      runId: record.runId,
      ...(record.worktreeId !== undefined ? { worktreeId: record.worktreeId } : {})
    }
  }

  return {
    get forwardedCalls() {
      return forwardedCalls
    },
    resolve,
    async invoke(input, request, callOptions) {
      const entry = resolve(input)
      if (!entry.ok) {
        return { entry, result: undefined }
      }
      forwardedCalls += 1
      const result = await acceptance.handleHostCall(entry.ctx, request, callOptions)
      return { entry, result }
    },
    reset() {
      forwardedCalls = 0
    }
  }
}
