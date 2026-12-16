/**
 * Orca plugin worker host contract (host API 1), mirrored from Orca `src/shared/plugins/workers`.
 * Kept structurally identical so `activate(orca)` accepts the real Orca host object unchanged.
 */
import type { MemoryProvider } from './memory-providers/index.js'

export type PluginDisposable = { dispose(): void }

export type PluginPanelCaller = {
  id: string
  surface: 'panel' | 'editor'
  contributionId: string
}

export type PluginPanelRequestHandler = (
  input: unknown,
  context: { panel: PluginPanelCaller; signal: AbortSignal }
) => unknown

/** worker → host event `panel.post`; `panel` targets one panel, else every open one. */
export type PluginWorkerPanelPost = {
  event: string
  payload?: unknown
  panel?: string
}

/** Domain events a plugin can subscribe to; closed set. */
export const PLUGIN_EVENT_NAMES = [
  'workspace.created',
  'workspace.removed',
  'agent.status.changed',
  'workspace.changed',
  'editor.typography.changed'
] as const

export type PluginEventName = (typeof PLUGIN_EVENT_NAMES)[number]

/** Points where a worker can change or stop what Orca is about to do; closed set. */
export const PLUGIN_HOOK_NAMES = [
  'terminal.send',
  'workspace.create.before',
  'workspace.create.after',
  'agent.launch.before',
  'agent.prompt.before',
  'agent.tool.before',
  'agent.tool.after',
  'editor.save.before'
] as const

export type PluginHookName = (typeof PLUGIN_HOOK_NAMES)[number]

/** What `next(event)` returns: the handler returns it to let the chain go on. */
export class PluginHookContinue {
  constructor(readonly event: unknown) {}
}

export type PluginHookNext = (event?: unknown) => PluginHookContinue
export type PluginHookHandler = (event: unknown, next: PluginHookNext) => unknown

type HostCall = (
  method: string,
  params?: unknown,
  options?: { signal?: AbortSignal }
) => Promise<unknown>
type DataListener = (change: { key: string }) => void

/** API surface handed to a plugin's `activate(orca)` export (host API 1). */
export type PluginWorkerOrcaApi = {
  api: { readonly major: number; readonly minor: number }
  commands: {
    register(
      commandId: string,
      handler: (args: unknown, context: { signal: AbortSignal }) => unknown
    ): PluginDisposable
  }
  events: {
    on(
      event: PluginEventName,
      handler: (payload: unknown) => void | Promise<void>
    ): PluginDisposable
  }
  hooks: {
    on(event: PluginHookName, handler: PluginHookHandler): PluginDisposable
  }
  host: {
    call: HostCall
    /** Whether this host implements `method` for workers. */
    has(method: string): boolean
  }
  /** The plugin's own panels and custom editors. */
  panels: {
    handle(name: string, handler: PluginPanelRequestHandler): PluginDisposable
    post(event: string, payload?: unknown, options?: { panel?: string }): void
  }
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
    keys(): Promise<string[]>
    onDidChange(listener: DataListener): PluginDisposable
  }
  settings: {
    /** Every setting, or one; declared settings read as their default until set. */
    get(key?: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    onDidChange(listener: DataListener): PluginDisposable
  }
  secrets: {
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
  }
  memoryProviders: {
    register(provider: MemoryProvider): PluginDisposable
  }
  /** Consented capability kinds (informational — the host re-gates). */
  grantedCapabilities: readonly string[]
  log(message: string): void
}
