import type { Context } from '@deepseek-ai/cordis'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeRoleStore,
  createRoleStore,
  resetRoleStore,
  resolveRoleBackend,
} from '../src/role-store'

/** Build a minimal ctx exposing only the storage hub shape the store probes. */
function ctxWithBackend(backend?: unknown, getThrows = false): Context {
  const storage = backend === undefined
    ? undefined
    : {
        backend: {
          get: getThrows
            ? () => { throw new Error('not registered') }
            : () => backend,
        },
      }
  return { storage } as unknown as Context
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
    expect(resolveRoleBackend(ctxWithBackend({}, true))).toBeUndefined()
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
