import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  createAllowedToolSet,
  DEFAULT_ALLOWED_TOOLS,
  isAllowedTool,
} from './policy'
import { registerReportTool } from './report'
import { closeRoleStore, createRoleStore, probeRoleStorage, roleStorageKind, roleStoreDiagnostics } from './role-store'
import {
  CHATBI_ROLE_SOURCE_KIND,
  CHATBI_ROLE_SYNC_PATH,
  parseChatbiRoleSyncPayload,
  parseRoleQuery,
  resolveChatbiRole,
  roleDirectiveSummary,
  roleDirectiveText,
} from './roles'

export const name = '@databuff/dsh-plugin-chatbi'
export const inject = ['agents', 'tools', 'webServer', 'sessionTitle']

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** One DataBuff ChatBI role directive injected as model-facing context. */
    'databuff-role': {
      readonly kind: 'databuff-role'
      readonly form: 'notice'
      /** One-line account rendered on the collapsed context row. */
      readonly summary: string
    }
  }
}

export interface Config {
  /** Register only the browser contribution when loaded at profile scope. */
  presentationOnly?: boolean
  /** MCP namespace configured by the DSH profile MCP settings. */
  serverName?: string
  /** Raw DataBuff MCP tool names permitted for this agent. */
  allowedTools?: string[]
  /** Require the browser to have a valid DataBuff login. */
  authRequired?: boolean
  /** Same-origin or CORS-enabled endpoint returning 2xx for a valid login. */
  authStatusUrl?: string
  /** DataBuff login page. */
  loginUrl?: string
  /** URL restored after login. Defaults to the current DSH page. */
  redirectUrl?: string
  /** Milliseconds before the browser rechecks login state. */
  authCheckIntervalMs?: number
  /** Visible warning when authentication is intentionally disabled. */
  showTestModeBanner?: boolean
  /** Absolute path, or a path relative to the session workspace, for HTML reports. */
  reportDirectory?: string
  /** Browser-visible HTTP(S) base URL, optionally including a reverse-proxy path prefix. */
  reportPublicBaseUrl?: string
  /**
   * Hide the DSH administration surfaces (Settings, Plugins) in the browser.
   * Defaults to DATABUFF_DSH_UI_LOCKED, the same switch the profile patch uses,
   * so the loader entries and the client guard cannot drift apart.
   */
  uiLocked?: boolean
}

interface BrowserConfig {
  authRequired: boolean
  authStatusUrl: string
  loginUrl: string
  redirectUrl: string
  authCheckIntervalMs: number
  showTestModeBanner: boolean
  /** 没发现 DataBuff MCP 工具时，浏览器顶部显示提示条而不阻断会话。 */
  mcpUnavailable: boolean
  /**
   * 角色实际落在哪里。浏览器只在 `db` 时于刷新后读回角色：
   * 内存后端重启即空，读回只会多一次 404。
   */
  roleStorage: 'db' | 'memory' | 'unknown'
}

/** Read one boolean environment switch; anything but "true" counts as off. */
function envFlag(name: string): boolean {
  return (process.env[name] || 'false').toLowerCase() === 'true'
}

export function normalizeConfig(config: Config = {}): Required<Config> {
  return {
    presentationOnly: config.presentationOnly ?? false,
    serverName: config.serverName?.trim() || 'chatbi-databuff',
    allowedTools: config.allowedTools?.length
      ? [...new Set(config.allowedTools.map(value => value.trim()).filter(Boolean))]
      : [...DEFAULT_ALLOWED_TOOLS],
    authRequired: config.authRequired ?? false,
    authStatusUrl: config.authStatusUrl?.trim() || '/webapi/api/v1/dsh/auth/status',
    loginUrl: config.loginUrl?.trim() || '/databuff/login',
    redirectUrl: config.redirectUrl?.trim() || '',
    authCheckIntervalMs: Math.max(10_000, config.authCheckIntervalMs ?? 60_000),
    showTestModeBanner: config.showTestModeBanner ?? true,
    reportDirectory: config.reportDirectory?.trim() || '',
    reportPublicBaseUrl: config.reportPublicBaseUrl?.trim() || '',
    uiLocked: config.uiLocked ?? envFlag('DATABUFF_DSH_UI_LOCKED'),
  }
}

// MCP 首次发现可能发生在启动后数十秒；15 秒太短，会在工具上线前误报。
const MCP_TOOL_WAIT_TIMEOUT_MS = 60_000

