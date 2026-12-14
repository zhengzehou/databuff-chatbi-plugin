import type { Context } from '@deepseek-ai/cordis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeRoleStore,
  createRoleStore,
  probeRoleStorage,
  resetRoleStore,
  resolveRoleBackend,
  roleStorageKind,
  roleStoreDiagnostics,
} from '../src/role-store'

/**
 * Build a minimal ctx mirroring Cordis 4 service resolution.
 *
 * The `storage` property deliberately throws, reproducing the real
 * "cannot get property storage without inject" failure. The store must read
 * through `ctx.get()` instead, so this mock verifies the correct path.
 */
function ctxWithBackend(
  backend?: unknown,
  options: { registryThrows?: boolean; getThrows?: boolean; noGet?: boolean } = {},
): Context {
  const storage = backend === undefined
    ? undefined
    : {
        backend: {
          get: options.registryThrows
            ? () => { throw new Error('not registered') }
            : () => backend,
        },
      }
  const ctx: Record<string, unknown> = {
    get storage() {
      throw new Error('cannot get property "storage" without inject')
    },
  }
  if (!options.noGet) {
    ctx.get = options.getThrows
      ? () => { throw new Error('get failed') }
      : (name: string) => (name === 'storage' ? storage : undefined)
  }
  return ctx as unknown as Context
}

interface FakeBackend {
  backend: {
    kv: {
      open: ReturnType<typeof vi.fn>
    }
  }
  unit: {
    loadAll: ReturnType<typeof vi.fn>
    putRecord: ReturnType<typeof vi.fn>
    close: ReturnType<typeof vi.fn>
  }
  records: Map<string, unknown>
}

function fakeBackend(options: { failWrite?: boolean; failRead?: boolean } = {}): FakeBackend {
  const records = new Map<string, unknown>()
  const unit = {
    loadAll: vi.fn(async () => {
      if (options.failRead) throw new Error('read failed')
      return { tables: { roles: Object.fromEntries(records) }, global: null }
    }),
    putRecord: vi.fn(async (_table: string, key: string, value: unknown) => {
      if (options.failWrite) throw new Error('write failed')
      records.set(key, value)
    }),
    close: vi.fn(async () => {}),
  }
  return {
    backend: { kv: { open: vi.fn(async () => unit) } },
    unit,
    records,
  }
}

describe('role store backend detection', () => {
  beforeEach(() => {
    resetRoleStore()
  })

  it('resolves the dsh-db backend when registered', () => {
    const { backend } = fakeBackend()
    expect(resolveRoleBackend(ctxWithBackend(backend))).toBe(backend)
  })

  it('returns undefined when no backend is mounted', () => {
    expect(resolveRoleBackend(ctxWithBackend())).toBeUndefined()
  })

  it('returns undefined when the registry throws for an unknown name', () => {
    expect(resolveRoleBackend(ctxWithBackend({}, { registryThrows: true }))).toBeUndefined()
  })

  it('reads through ctx.get even when the storage property is guarded by inject', () => {
    // This is the exact production failure: ctx.storage throws, ctx.get works.
    const { backend } = fakeBackend()
    expect(resolveRoleBackend(ctxWithBackend(backend))).toBe(backend)
  })

  it('degrades to undefined when get() itself throws', () => {
    expect(resolveRoleBackend(ctxWithBackend({}, { getThrows: true }))).toBeUndefined()
  })

  it('degrades to undefined on a Cordis without the get() method', () => {
    expect(resolveRoleBackend(ctxWithBackend({}, { noGet: true }))).toBeUndefined()
  })

  it('resolves the backend via the standalone service key when the storage hub is invisible', () => {
    // Different injection scope: ctx.get('storage') is unavailable, but
    // dsh-storage-db still provides 'storage.backend.dsh-db'.
    const { backend } = fakeBackend()
    const ctx = {
      get name() { throw new Error('cannot get property "storage" without inject') },
      get: (name: string) => (name === 'storage.backend.dsh-db' ? backend : undefined),
    } as unknown as Context
    expect(resolveRoleBackend(ctx)).toBe(backend)
  })

  it('prefers the hub backend when both channels are available', () => {
    const hubBackend = fakeBackend().backend
    const directBackend = fakeBackend().backend
    const ctx = {
      get: (name: string) => {
        if (name === 'storage') {
          return { backend: { get: () => hubBackend } }
        }
        if (name === 'storage.backend.dsh-db') return directBackend
        return undefined
      },
    } as unknown as Context
    expect(resolveRoleBackend(ctx)).toBe(hubBackend)
  })

  it('records a step-by-step diagnostic when neither channel resolves', () => {
    const ctx = ctxWithBackend() // get() exists, both channels return undefined
    expect(resolveRoleBackend(ctx)).toBeUndefined()
    const d = roleStoreDiagnostics()
    expect(d.hasCtxGet).toBe(true)
    expect(d.hubService).toBe('undefined')
    expect(d.standaloneService).toBe('undefined')
    expect(d.resolved).toBe(false)
  })

  it('records the resolved channel in diagnostics', () => {
    const { backend } = fakeBackend()
    expect(resolveRoleBackend(ctxWithBackend(backend))).toBe(backend)
    expect(roleStoreDiagnostics()).toMatchObject({ hubBackend: 'registered', resolved: true })
  })
})

