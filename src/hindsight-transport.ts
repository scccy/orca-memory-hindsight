import { HindsightHttpError, type HindsightVersionResponse } from './hindsight-types.js'

export type RequestOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  tolerateStatuses?: number[]
}

export type HindsightClientOptions = {
  endpoint: string
  token?: string
  defaultTimeoutMs?: number
  fetchImpl?: typeof fetch
  beforeBankRequest?: (bankId: string, action: 'read' | 'write') => void
}

function combineSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timer = AbortSignal.timeout(Math.max(1, timeoutMs))
  return external ? AbortSignal.any([timer, external]) : timer
}

export function isUnroutedNotFound(body: string): boolean {
  const lower = body.toLowerCase()
  return (
    !lower.includes('bank') ||
    (lower.includes('not found') && lower.trim() === '{"detail":"not found"}')
  )
}

export class HindsightTransport {
  readonly endpoint: string
  private readonly token?: string
  private readonly defaultTimeoutMs: number
  private readonly fetchImpl: typeof fetch
  private readonly beforeBankRequest?: (bankId: string, action: 'read' | 'write') => void
  cachedVersion: HindsightVersionResponse | null = null

  constructor(options: HindsightClientOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, '')
    this.token = options.token
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 5000
    this.fetchImpl = options.fetchImpl ?? fetch
    this.beforeBankRequest = options.beforeBankRequest
  }

  guard(bankId: string, action: 'read' | 'write'): void {
    this.beforeBankRequest?.(bankId, action)
  }

  private headers(hasBody: boolean): Record<string, string> {
    const out: Record<string, string> = {}
    if (hasBody) {
      out['content-type'] = 'application/json'
    }
    if (this.token) {
      out.authorization = `Bearer ${this.token}`
    }
    return out
  }

  async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: RequestOptions = {}
  ): Promise<{ status: number; data: T | null; rawText: string }> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const response = await this.fetchImpl(`${this.endpoint}${path}`, {
      method,
      headers: this.headers(payload !== undefined),
      body: payload,
      signal: combineSignal(timeoutMs, opts.signal)
    })
    const rawText = await response.text()
    const tolerated = opts.tolerateStatuses ?? []
    if (!response.ok && response.status !== 404 && !tolerated.includes(response.status)) {
      throw new HindsightHttpError(method, path.split('?')[0], response.status, rawText)
    }
    if (response.status === 404 || !rawText) {
      return { status: response.status, data: null, rawText }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: HTTP endpoint contract defines the JSON payload shape for T
    return { status: response.status, data: JSON.parse(rawText) as T, rawText }
  }

  async health(
    opts: RequestOptions = {}
  ): Promise<{ ok: boolean; status: string; latencyMs: number }> {
    const started = performance.now()
    const res = await this.requestJson<{ status?: string }>('GET', '/health', undefined, {
      ...opts,
      tolerateStatuses: [500, 502, 503]
    })
    const latencyMs = Math.round(performance.now() - started)
    const status = res.data?.status ?? (res.status === 200 ? 'ok' : `http_${res.status}`)
    return { ok: res.status >= 200 && res.status < 300, status, latencyMs }
  }

  async version(opts: RequestOptions = {}): Promise<HindsightVersionResponse> {
    for (const path of ['/v1/version', '/version']) {
      const res = await this.requestJson<HindsightVersionResponse>('GET', path, undefined, opts)
      if (res.status !== 404 && res.data) {
        this.cachedVersion = res.data
        return res.data
      }
    }
    return {}
  }
}