export interface ToolSnapshot {
  /** 可用于 allow/deny 判断的可见工具名。 */
  readonly names: string[]
  /** 选中了 PTC root，其唯一入口是保留名 run_code。 */
  readonly ptcRoot: boolean
}

/**
 * 读取本 preset 可见的工具名。
 *
 * `getAll()` 在 native root 尚未选中时会抛错，调用方要能容忍轮询期间的
 * 暂时不可用；PTC root 只暴露保留入口 `run_code`，它既不是 MCP 工具，
 * 也不能传给 `tools.restrict()`，因此在这里剔除并单独标记。
 */
export function snapshotToolNames(ctx: Context): ToolSnapshot {
  let entries: readonly { name: string }[] = []
  try {
    entries = ctx.tools.getAll()
  } catch {
    return { names: [], ptcRoot: false }
  }
  const ptcRoot = entries.some(entry => entry.name === 'run_code')
  return {
    names: entries.map(entry => entry.name).filter(name => name !== 'run_code'),
    ptcRoot,
  }
}

export interface McpToolWaitResult {
  /** 当前可见工具名（已剔除 PTC 保留入口 run_code）。 */
  readonly names: string[]
  /** 是否发现了配置允许的 DataBuff MCP 工具。 */
  readonly mcpAvailable: boolean
}

/**
 * 等待 MCP 工具上线。
 *
 * 没等到允许的工具不再抛错：会话照常创建，结果里的 `mcpAvailable` 会写进
 * 浏览器配置，由客户端用顶部提示条告知用户去配 MCP。这样本机没装/没连
 * DataBuff MCP 时仍能看到 ChatBI 界面，而不是直接报「新建会话失败」。
 */
export async function waitForMcpTools(
  ctx: Context,
  allowed: ReadonlySet<string>,
  timeoutMs = MCP_TOOL_WAIT_TIMEOUT_MS,
): Promise<McpToolWaitResult> {
  const deadline = Date.now() + timeoutMs
  let visibleTools: string[] = []
  let ptcRoot = false
  while (Date.now() < deadline) {
    const snapshot = snapshotToolNames(ctx)
    visibleTools = [...snapshot.names]
    ptcRoot = snapshot.ptcRoot
    if (visibleTools.some(toolName => allowed.has(toolName))) {
      return { names: visibleTools, mcpAvailable: true }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 50))
  }
  if (ptcRoot && visibleTools.length === 0) {
    throw new Error(
      'DataBuff ChatBI requires the native DSH tool root, but a PTC tool root '
      + '(run_code) is selected. Disable tool-registry-ptc for this profile.',
    )
  }
  // 只有 DSH 自带工具（如 team_task_*）也算未配置，交给浏览器提示。
  return { names: visibleTools, mcpAvailable: false }
}

/** Largest accepted role report; the payload is two short strings. */
const ROLE_SYNC_MAX_BODY_BYTES = 2048
/** Upper bound on remembered sessions so a long-lived host cannot grow without limit. */
const ROLE_SYNC_MAX_SESSIONS = 1024

/**
 * Selected role per agent identity.
 *
 * Module scope, not instance scope: the profile-scoped instance owns the HTTP
 * endpoint while each preset-scoped instance owns the pre-step listener, and
 * every instance shares this one module.
 */
const roleBySession = new Map<string, string>()
let roleSyncRouteRegistered = false

/** Keep the in-memory fallback bounded; the role store owns the actual write. */
function trimRoleMemory(): void {
  while (roleBySession.size > ROLE_SYNC_MAX_SESSIONS) {
    const oldest = roleBySession.keys().next()
    if (oldest.done) break
    roleBySession.delete(oldest.value)
  }
}

type JsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413 }

/** Read one bounded JSON body and distinguish malformed input from oversized input. */
async function readJsonBody(req: IncomingMessage): Promise<JsonBodyResult> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > ROLE_SYNC_MAX_BODY_BYTES) return { ok: false, status: 413 }
    chunks.push(buffer)
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  } catch {
    return { ok: false, status: 400 }
  }
}

/**
 * Bind the browser-facing role report endpoint.
 *
 * Registered once per process, from the profile-scoped instance so it outlives
 * every session. A deployment that omits the profile-scoped row keeps the
 * default role instead of failing.
 */
