import type { ExperienceAcceptanceCallOptions, HindsightExperienceAcceptance } from '../experience-acceptance.js'
import type {
  AcceptanceMode,
  HostCaller,
  HostCallerKind,
  HostTrustedContext
} from '../host-trusted-context.js'
import type { MemoryScopePermissions } from '../memory-provider-spi.js'

/**
 * In-memory mock of the Orca host boundary for S08 plugin-side tests.
 *
 * The mock builds the trusted context separately from the untrusted request
 * payload and headers, mirroring the intended host contract.
 */
export type MockHostTrustedContextInput = {
  caller?: { kind?: HostCallerKind; id?: string }
  targetBotId?: string
  projectKey?: string
  worktreeId?: string
  runId?: string
  dispatchId?: string
  permissions?: Partial<MemoryScopePermissions>
  reviewMode?: AcceptanceMode
}

export const DEFAULT_MOCK_HOST_PERMISSIONS: MemoryScopePermissions = {
  botPrivate: 'rw',
  botProject: 'rw',
  projectShared: 'none',
  sessionScratch: 'rw'
}

export function createMockHostTrustedContext(
  overrides: MockHostTrustedContextInput = {}
): HostTrustedContext {
  const caller: HostCaller = {
    kind: overrides.caller?.kind ?? 'bot',
    id: overrides.caller?.id ?? 'bot-main'
  }
  return {
    caller,
    targetBotId: overrides.targetBotId ?? 'bot-main',
    projectKey: overrides.projectKey ?? 'proj-alpha',
    worktreeId: overrides.worktreeId ?? 'W1',
    runId: overrides.runId ?? 'R1',
    dispatchId: overrides.dispatchId ?? 'D1',
    permissions: {
      ...DEFAULT_MOCK_HOST_PERMISSIONS,
      ...(overrides.permissions ?? {})
    },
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
    mode: AcceptanceMode,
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