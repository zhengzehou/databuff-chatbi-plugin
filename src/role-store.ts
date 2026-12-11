/**
 * 会话角色绑定存储。
 *
 * 优先复用 dsh-storage-db 在 storage hub 上注册的 `dsh-db` KV 后端：
 * `ctx.storage.backend.get('dsh-db').kv.open(...)` → `putRecord/loadAll`。
 *
 * 没有安装 dsh-storage-db、后端尚未注册、或读写抛错时，一律回退到调用方
 * 传入的进程内 Map（本地存储），保证任何部署形态下角色都不会丢。
 */
import type { Context } from '@deepseek-ai/cordis'

/** dsh-storage-db 在 storage hub 中的后端注册名。 */
const DB_BACKEND_NAME = 'dsh-db'
/**
 * dsh-storage-db also exposes the same backend as a standalone Cordis service.
 * This is the fallback when the `storage` hub is not visible from this plugin's
 * injection scope (e.g. a different profile/preset scope).
 */
const DB_BACKEND_SERVICE_KEY = `storage.backend.${DB_BACKEND_NAME}`
/** 插件专属 unit 名，避免与其他插件的 domain 重名导致 open 冲突。 */
const ROLE_UNIT_NAME = 'databuff-chatbi-role'
const ROLE_TABLE = 'roles'
const ROLE_UNIT_VERSION = 1

/** 只依赖 KV 子集的结构类型，避免把 dsh-storage 变成硬依赖。 */
interface KvUnitLike {
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }>
  putRecord(table: string, key: string, value: unknown): Promise<void>
  close(): Promise<void>
}
interface KvFacetLike {
  open(descriptor: {
    name: string
    version: number
    tables: readonly string[]
    hasGlobal: boolean
  }): Promise<KvUnitLike>
}
interface StorageBackendLike {
  kv?: KvFacetLike
}
interface StorageLike {
  backend?: {
    get(name: string): StorageBackendLike | undefined
  }
}

/**
 * profile scope 的路由实例与 preset scope 的注入实例共用同一进程。
 * KV unit 同名重复 open 会被后端拒绝，因此 unit 必须跨实例共享。
 */
let sharedUnit: KvUnitLike | undefined
let sharedBackend: StorageBackendLike | undefined
let opening: Promise<KvUnitLike | undefined> | undefined

/**
 * 判断数据库后端是否可用。
 *
 * dsh-storage-db 未安装、还没注册、或 registry 对未注册名抛错时都返回
 * undefined，调用方据此回退到本地存储——这一步是所有降级路径的入口。
 */
export function resolveRoleBackend(ctx: Context): StorageBackendLike | undefined {
  const get = (ctx as Context & { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof get !== 'function') return undefined

  // Channel 1: the storage hub's registry. Cordis 4 guards service *properties*
  // behind inject, so use ctx.get() (reads a service without inject and returns
  // undefined when absent) rather than the `ctx.storage` property.
  try {
    const storage = get.call(ctx, 'storage') as StorageLike | undefined
    if (storage?.backend && typeof storage.backend.get === 'function') {
      const fromHub = storage.backend.get(DB_BACKEND_NAME)
      if (fromHub?.kv) return fromHub
    }
  } catch {
    // Hub not visible from this scope; try the standalone service below.
  }

  // Channel 2: dsh-storage-db also provides the backend under a standalone
  // service key. This survives a different injection scope where the hub is
  // not reachable, and is the same backend object registered in the hub.
  try {
    const direct = get.call(ctx, DB_BACKEND_SERVICE_KEY) as StorageBackendLike | undefined
    if (direct?.kv) return direct
  } catch {
    // Not provided: no database in this deployment, fall back to local storage.
  }
  return undefined
}

/** 拿到可用的 KV unit；没有后端时返回 undefined，由调用方走内存兜底。 */
async function ensureUnit(ctx: Context): Promise<KvUnitLike | undefined> {
  const backend = resolveRoleBackend(ctx)
  // 每次调用都重新判断：dsh-storage-db 晚于本插件加载时也能自动切到数据库。
  if (!backend?.kv) return undefined
  if (sharedUnit && sharedBackend === backend) return sharedUnit
  if (!opening) {
    opening = backend.kv.open({
      name: ROLE_UNIT_NAME,
      version: ROLE_UNIT_VERSION,
      tables: [ROLE_TABLE],
      hasGlobal: false,
    }).then(
      (unit) => {
        sharedUnit = unit
        sharedBackend = backend
        return unit
      },
      () => undefined,
    ).finally(() => {
      opening = undefined
    })
  }
  return opening
}

/** 只接受本插件写入的记录形状，避免把陌生值当成角色 key。 */
function storedRoleKey(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const role = Reflect.get(value, 'role')
  return typeof role === 'string' && role.trim() ? role : undefined
}

export interface RoleStore {
  /** 当前是否真的落在数据库中；仅用于诊断与测试。 */
  readonly kind: 'db' | 'memory'
  get(sessionId: string): Promise<string | undefined>
  set(sessionId: string, roleKey: string): Promise<void>
}

/**
 * 建立角色存储。memory 由调用方持有并跨实例共享，是数据库不可用时的本地存储。
 */
export function createRoleStore(ctx: Context, memory: Map<string, string>): RoleStore {
  return {
    get kind() {
      return sharedUnit ? 'db' : 'memory'
    },
    async get(sessionId) {
      const unit = await ensureUnit(ctx)
      if (unit) {
        try {
          const snapshot = await unit.loadAll()
          const stored = storedRoleKey(snapshot.tables[ROLE_TABLE]?.[sessionId])
          if (stored) return stored
        } catch {
          // 数据库读取失败不能中断角色注入，回退到本地内存。
        }
      }
      return memory.get(sessionId)
    },
    async set(sessionId, roleKey) {
      // 内存始终写入：即使数据库写入失败，当前进程内的会话仍然正确。
      memory.set(sessionId, roleKey)
      const unit = await ensureUnit(ctx)
      if (!unit) return
      try {
        await unit.putRecord(ROLE_TABLE, sessionId, { role: roleKey, updatedAt: Date.now() })
      } catch {
        // 数据库写入失败已由内存兜底，不阻断 POST 204 与会话注入。
      }
    },
  }
}

/** 释放 KV unit，供插件卸载时调用。 */
export async function closeRoleStore(): Promise<void> {
  const unit = sharedUnit
  sharedUnit = undefined
  sharedBackend = undefined
  opening = undefined
  if (unit) await unit.close().catch(() => {})
}

/** 仅供测试隔离：清空模块级 unit 缓存。 */
export function resetRoleStore(): void {
  sharedUnit = undefined
  sharedBackend = undefined
  opening = undefined
}
