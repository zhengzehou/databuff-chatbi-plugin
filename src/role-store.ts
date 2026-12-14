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
/**
 * 插件专属 unit 名，避免与其他插件的 domain 重名导致 open 冲突。
 *
 * 必须匹配 dsh-storage 的 UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/。
 * 旧名 `databuff-chatbi-role` 含连字符，会被服务端以 400 invalid kv unit name 拒绝，
 * 导致桥接与本地两条 db 通道同时失效，因此改为下划线写法。
 * 旧名从未通过 descriptor 校验，库中不存在该 unit 的历史记录，无需数据迁移。
 */
const ROLE_UNIT_NAME = 'databuff_chatbi_role'
const ROLE_TABLE = 'roles'
const ROLE_UNIT_VERSION = 1

/**
 * dsh-storage-db 在同机暴露的内部 KV 桥接 HTTP 路径。
 *
 * 当本插件与 dsh-storage-db 处于不同 Cordis isolate 时，`ctx.get('storage')`
 * 和 `ctx.get('storage.backend.dsh-db')` 都拿不到后端；但 webServer 路由是
 * 全局可见的，桥接路由在 dsh-storage-db 自己的作用域内直接持有 backend，
 * 因此通过回环 HTTP 调用即可跨 isolate 复用同一个 KV 后端。
 */
const KV_BRIDGE_PATH = '/api/dsh-storage-kv'
const KV_BRIDGE_TOKEN_ENV = 'DSH_STORAGE_KV_TOKEN'
const KV_BRIDGE_DEFAULT_TOKEN = 'dsh-internal-kv'
/** 桥接探测失败后的重试节流（毫秒），兼容 dsh-storage-db 晚于本插件加载。 */
const BRIDGE_RETRY_MS = 2_000

/** 只依赖 KV 子集的结构类型，避免把 dsh-storage 变成硬依赖。 */
interface KvUnitLike {
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }>
  /** 单条读；本地 KvUnit 没有该方法，桥接通道用 /get 减少响应体传输。 */
  getRecord?(table: string, key: string): Promise<unknown>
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
 * 通过回环 HTTP 调用 dsh-storage-db 内部 KV 桥接的 KvUnit 实现。
 *
 * 对上层暴露与本地 KvUnit 相同的能力；底层走 open/get/put 三个桥接动作，
 * unit 句柄由 dsh-storage-db 侧缓存，loadAll 仅保留作兜底。
 */
class BridgeKvUnit implements KvUnitLike {
  constructor(private readonly base: string) {}

  /**
   * 单条读：走桥接 /get，响应体只有目标记录，避免每次角色注入都传输整张表。
   * 注意服务端 /get 内部仍是快照读取，削减的是网络传输而非数据库查询。
   */
  async getRecord(table: string, key: string): Promise<unknown> {
    const res = await fetch(`${this.base}/get`, {
      method: 'POST',
      headers: bridgeHeaders(),
      body: JSON.stringify({ name: ROLE_UNIT_NAME, table, key }),
    })
    if (!res.ok) throw new Error(`bridge get HTTP ${res.status}`)
    const payload = await res.json() as { ok?: boolean; found?: boolean; value?: unknown }
    if (payload?.ok !== true || typeof payload.found !== 'boolean') {
      throw new Error('bridge get payload invalid')
    }
    return payload.found ? payload.value : undefined
  }

  async loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
    const res = await fetch(`${this.base}/load`, {
      method: 'POST',
      headers: bridgeHeaders(),
      body: JSON.stringify({ name: ROLE_UNIT_NAME }),
    })
    if (!res.ok) throw new Error(`bridge load HTTP ${res.status}`)
    const payload = await res.json() as {
      ok?: boolean
      tables?: Record<string, Record<string, unknown>>
      global?: unknown
    }
    if (payload?.ok !== true || !payload.tables) throw new Error('bridge load payload invalid')
    return { tables: payload.tables, global: payload.global ?? null }
  }

  async putRecord(table: string, key: string, value: unknown): Promise<void> {
    const res = await fetch(`${this.base}/put`, {
      method: 'POST',
      headers: bridgeHeaders(),
      body: JSON.stringify({ name: ROLE_UNIT_NAME, table, key, value }),
    })
    if (!res.ok) throw new Error(`bridge put HTTP ${res.status}`)
    // 契约要求不能只看 HTTP 状态：写操作必须校验响应体的 ok 与 written。
    const payload = await res.json() as { ok?: boolean; written?: boolean }
    if (payload?.ok !== true || payload.written !== true) {
      throw new Error('bridge put not written')
    }
  }

  async close(): Promise<void> {
    // unit 生命周期由桥接宿主持有，这里无需释放。
  }
}

function bridgeHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-dsh-kv-token': process.env[KV_BRIDGE_TOKEN_ENV] ?? KV_BRIDGE_DEFAULT_TOKEN,
  }
}

/**
 * profile scope 的路由实例与 preset scope 的注入实例共用同一进程。
 * KV unit 同名重复 open 会被后端拒绝，因此 unit 必须跨实例共享。
 */
let sharedUnit: KvUnitLike | undefined
let sharedBackend: StorageBackendLike | undefined
let opening: Promise<KvUnitLike | undefined> | undefined
/** 桥接后端缓存：成功探测后复用，失败按节流重试（兼容晚加载）。 */
let bridgeBase: string | undefined
let bridgeUnit: KvUnitLike | undefined
let bridgeCheckedAt = 0
/**
 * 是否已经完成过一次后端探测。
 *
 * 用来区分「确认没有数据库」与「还没探测」：浏览器据此决定刷新页面时是否
 * 值得发一次角色读回请求。未探测时按没有数据库处理（回退浏览器缓存），
 * 宁可少发一次请求，也不要在没有数据库时打出一条 404。
 */
let probed = false

/** 角色存储的实际落点：db = 数据库；memory = 仅进程内；unknown = 尚未探测。 */
export type RoleStorageKind = 'db' | 'memory' | 'unknown'

/**
 * 同步读取当前已知的存储形态（不做任何 IO）。
 *
 * 供注入浏览器配置使用：只有 db 才意味着刷新后服务端还能读回角色。
 */
export function roleStorageKind(): RoleStorageKind {
  if (sharedUnit || bridgeUnit) return 'db'
  return probed ? 'memory' : 'unknown'
}

/**
 * 主动探测一次存储后端，让 `roleStorageKind()` 在页面加载前就有结论。
 *
 * 复用写入路径的探测与缓存，不会额外打开 unit；探测失败也只是把结论落成
 * memory，不影响角色写入（写入仍会再试一次并按需回退内存）。
 */
export async function probeRoleStorage(ctx: Context): Promise<RoleStorageKind> {
  await ensureUnit(ctx)
  return roleStorageKind()
}

/** 最近一次后端探测的逐步骤诊断，供 GET 端点暴露给部署者排查。 */
export interface RoleStoreDiagnostics {
  hasCtxGet: boolean
  hubService: string
  hubBackend: string
  standaloneService: string
  bridgeService: string
  bridgeOpen: string
  kvOpen: string
  resolved: boolean
  /** 最终实际使用的后端：bridge（HTTP 桥接）/ local（ctx.get）/ memory。 */
  activeBackend: 'bridge' | 'local' | 'memory' | 'not-probed'
}
let diagnostics: RoleStoreDiagnostics = {
  hasCtxGet: false,
  hubService: 'not-probed',
  hubBackend: 'not-probed',
  standaloneService: 'not-probed',
  bridgeService: 'not-probed',
  bridgeOpen: 'not-probed',
  kvOpen: 'not-probed',
  resolved: false,
  activeBackend: 'not-probed',
}

/** 读取最近一次后端探测的诊断快照。 */
export function roleStoreDiagnostics(): RoleStoreDiagnostics {
  return { ...diagnostics }
}

/**
 * 判断数据库后端是否可用。
 *
 * 每一步的结果都写进 `diagnostics`，由 GET /dsh-chatbi-role 暴露，方便在
 * 线上直接看清是"服务不可见"还是"后端未注册"还是"KV 打不开"，而不必靠猜。
 */
