import * as z from 'zod'
import {
  MemoryScopePermissionsSchema,
  type MemoryScopePermissions
} from './contracts/memory-providers/memory-provider-schemas.js'

/**
 * Draft assumptions for S08 host/plugin handoff.
 *
 * The Orca host has not finalized these field names yet, so the plugin keeps
 * the boundary configurable through HostTrustedContextFieldMap. The host MUST
 * pass this context over its trusted channel (for example, as a dedicated
 * argument), never as caller-supplied request parameters or HTTP headers.
 * Callers may only supply operation-specific values such as documentId or
 * accept/reject; identity, ownership scope, permissions and review mode are
 * always read from this trusted context and the plugin's persisted switch.
 */
export const ACCEPTANCE_MODES = ['bot', 'human'] as const
export type AcceptanceMode = (typeof ACCEPTANCE_MODES)[number]

export const HOST_CALLER_KINDS = ['user', 'bot'] as const
export type HostCallerKind = (typeof HOST_CALLER_KINDS)[number]

export type HostCaller = {
  kind: HostCallerKind
  id: string
}

export type HostTrustedContext = {
  caller: HostCaller
  /** Dispatch-main Bot / target Bot whose bank and worktree are under review. */
  targetBotId: string
  projectKey: string
  worktreeId: string
  runId: string
  dispatchId: string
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
  runId: string
  dispatchId: string
  permissions: string
  reviewMode: string
}

export const DRAFT_HOST_CONTEXT_FIELD_NAMES: HostTrustedContextFieldMap = {
  caller: 'caller',
  callerKind: 'kind',
  callerId: 'id',
  targetBotId: 'targetBotId',
  projectKey: 'projectKey',
  worktreeId: 'worktreeId',
  runId: 'runId',
  dispatchId: 'dispatchId',
  permissions: 'permissions',
  reviewMode: 'reviewMode'
}

export const HOST_TRUSTED_CONTEXT_ASSUMPTIONS = [
  'Host passes trusted context separately from the request body and HTTP headers.',
  'Field names are draft defaults and renewable through HostTrustedContextFieldMap.',
  'caller is nested under the caller field with kind/id; permissions uses the existing MemoryScopePermissions keys.',
  'Unprovided or empty worktreeId/runId/dispatchId/projectKey/targetBotId is rejected; the plugin never guesses them.',
  'reviewMode is optional on the host context; the plugin-maintained switch is authoritative for review authorization.'
] as const

const NonEmptyStringSchema = z.string().trim().min(1)

export const HostCallerSchema = z.object({
  kind: z.enum(HOST_CALLER_KINDS),
  id: NonEmptyStringSchema
})

export const HostTrustedContextSchema = z.object({
  caller: HostCallerSchema,
  targetBotId: NonEmptyStringSchema,
  projectKey: NonEmptyStringSchema,
  worktreeId: NonEmptyStringSchema,
  runId: NonEmptyStringSchema,
  dispatchId: NonEmptyStringSchema,
  permissions: MemoryScopePermissionsSchema,
  reviewMode: z.enum(ACCEPTANCE_MODES).optional()
})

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
      const candidate: Record<string, unknown> = {
        caller,
        targetBotId: readField(input, merged, 'targetBotId'),
        projectKey: readField(input, merged, 'projectKey'),
        worktreeId: readField(input, merged, 'worktreeId'),
        runId: readField(input, merged, 'runId'),
        dispatchId: readField(input, merged, 'dispatchId'),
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

export function adaptHostTrustedContext(
  input: unknown,
  adapter: HostTrustedContextAdapter = defaultAdapter
): HostTrustedContext {
  return adapter.adapt(input)
}