/** ctx that exposes only a webServer port, with no ctx.get backend at all. */
function ctxWithPort(port = 31280): Context {
  return { webServer: { port } } as unknown as Context
}

interface FetchCall { url: string; init?: RequestInit }

interface BridgeStubOptions {
  status?: { ok?: boolean; enabled?: boolean }
  put?: { ok?: boolean; written?: boolean }
  open?: { status?: number; ok?: boolean; unit?: string }
}

/** Stub fetch with responses matching the real dsh-storage-db KV API contract. */
function stubBridgeFetch(
  records: Map<string, unknown>,
  options: BridgeStubOptions = {},
): { calls: FetchCall[]; restore: () => void } {
  const calls: FetchCall[] = []
  const fakeFetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    const action = url.split('/').pop() ?? ''
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    const reply = (status: number, payload: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    })
    if (action === 'status') {
      const ok = options.status?.ok ?? true
      const enabled = options.status?.enabled ?? true
      return reply(200, {
        ok,
        enabled,
        backend: enabled ? 'dsh-db' : null,
        reason: enabled ? undefined : 'database storage is not configured',
      })
    }
    if (action === 'open') {
      const status = options.open?.status ?? 200
      return reply(status, {
        ok: options.open?.ok ?? status < 400,
        unit: options.open?.unit ?? 'open',
      })
    }
    if (action === 'put') {
      const ok = options.put?.ok ?? true
      const written = options.put?.written ?? true
      if (ok && written) records.set(String(body.key), body.value)
      return reply(200, { ok, written })
    }
    if (action === 'get') {
      const key = String(body.key)
      const found = records.has(key)
      return reply(200, { ok: true, found, value: found ? records.get(key) : null })
    }
    if (action === 'load') {
      return reply(200, { ok: true, tables: { roles: Object.fromEntries(records) }, global: null })
    }
    return reply(404, { ok: false, error: 'unknown' })
  })
  vi.stubGlobal('fetch', fakeFetch)
  return { calls, restore: () => vi.unstubAllGlobals() }
}