export function resolveRoleBackend(ctx: Context): StorageBackendLike | undefined {
  const next: RoleStoreDiagnostics = {
    hasCtxGet: false,
    hubService: 'not-probed',
    hubBackend: 'not-probed',
    standaloneService: 'not-probed',
    bridgeService: diagnostics.bridgeService,
    bridgeOpen: diagnostics.bridgeOpen,
    kvOpen: diagnostics.kvOpen,
    resolved: false,
    activeBackend: diagnostics.activeBackend,
  }
  const get = (ctx as Context & { get?: (name: string, strict?: boolean) => unknown }).get
  next.hasCtxGet = typeof get === 'function'
  if (typeof get !== 'function') {
    diagnostics = next
    return undefined
  }

  // Channel 1: the storage hub's registry. Cordis 4 guards service *properties*
  // behind inject, so use ctx.get() (reads a service without inject and returns
  // undefined when absent) rather than the `ctx.storage` property.
  try {
    const storage = get.call(ctx, 'storage') as StorageLike | undefined
    next.hubService = storage ? 'visible' : 'undefined'
    if (storage?.backend && typeof storage.backend.get === 'function') {
      try {
        const fromHub = storage.backend.get(DB_BACKEND_NAME)
        next.hubBackend = fromHub ? (fromHub.kv ? 'registered' : 'no-kv') : 'not-registered'
        if (fromHub?.kv) {
          next.resolved = true
          diagnostics = next
          return fromHub
        }
      } catch (error) {
        next.hubBackend = `throws: ${error instanceof Error ? error.message : String(error)}`
      }
    }
  } catch (error) {
    next.hubService = `throws: ${error instanceof Error ? error.message : String(error)}`
  }

  // Channel 2: dsh-storage-db also provides the backend under a standalone
  // service key. This survives a different injection scope where the hub is
  // not reachable, and is the same backend object registered in the hub.
  try {
    const direct = get.call(ctx, DB_BACKEND_SERVICE_KEY) as StorageBackendLike | undefined
    next.standaloneService = direct ? (direct.kv ? 'visible' : 'no-kv') : 'undefined'
    if (direct?.kv) {
      next.resolved = true
      diagnostics = next
      return direct
    }
  } catch (error) {
    next.standaloneService = `throws: ${error instanceof Error ? error.message : String(error)}`
  }
  diagnostics = next
  return undefined
}

/**
 * 探测 dsh-storage-db 的内部 KV 桥接是否可用。
 *
 * 桥接地址由本进程的 webServer 监听端口构造（同机回环），与 dsh-storage-db
 * 处于哪个 isolate 无关。成功探测后缓存地址与 unit 句柄；失败按节流重试，
 * 以兼容 dsh-storage-db 晚于本插件加载的场景。
 */
async function ensureBridgeUnit(ctx: Context): Promise<KvUnitLike | undefined> {
  if (bridgeUnit) return bridgeUnit

  const now = Date.now()
  if (bridgeBase && now - bridgeCheckedAt < BRIDGE_RETRY_MS) return undefined

  const port = (ctx as Context & { webServer?: { port?: number } }).webServer?.port
  if (typeof port !== 'number' || port <= 0) {
    diagnostics = { ...diagnostics, bridgeService: 'no-webServer-port' }
    return undefined
  }
  const base = `http://127.0.0.1:${port}${KV_BRIDGE_PATH}`
  bridgeBase = base
  bridgeCheckedAt = now

  // GET /status 探测：桥接存在、同机可见、且 DB 后端真正启用时才继续 open。
  // ok:true 用于排除 SPA fallback 的 200 HTML；enabled 才是 API 契约里
  // 「数据库已配置并连接成功」的判据，未启用时读写接口会返回 503。
  try {
    const res = await fetch(`${base}/status`, { headers: bridgeHeaders() })
    if (!res.ok) {
      diagnostics = { ...diagnostics, bridgeService: `http-${res.status}` }
      return undefined
    }
    let probe: { ok?: unknown; enabled?: unknown }
    try {
      probe = await res.json() as { ok?: unknown; enabled?: unknown }
    } catch {
      diagnostics = { ...diagnostics, bridgeService: 'not-json' }
      return undefined
    }
    if (probe?.ok !== true || probe.enabled !== true) {
      diagnostics = {
        ...diagnostics,
        bridgeService: probe?.enabled === false ? 'db-disabled' : 'not-bridge',
      }
      return undefined
    }
  } catch (error) {
    diagnostics = {
      ...diagnostics,
      bridgeService: `unreachable: ${error instanceof Error ? error.message : String(error)}`,
    }
    return undefined
  }

  // POST /open：descriptor 与本地路径一致，桥接侧按名字缓存句柄（幂等）。
  try {
    const res = await fetch(`${base}/open`, {
      method: 'POST',
      headers: bridgeHeaders(),
      body: JSON.stringify({
        name: ROLE_UNIT_NAME,
        version: ROLE_UNIT_VERSION,
        tables: [ROLE_TABLE],
        hasGlobal: false,
      }),
    })
    const payload = await res.json().catch(() => null) as { ok?: boolean; unit?: string } | null
    if (!res.ok || payload?.ok !== true || payload.unit !== 'open') {
      // 带上服务端 error 文本：unit 名非法、descriptor 不匹配等问题在诊断端点一眼可见。
      throw new Error(`${res.status} ${JSON.stringify(payload)}`)
    }
    bridgeUnit = new BridgeKvUnit(base)
    diagnostics = {
      ...diagnostics,
      bridgeService: 'visible',
      bridgeOpen: 'ok',
      resolved: true,
      activeBackend: 'bridge',
    }
    return bridgeUnit
  } catch (error) {
    diagnostics = {
      ...diagnostics,
      bridgeService: 'visible',
      bridgeOpen: `failed: ${error instanceof Error ? error.message : String(error)}`,
    }
    return undefined
  }
}