function registerRoleSyncRoute(ctx: Context): void {
  if (roleSyncRouteRegistered) return
  const store = createRoleStore(ctx, roleBySession)
  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: CHATBI_ROLE_SYNC_PATH,
      handler: async (req: IncomingMessage, res: ServerResponse) => {
        // GET with ?sessionId=&role= writes the binding (204). This is the
        // client's primary report method now: a plain address-bar GET is easy
        // to test and carries no body. GET with only sessionId reads back.
        if (req.method === 'GET') {
          const requestUrl = new URL(req.url ?? '/', 'http://localhost')
          const sessionId = requestUrl.searchParams.get('sessionId')?.trim() ?? ''
          if (!sessionId) {
            res.writeHead(400, { 'cache-control': 'no-store' })
            res.end()
            return
          }
          // Diagnostic mode: expose the backend-detection chain so deployments
          // can see exactly why the role store fell back to memory. Kept behind
          // ?diagnose=1 so the normal read-back payload stays unchanged.
          if (requestUrl.searchParams.get('diagnose') === '1') {
            const role = await store.get(sessionId)
            res.writeHead(200, {
              'cache-control': 'no-store',
              'content-type': 'application/json; charset=utf-8',
            })
            res.end(JSON.stringify({
              sessionId,
              role: role ?? null,
              source: store.kind,
              diagnostics: roleStoreDiagnostics(),
            }))
            return
          }
          const roleParam = requestUrl.searchParams.get('role')?.trim() ?? ''
          if (roleParam) {
            const report = parseRoleQuery(sessionId, roleParam)
            if (!report) {
              res.writeHead(400, {
                'cache-control': 'no-store',
                'content-type': 'text/plain; charset=utf-8',
              })
              res.end('invalid role')
              return
            }
            await store.set(report.sessionId, report.role.key)
            trimRoleMemory()
            res.writeHead(204, { 'cache-control': 'no-store' })
            res.end()
            return
          }
          const role = await store.get(sessionId)
          if (!role) {
            res.writeHead(404, { 'cache-control': 'no-store' })
            res.end()
            return
          }
          res.writeHead(200, {
            'cache-control': 'no-store',
            'content-type': 'application/json; charset=utf-8',
          })
          // `source` is diagnostic: db means the record lives in dsh-db's KV
          // table, memory means the database backend was not reachable and the
          // binding is only held in this process (plus the browser cache).
          res.end(JSON.stringify({ sessionId, role, source: store.kind }))
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'GET, POST', 'content-type': 'text/plain' })
          res.end('method not allowed')
          return
        }
        const body = await readJsonBody(req)
        if (!body.ok) {
          res.writeHead(body.status, {
            'cache-control': 'no-store',
            'content-type': 'text/plain; charset=utf-8',
          })
          res.end(body.status === 413 ? 'payload too large' : 'invalid JSON body')
          return
        }
        const payload = parseChatbiRoleSyncPayload(body.value)
        if (!payload) {
          res.writeHead(400, {
            'cache-control': 'no-store',
            'content-type': 'text/plain; charset=utf-8',
          })
          res.end('invalid role payload')
          return
        }
        await store.set(payload.sessionId, payload.role.key)
        trimRoleMemory()
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
      },
    })
    roleSyncRouteRegistered = true
    return () => {
      roleSyncRouteRegistered = false
      void closeRoleStore()
      dispose()
    }
  }, 'databuff-chatbi.role-sync-route')
}

/**
 * Queue the selected role as model-facing context on each turn's first step.
 *
 * The directive is appended after the admitted user batch, matching how DSH's
 * own producers attach context to the message it qualifies, and it reaches the
 * client as a collapsible context row rather than as user-visible text.
 */
function registerRoleContextInjection(ctx: Context): () => void {
  const store = createRoleStore(ctx, roleBySession)
  return ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || step !== 1) return decision
    if (decision.messages.length === 0) return decision
    const role = resolveChatbiRole(await store.get(String(agent.id)))
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text: roleDirectiveText(role) }],
          source: {
            kind: CHATBI_ROLE_SOURCE_KIND,
            form: 'notice',
            summary: roleDirectiveSummary(role),
          },
        }),
      ],
    }
  })
}