describe('role store HTTP bridge', () => {
  beforeEach(() => {
    resetRoleStore()
    vi.unstubAllGlobals()
  })

  it('uses the loopback bridge when webServer exposes a port', async () => {
    const records = new Map<string, unknown>()
    const { calls, restore } = stubBridgeFetch(records)
    try {
      const store = createRoleStore(ctxWithPort(), new Map())
      await store.set('session-b', 'operations')

      expect(store.kind).toBe('db')
      expect(calls.some(c => c.url.endsWith('/status'))).toBe(true)
      expect(calls.some(c => c.url.endsWith('/open'))).toBe(true)
      expect(calls.some(c => c.url.endsWith('/put'))).toBe(true)
      expect(records.get('session-b')).toMatchObject({ role: 'operations' })
      expect(await store.get('session-b')).toBe('operations')
      expect(roleStoreDiagnostics().activeBackend).toBe('bridge')
    } finally {
      restore()
    }
  })

  it('falls back to memory when the bridge status probe is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    try {
      const memory = new Map<string, string>()
      const store = createRoleStore(ctxWithPort(), memory)
      await store.set('session-c', 'support')
      expect(store.kind).toBe('memory')
      expect(memory.get('session-c')).toBe('support')
      expect(await store.get('session-c')).toBe('support')
      expect(roleStoreDiagnostics().activeBackend).toBe('memory')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('prefers the bridge over a local ctx.get backend when both are present', async () => {
    const records = new Map<string, unknown>()
    const { calls, restore } = stubBridgeFetch(records)
    try {
      const { backend } = fakeBackend()
      const ctx = Object.assign(ctxWithPort(), {
        get: (name: string) => (name === 'storage' ? { backend: { get: () => backend } } : undefined),
      }) as unknown as Context
      const store = createRoleStore(ctx, new Map())
      await store.set('session-d', 'inspection')

      expect(roleStoreDiagnostics().activeBackend).toBe('bridge')
      expect(calls.some(c => c.url.endsWith('/put'))).toBe(true)
      await restore()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('role store bridge contract', () => {
  beforeEach(() => {
    resetRoleStore()
    vi.unstubAllGlobals()
  })

  it('opens a unit name that satisfies the storage naming rule', async () => {
    const { calls, restore } = stubBridgeFetch(new Map())
    try {
      const store = createRoleStore(ctxWithPort(), new Map())
      await store.set('session-name', 'query')
      const openCall = calls.find(c => c.url.endsWith('/open'))
      expect(openCall).toBeDefined()
      const descriptor = JSON.parse(String(openCall?.init?.body)) as Record<string, unknown>
      expect(descriptor.name).toBe('databuff_chatbi_role')
      expect(descriptor.name).toMatch(/^[a-z][a-z0-9_]*$/)
      expect(descriptor.tables).toEqual(['roles'])
      expect(descriptor.version).toBe(1)
      expect(descriptor.hasGlobal).toBe(false)
    } finally {
      restore()
    }
  })

  it('reads a single record through /get on a cold cache, then serves it locally', async () => {
    const records = new Map<string, unknown>([['session-get', { role: 'inspection' }]])
    const { calls, restore } = stubBridgeFetch(records)
    try {
      // Cold process cache: the role must be recovered from the bridge.
      const store = createRoleStore(ctxWithPort(), new Map())
      expect(await store.get('session-get')).toBe('inspection')
      expect(calls.some(c => c.url.endsWith('/get'))).toBe(true)
      expect(calls.some(c => c.url.endsWith('/load'))).toBe(false)

      // Warm cache: no further bridge traffic on subsequent injections.
      const mark = calls.length
      expect(await store.get('session-get')).toBe('inspection')
      expect(calls.length).toBe(mark)
    } finally {
      restore()
    }
  })

  it('falls back to memory when the bridge reports the DB as disabled', async () => {
    const { restore } = stubBridgeFetch(new Map(), { status: { ok: false, enabled: false } })
    try {
      const memory = new Map<string, string>()
      const store = createRoleStore(ctxWithPort(), memory)
      await store.set('session-off', 'support')
      expect(store.kind).toBe('memory')
      expect(memory.get('session-off')).toBe('support')
      expect(roleStoreDiagnostics().bridgeService).toBe('db-disabled')
    } finally {
      restore()
    }
  })

  it('rejects a non-JSON status probe instead of treating SPA HTML as the bridge', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw new SyntaxError('Unexpected token <') },
    })))
    try {
      const memory = new Map<string, string>()
      const store = createRoleStore(ctxWithPort(), memory)
      await store.set('session-html', 'query')
      expect(roleStoreDiagnostics().bridgeService).toBe('not-json')
      expect(memory.get('session-html')).toBe('query')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps only the memory copy when /put acknowledges without written:true', async () => {
    const { restore } = stubBridgeFetch(new Map(), { put: { ok: true, written: false } })
    try {
      const memory = new Map<string, string>()
      const store = createRoleStore(ctxWithPort(), memory)
      await store.set('session-nw', 'operations')
      expect(memory.get('session-nw')).toBe('operations')
      expect(await store.get('session-nw')).toBe('operations')
    } finally {
      restore()
    }
  })

  it('records the server error when /open rejects the descriptor', async () => {
    const { restore } = stubBridgeFetch(new Map(), { open: { status: 400, ok: false } })
    try {
      const memory = new Map<string, string>()
      const store = createRoleStore(ctxWithPort(), memory)
      await store.set('session-bad', 'support')
      expect(store.kind).toBe('memory')
      expect(roleStoreDiagnostics().bridgeOpen).toContain('400')
      expect(roleStoreDiagnostics().activeBackend).toBe('memory')
    } finally {
      restore()
    }
  })
})

describe('role storage kind exposed to the browser', () => {
  beforeEach(() => {
    resetRoleStore()
    vi.unstubAllGlobals()
  })

  it('reports unknown before the backend has been probed', () => {
    // 未探测时浏览器不应读回角色：宁可少发一次请求，也不要在没有数据库时打出 404。
    expect(roleStorageKind()).toBe('unknown')
  })

  it('reports db when the loopback bridge opened', async () => {
    const { restore } = stubBridgeFetch(new Map())
    try {
      expect(await probeRoleStorage(ctxWithPort())).toBe('db')
      expect(roleStorageKind()).toBe('db')
    } finally {
      restore()
    }
  })

  it('reports db when only the local ctx.get backend is available', async () => {
    const { backend } = fakeBackend()
    expect(await probeRoleStorage(ctxWithBackend(backend))).toBe('db')
  })

  it('reports memory when no database backend is reachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED') }))
    try {
      expect(await probeRoleStorage(ctxWithPort())).toBe('memory')
      expect(roleStorageKind()).toBe('memory')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('reports memory when the bridge says the database is disabled', async () => {
    const { restore } = stubBridgeFetch(new Map(), { status: { ok: false, enabled: false } })
    try {
      expect(await probeRoleStorage(ctxWithPort())).toBe('memory')
    } finally {
      restore()
    }
  })

  it('forgets the previous conclusion when the store is closed', async () => {
    const { backend } = fakeBackend()
    await probeRoleStorage(ctxWithBackend(backend))
    expect(roleStorageKind()).toBe('db')
    await closeRoleStore()
    expect(roleStorageKind()).toBe('unknown')
  })
})