/** 拿到可用的 KV unit；桥接优先，其次本地 ctx.get，最后返回 undefined 走内存兜底。 */
async function ensureUnit(ctx: Context): Promise<KvUnitLike | undefined> {
  // Channel 0 (preferred): dsh-storage-db 内部 KV 桥接，跨 isolate 可靠。
  const bridged = await ensureBridgeUnit(ctx)
  if (bridged) {
    probed = true
    return bridged
  }

  const backend = resolveRoleBackend(ctx)
  // 每次调用都重新判断：dsh-storage-db 晚于本插件加载时也能自动切到数据库。
  if (!backend?.kv) {
    probed = true
    diagnostics = { ...diagnostics, activeBackend: 'memory' }
    return undefined
  }
  if (sharedUnit && sharedBackend === backend) {
    probed = true
    diagnostics = { ...diagnostics, activeBackend: 'local' }
    return sharedUnit
  }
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
        probed = true
        diagnostics = { ...diagnostics, kvOpen: 'ok', resolved: true, activeBackend: 'local' }
        return unit
      },
      (error) => {
        probed = true
        diagnostics = {
          ...diagnostics,
          kvOpen: `failed: ${error instanceof Error ? error.message : String(error)}`,
          activeBackend: 'memory',
        }
        return undefined
      },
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
      return sharedUnit || bridgeUnit ? 'db' : 'memory'
    },
    async get(sessionId) {
      // 角色在会话创建时绑定、会话内不变：命中进程内缓存直接返回，零 IO。
      // 只有冷缓存（进程刚启动、跨节点、缓存被淘汰）才回查数据库并回填，
      // 避免每轮会话注入都触发服务端快照读取，随会话数增长放大读开销。
      const cached = memory.get(sessionId)
      if (cached) return cached

      const unit = await ensureUnit(ctx)
      if (unit) {
        try {
          // 桥接通道走单条读；本地 KvUnit 无 getRecord，仍读全表快照。
          const value = unit.getRecord
            ? await unit.getRecord(ROLE_TABLE, sessionId)
            : (await unit.loadAll()).tables[ROLE_TABLE]?.[sessionId]
          const stored = storedRoleKey(value)
          if (stored) {
            memory.set(sessionId, stored)
            return stored
          }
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
  const bridged = bridgeUnit
  sharedUnit = undefined
  sharedBackend = undefined
  bridgeUnit = undefined
  bridgeBase = undefined
  bridgeCheckedAt = 0
  probed = false
  opening = undefined
  if (unit) await unit.close().catch(() => {})
  if (bridged) await bridged.close().catch(() => {})
}

/** 仅供测试隔离：清空模块级 unit 缓存。 */
export function resetRoleStore(): void {
  sharedUnit = undefined
  sharedBackend = undefined
  bridgeUnit = undefined
  bridgeBase = undefined
  bridgeCheckedAt = 0
  probed = false
  opening = undefined
}