export async function apply(ctx: Context, input: Config = {}): Promise<void> {
  const config = normalizeConfig(input)

  // Profile scope owns the browser-facing role endpoint; preset scope owns the
  // per-agent injection below. The module-level guard keeps it registered once.
  registerRoleSyncRoute(ctx)

  // 启动即探测一次存储后端：浏览器刷新时要不要读回角色取决于这个结论，
  // 因此不能等到第一次上报才知道。探测结果会缓存在 role-store 模块里，
  // 与写入路径共用，不会重复打开 unit。
  void probeRoleStorage(ctx).catch(() => {})

  if (config.presentationOnly) return
  const allowed = createAllowedToolSet(config.allowedTools, config.serverName)

  // This is the only filesystem mutation exposed to ChatBI. It is scoped to
  // the agent and can write only sanitized HTML below databuff-reports.
  registerReportTool(ctx, {
    directory: config.reportDirectory,
    publicBaseUrl: config.reportPublicBaseUrl,
  })

  // The selected hero role reaches the model as injected context instead of
  // user text, so the transcript bubble keeps the prompt the user typed.
  ctx.effect(() => registerRoleContextInjection(ctx), 'databuff-chatbi.role-context')

  // The DSH profile owns the MCP connection. Snapshot the inherited tools
  // visible in this preset and deny every non-DataBuff entry explicitly.
  // Preset child entries may start concurrently, so wait for MCP discovery
  // to finish before taking the security snapshot. MCP 没配好不再抛错阻断
  // 会话：记一条服务端日志，浏览器横幅给出配置步骤。
  const { names: visibleTools, mcpAvailable } = await waitForMcpTools(ctx, allowed)
  if (!mcpAvailable) {
    const sample = visibleTools.slice(0, 20).join(', ') || '(none)'
    const expected = `mcp__${config.serverName}__${DEFAULT_ALLOWED_TOOLS[0]}`
    console.warn(
      `DataBuff ChatBI: MCP server "${config.serverName}" 未配置或未连接，`
      + '会话仍会创建，浏览器顶部会显示配置指引。'
      + `Visible tools (${visibleTools.length}): ${sample}. `
      + `Expected tool names look like "${expected}".`,
    )
  }
  const deniedTools = visibleTools
    .filter(toolName => !isAllowedTool(toolName, allowed))
  // 0.3.0 的 restrict() 会拒绝空 filter；工具全被允许时无需建限制层。
  if (deniedTools.length > 0) ctx.tools.restrict({ deny: deniedTools })

  // Final, monotonic execution guard. Even if another preset row accidentally
  // adds a local tool later, it cannot execute unless explicitly allow-listed.
  ctx.tools.guard(exec => isAllowedTool(exec.name, allowed)
    ? undefined
    : `DataBuff ChatBI denied non-APM tool "${exec.name}".`)

  const browserConfig: Omit<BrowserConfig, 'roleStorage'> = {
    authRequired: config.authRequired,
    authStatusUrl: config.authStatusUrl,
    loginUrl: config.loginUrl,
    redirectUrl: config.redirectUrl,
    authCheckIntervalMs: config.authCheckIntervalMs,
    showTestModeBanner: config.showTestModeBanner,
    mcpUnavailable: !mcpAvailable,
  }

  ctx.effect(() => ctx.webServer.tapIndex((html) => {
    // roleStorage 在每次渲染时读取，dsh-storage-db 晚于本插件加载也能在
    // 下一次刷新页面时自动生效。
    const payload = { ...browserConfig, roleStorage: roleStorageKind() }
    const json = JSON.stringify(payload).replaceAll('<', '\\u003c')
    // The client guard consumes this flag instead of duplicating the switch,
    // so the loader entries and the DOM guard cannot drift apart.
    const lock = `window.__DATABUFF_UI_LOCKED__=${JSON.stringify(config.uiLocked)}`
    const script = `<script>${lock};window.__DATABUFF_CHATBI_CONFIG__=${json}</script>`
    const index = html.indexOf('<head>')
    return index === -1
      ? `${script}${html}`
      : `${html.slice(0, index + 6)}${script}${html.slice(index + 6)}`
  }), 'databuff-chatbi.browser-config')
}

export {
  createAllowedToolSet,
  DEFAULT_ALLOWED_TOOLS,
  isAllowedTool,
  LOCAL_AUTH_STATUS_ORIGIN,
  publicToolName,
  resolveAuthStatusUrl,
  safeLoginUrl,
} from './policy'