describe('role store persistence', () => {
  beforeEach(() => {
    resetRoleStore()
  })

  it('writes and reads through the database when dsh-db is available', async () => {
    const { backend, unit } = fakeBackend()
    const store = createRoleStore(ctxWithBackend(backend), new Map())

    await store.set('session-1', 'operations')

    expect(store.kind).toBe('db')
    expect(unit.putRecord).toHaveBeenCalledWith(
      'roles', 'session-1', expect.objectContaining({ role: 'operations' }),
    )
    expect(await store.get('session-1')).toBe('operations')
  })

  it('warms the cache from the database on a cold read and skips further reads', async () => {
    const { backend, unit } = fakeBackend()
    const writer = createRoleStore(ctxWithBackend(backend), new Map())
    await writer.set('session-warm', 'operations')

    // Simulate a restart or a different node: same DB backend, empty process cache.
    const coldMemory = new Map<string, string>()
    const reader = createRoleStore(ctxWithBackend(backend), coldMemory)
    expect(await reader.get('session-warm')).toBe('operations')
    expect(coldMemory.get('session-warm')).toBe('operations')

    // Subsequent injections are served from the warmed cache, no snapshot reads.
    const readsBefore = vi.mocked(unit.loadAll).mock.calls.length
    expect(await reader.get('session-warm')).toBe('operations')
    expect(vi.mocked(unit.loadAll).mock.calls.length).toBe(readsBefore)
  })

  it('falls back to the in-memory map when no database backend exists', async () => {
    const memory = new Map<string, string>()
    const store = createRoleStore(ctxWithBackend(), memory)

    await store.set('session-2', 'support')

    expect(store.kind).toBe('memory')
    expect(memory.get('session-2')).toBe('support')
    expect(await store.get('session-2')).toBe('support')
  })

  it('keeps the local write when the database write fails', async () => {
    const { backend } = fakeBackend({ failWrite: true })
    const memory = new Map<string, string>()
    const store = createRoleStore(ctxWithBackend(backend), memory)

    await expect(store.set('session-3', 'inspection')).resolves.toBeUndefined()
    expect(memory.get('session-3')).toBe('inspection')
    expect(await store.get('session-3')).toBe('inspection')
  })

  it('reads from memory when the database read fails', async () => {
    const { backend } = fakeBackend({ failRead: true })
    const memory = new Map<string, string>([['session-4', 'query']])
    const store = createRoleStore(ctxWithBackend(backend), memory)

    expect(await store.get('session-4')).toBe('query')
  })

  it('opens one unit shared by route and injection instances', async () => {
    const { backend, unit } = fakeBackend()
    const memory = new Map<string, string>()
    const routeStore = createRoleStore(ctxWithBackend(backend), memory)
    const injectStore = createRoleStore(ctxWithBackend(backend), memory)

    await routeStore.set('session-5', 'operations')

    expect(backend.kv.open).toHaveBeenCalledTimes(1)
    expect(await injectStore.get('session-5')).toBe('operations')
    await closeRoleStore()
    expect(unit.close).toHaveBeenCalledTimes(1)
  })
})
