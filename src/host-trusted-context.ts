import * as z from 'zod'
import {
  MemoryScopePermissionsSchema,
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
  targetBotId: 'botId',
  projectKey: 'projectKey',
  worktreeId: 'worktreeId',
  runId: 'runId',
  dispatchId: 'dispatchId',
  permissions: 'permissions',
  reviewMode: 'reviewMode'
}

/** Host wiring draft v1 flat field names. Replaceable through the adapter. */
export const HOST_V1_FIELD_NAMES: HostTrustedContextFieldMap = DRAFT_HOST_CONTEXT_FIELD_NAMES

export const HOST_TRUSTED_CONTEXT_ASSUMPTIONS = [
  'Host passes trusted context separately from the request body and HTTP headers.',
  'Host wiring draft v1 is a flat context: botId, caller{kind,id}, four-scope permissions, optional worktreeId/runId/dispatchId; names remain replaceable through HostTrustedContextFieldMap.',
  'caller.kind is worker, bot or user; worker callers are rejected by the plugin for every acceptance operation (defense in depth behind the host entry).',
  'Acceptance operations require non-empty caller, botId, runId and dispatchId (and caller id); missing legacy/non-dispatch contexts are rejected without affecting ordinary recall/sync.',
  'projectKey and worktreeId are optional; when absent, candidates must carry no corresponding project/worktree ownership tag. The plugin never backfills them from the current directory or context.',
  'reviewMode is not sent by host v1; the plugin-maintained persisted switch is authoritative. If a trusted context carries reviewMode it is only a consistency hint and a mismatch returns MODE_MISMATCH.'
] as const

const NonEmptyStringSchema = z.string().trim().min(1)

export const HostCallerSchema = z.object({
  kind: z.enum(HOST_CALLER_KINDS),
  id: NonEmptyStringSchema
})

export const HostTrustedContextSchema = z.object({
  caller: HostCallerSchema,
  targetBotId: NonEmptyStringSchema,
  projectKey: NonEmptyStringSchema.optional(),
  worktreeId: NonEmptyStringSchema.optional(),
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
      const rawProjectKey = readField(input, merged, 'projectKey')
      const rawWorktreeId = readField(input, merged, 'worktreeId')
      const candidate: Record<string, unknown> = {
        caller,
        targetBotId: readField(input, merged, 'targetBotId'),
        ...(rawProjectKey === undefined ? {} : { projectKey: rawProjectKey }),
        ...(rawWorktreeId === undefined ? {} : { worktreeId: rawWorktreeId }),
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
