/**
 * In-memory stand-in for Orca's plugin worker host, for tests only. It mirrors the host's
 * dispatch semantics (`hostCall` round-trips for storage/settings/secrets) so a provider can be
 * activated exactly as Orca activates it, without an Orca process.
 */
import type { MemoryProvider } from '../contracts/memory-providers/index.js'
import {
  PLUGIN_EVENT_NAMES,
  PLUGIN_HOOK_NAMES,
  type PluginDisposable,
  type PluginEventName,
  type PluginHookHandler,
  type PluginHookName,
  type PluginPanelRequestHandler,
  type PluginWorkerOrcaApi,
  type PluginWorkerPanelPost
} from '../contracts/plugin-worker-api.js'

type HostCall = (
  method: string,
  params?: unknown,
  options?: { signal?: AbortSignal }
) => Promise<unknown>
type DataListener = (change: { key: string }) => void

const BRIDGE_NAME = /^[A-Za-z0-9_.:-]{1,128}$/

/** Host methods this harness answers; `orca.host.has` consults it. */
const HOST_METHODS: ReadonlySet<string> = new Set([
  'storage.get',
  'storage.set',
  'storage.delete',
  'storage.keys',
  'settings.get',
  'settings.set',
  'secrets.get',
  'secrets.set',
  'secrets.delete'
])

/** The tables the host dispatches from; this harness only fills them. */
export type PluginWorkerApiTables = {
  commands: Map<string, (args: unknown, context: { signal: AbortSignal }) => unknown>
  events: Map<string, Set<(payload: unknown) => void | Promise<void>>>
  hooks: Map<PluginHookName, Set<PluginHookHandler>>
  panelRequests: Map<string, PluginPanelRequestHandler>
  dataListeners: Record<'storage' | 'settings', Set<DataListener>>
  memoryProviders: Map<string, MemoryProvider>
}

export function createPluginWorkerApiTables(): PluginWorkerApiTables {
  return {
    commands: new Map(),
    events: new Map(),
    hooks: new Map(),
    panelRequests: new Map(),
    dataListeners: { storage: new Set(), settings: new Set() },
    memoryProviders: new Map()
  }
}

function field(result: unknown, name: string): unknown {
  return typeof result === 'object' && result !== null && name in result
    ? Object.getOwnPropertyDescriptor(result, name)?.value
    : undefined
}

function addTo<T>(set: Set<T>, entry: T): PluginDisposable {
  set.add(entry)
  return { dispose: () => void set.delete(entry) }
}

export function createPluginWorkerOrcaApi(input: {
  tables: PluginWorkerApiTables
  hostCall: HostCall
  postToPanels?: (post: PluginWorkerPanelPost) => void
  log?: (message: string) => void
  grantedCapabilities?: readonly string[]
}): PluginWorkerOrcaApi {
  const { tables, hostCall } = input
  const ok = async (method: string, params: unknown): Promise<void> => {
    await hostCall(method, params)
  }

  return Object.freeze({
    api: Object.freeze({ major: 1, minor: 0 }),
    commands: Object.freeze({
      register(
        commandId: string,
        handler: (args: unknown, context: { signal: AbortSignal }) => unknown
      ) {
        tables.commands.set(commandId, handler)
        return {
          dispose: () => {
            if (tables.commands.get(commandId) === handler) {
              tables.commands.delete(commandId)
            }
          }
        }
      }
    }),
    events: Object.freeze({
      on(event: PluginEventName, handler: (payload: unknown) => void | Promise<void>) {
        if (!PLUGIN_EVENT_NAMES.includes(event)) {
          throw new TypeError(`orca.events.on: unknown event ${String(event)}`)
        }
        const handlers = tables.events.get(event) ?? new Set()
        tables.events.set(event, handlers)
        return addTo(handlers, handler)
      }
    }),
    hooks: Object.freeze({
      on(event: PluginHookName, handler: PluginHookHandler) {
        if (!PLUGIN_HOOK_NAMES.includes(event)) {
          throw new TypeError(`orca.hooks.on: unknown hook ${String(event)}`)
        }
        if (typeof handler !== 'function') {
          throw new TypeError('orca.hooks.on needs a handler function')
        }
        const handlers = tables.hooks.get(event) ?? new Set()
        tables.hooks.set(event, handlers)
        return addTo(handlers, handler)
      }
    }),
    host: Object.freeze({
      call: (method: string, params?: unknown, options?: { signal?: AbortSignal }) =>
        hostCall(method, params, options),
      has: (method: string) => HOST_METHODS.has(method)
    }),
    panels: Object.freeze({
      handle(name: string, handler: PluginPanelRequestHandler) {
        if (!BRIDGE_NAME.test(name)) {
          throw new TypeError(`orca.panels.handle: invalid name ${name}`)
        }
        if (typeof handler !== 'function') {
          throw new TypeError('orca.panels.handle needs a handler function')
        }
        tables.panelRequests.set(name, handler)
        return {
          dispose: () => {
            if (tables.panelRequests.get(name) === handler) {
              tables.panelRequests.delete(name)
            }
          }
        }
      },
      post(event: string, payload?: unknown, options?: { panel?: string }) {
        if (!BRIDGE_NAME.test(event)) {
          throw new TypeError(`orca.panels.post: invalid event ${event}`)
        }
        input.postToPanels?.({
          event,
          payload,
          ...(options?.panel ? { panel: options.panel } : {})
        })
      }
    }),
    storage: Object.freeze({
      get: async (key: string) => field(await hostCall('storage.get', { key }), 'value') ?? null,
      set: (key: string, value: unknown) => ok('storage.set', { key, value }),
      delete: (key: string) => ok('storage.delete', { key }),
      keys: async () => {
        const keys = field(await hostCall('storage.keys'), 'keys')
        return Array.isArray(keys) ? keys.filter((key) => typeof key === 'string') : []
      },
      onDidChange: (listener: DataListener) => addTo(tables.dataListeners.storage, listener)
    }),
    settings: Object.freeze({
      get: async (key?: string) => {
        const raw = field(await hostCall('settings.get'), 'settings')
        const settings = typeof raw === 'object' && raw !== null ? { ...raw } : {}
        return key === undefined ? settings : field(settings, key)
      },
      set: (key: string, value: unknown) => ok('settings.set', { key, value }),
      onDidChange: (listener: DataListener) => addTo(tables.dataListeners.settings, listener)
    }),
    secrets: Object.freeze({
      get: async (key: string) => {
        const value = field(await hostCall('secrets.get', { key }), 'value')
        return typeof value === 'string' ? value : null
      },
      set: (key: string, value: string) => ok('secrets.set', { key, value }),
      delete: (key: string) => ok('secrets.delete', { key })
    }),
    memoryProviders: Object.freeze({
      register(provider: MemoryProvider) {
        if (!provider?.descriptor?.id) {
          throw new TypeError('orca.memoryProviders.register requires provider.descriptor.id')
        }
        const id = provider.descriptor.id
        tables.memoryProviders.set(id, provider)
        return {
          dispose: () => {
            if (tables.memoryProviders.get(id) === provider) {
              tables.memoryProviders.delete(id)
            }
          }
        }
      }
    }),
    grantedCapabilities: Object.freeze([...(input.grantedCapabilities ?? [])]),
    log: (message: string) => input.log?.(String(message))
  })
}
