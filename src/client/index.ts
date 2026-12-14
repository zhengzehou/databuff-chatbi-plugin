import type { Context } from '@deepseek-ai/cordis'
import { ADMIN_STORAGE_KEY, isAdminAccessGranted } from '../admin-access'
import { resolveAuthStatusUrlCandidates, safeLoginUrl } from '../policy'
import { findChatbiRole, roleSyncUrlCandidates } from '../roles'
import { applyServerDefaultRole, applySessionRole, getSelectedRole, mountDataBuffHero } from './hero'

export const name = '@databuff/dsh-plugin-chatbi'
export const inject = ['conversation', 'layout', 'sessions', 'workspaces', 'uiWorkspace']

type SendSession = (
  session: unknown,
  text: string,
  attachmentIds: readonly unknown[],
  mode: unknown,
  signal?: AbortSignal,
) => Promise<unknown>

interface ConversationTransport {
  sendSession: SendSession
}

interface LayoutController {
  toggleSidebar: () => void
}

interface LockedWorkspaceConfig {
  locked: boolean
  adminMode?: boolean
  workspaceId?: string
  label?: string
}

interface WorkspaceSnapshotLike {
  phase?: string
  items?: readonly { workspaceId: string }[]
}

interface WorkspaceStateLike {
  list: {
    getSnapshot: () => WorkspaceSnapshotLike
    subscribe: (listener: () => void) => () => void
  }
}

interface UiWorkspaceLike {
  startSession: (workspaceId?: string) => void
}

/** The client workspaces service exposed by the DSH runtime. */
interface WorkspaceDeleteLike {
  delete: (workspaceId: string) => Promise<unknown>
}

interface SessionSummaryLike {
  agentPreset?: string
  projectionValues?: Record<string, unknown>
  retainedBy?: { mainView?: number }
}

interface SessionListSnapshotLike {
  current?: string
  byId?: Record<string, SessionSummaryLike>
}

interface SessionListLike {
  getSnapshot: () => SessionListSnapshotLike
  subscribe: (listener: () => void) => () => void
}

interface SessionsStateLike {
  list?: SessionListLike
}

interface ContextWithSessions {
  sessions?: SessionsStateLike
  get?: (key: string) => unknown
}

function getSessions(ctx: Context): SessionsStateLike | undefined {
  const context = ctx as Context & ContextWithSessions
  try {
    const sessions = context.get('sessions') as SessionsStateLike | undefined
    return sessions?.list ? sessions : undefined
  } catch {
    return undefined
  }
}

function isChatBiMode(sessions: SessionsStateLike | undefined): boolean {
  const snapshot = sessions?.list?.getSnapshot()
  const byId = snapshot?.byId
  if (!byId) return false
  const isChatBi = (session: SessionSummaryLike): boolean => (
    (session.agentPreset ?? session.projectionValues?.agentPreset) === 'databuff-chatbi'
  )
  const current = snapshot.current === undefined ? undefined : byId[snapshot.current]
  if (current !== undefined) return isChatBi(current)
  return Object.values(byId).some((session) => (
    (session.retainedBy?.mainView ?? 0) > 0
    && isChatBi(session)
  ))
}
/** Read the host identity a submission targets, or '' when the face lacks one. */
function sessionIdOf(session: unknown): string {
  const candidate = session as {
    sessionId?: unknown
    id?: unknown
    session?: { sessionId?: unknown; id?: unknown }
  } | undefined
  for (const value of [
    candidate?.sessionId,
    candidate?.id,
    candidate?.session?.sessionId,
    candidate?.session?.id,
  ]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** Session the browser currently shows, used when a submission carries no id. */
function currentSessionId(ctx: Context): string {
  const current = getSessions(ctx)?.list?.getSnapshot()?.current
  return typeof current === 'string' ? current.trim() : ''
}

/** Endpoint that answered with the plugin's own 204, reused on later turns. */
let roleSyncEndpoint: string | undefined

/**
 * Session/role pairs already reported this page load.
 *
 * The role is bound when the session is created and never changes afterwards,
 * so reporting on every send is wasted traffic. Reporting once per distinct
 * pair still covers picking a new role or switching to a different session.
 */
const reportedRoles = new Set<string>()

async function sendRoleReport(url: string, sessionId: string, role: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ sessionId, role })
    const response = await fetch(`${url}?${query.toString()}`, {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
    })
    // Only the plugin route answers 204. A gateway or SPA fallback answering
    // 200 with HTML must never count as a delivered role report.
    if (response.status === 204) return true
    console.warn(`DataBuff ChatBI role sync at ${url} returned HTTP ${response.status}.`)
  } catch (error) {
    console.warn(`DataBuff ChatBI role sync at ${url} failed.`, error)
  }
  return false
}

/**
 * Report the hero's selected role to the host.
 *
 * The host injects that role as turn context, so the submitted text stays
 * exactly what the user typed. Awaiting the report keeps the role and the
 * prompt in the same order; a lost report degrades to the host's default role,
 * so the failure is surfaced on the role bar instead of staying silent.
 *
 * `skipped` means no session id was available yet, which is normal while the
 * hero page has no session: the submission reports the role once one exists.
 */
async function publishSelectedRole(sessionId: string): Promise<'skipped' | 'delivered' | 'failed'> {
  if (!sessionId) return 'skipped'
  const role = getSelectedRole()
  const key = `${sessionId}\u0000${role}`
  // Same session and role as an earlier send: the binding is unchanged, so
  // there is nothing to report. Local storage is still written by the caller.
  if (reportedRoles.has(key)) return 'delivered'
  const discovered = roleSyncUrlCandidates(document.baseURI, window.location.pathname)
  const candidates = roleSyncEndpoint
    ? [roleSyncEndpoint, ...discovered.filter(url => url !== roleSyncEndpoint)]
    : discovered
  for (const url of candidates) {
    if (await sendRoleReport(url, sessionId, role)) {
      roleSyncEndpoint = url
      reportedRoles.add(key)
      return 'delivered'
    }
  }
  return 'failed'
}

/** Tell the user the host never received the role, so the answer may differ. */
function showRoleSyncWarning(): void {
  const bar = document.querySelector('[data-databuff-roles]')
  if (!(bar instanceof HTMLElement)) return
  let note = bar.querySelector<HTMLElement>('[data-databuff-role-warning]')
  if (!note) {
    note = document.createElement('span')
    note.dataset.databuffRoleWarning = 'true'
    note.style.cssText = 'color:#b91c1c;font-size:12px;white-space:nowrap;'
    bar.appendChild(note)
  }
  note.textContent = '角色未生效：未能上报到 DSH'
  window.setTimeout(() => note?.remove(), 8000)
}

/** Browser-local fallback, used when the server has no database to read back. */
const ROLE_STORAGE_PREFIX = 'databuff-chatbi-role:'
const ROLE_STORAGE_LAST = `${ROLE_STORAGE_PREFIX}last`
const ROLE_STORAGE_LAST_SESSION = `${ROLE_STORAGE_PREFIX}lastSessionId`

function readLocalRole(sessionId: string): string | undefined {
  const keys = sessionId
    ? [`${ROLE_STORAGE_PREFIX}${sessionId}`, ROLE_STORAGE_LAST]
    : [ROLE_STORAGE_LAST]
  for (const key of keys) {
    try {
      const value = window.localStorage.getItem(key)
      if (value) return value
    } catch {
      // localStorage may be disabled in private mode; the next tier still applies.
    }
  }
  return undefined
}

/** Session id of the last report, persisted so a reload knows what to read back. */
function readLocalSessionId(): string {
  try {
    return window.localStorage.getItem(ROLE_STORAGE_LAST_SESSION)?.trim() ?? ''
  } catch {
    return ''
  }
}

function writeLocalRole(sessionId: string, role: string): void {
  try {
    window.localStorage.setItem(ROLE_STORAGE_LAST, role)
    if (sessionId) {
      window.localStorage.setItem(`${ROLE_STORAGE_PREFIX}${sessionId}`, role)
      window.localStorage.setItem(ROLE_STORAGE_LAST_SESSION, sessionId)
    }
  } catch {
    // A failed local write must never break the primary server report.
  }
}

/** Read the session's bound role back from the server's role-sync endpoint. */
async function fetchRoleFromServer(sessionId: string): Promise<string | undefined> {
  for (const url of roleSyncUrlCandidates(document.baseURI, window.location.pathname)) {
    try {
      const response = await fetch(`${url}?sessionId=${encodeURIComponent(sessionId)}`, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      })
      if (!response.ok) continue
      const payload = await response.json() as { role?: unknown }
      const role = findChatbiRole(payload.role)
      if (role) return role.key
    } catch {
      // A candidate that is unreachable or returns non-JSON is simply skipped.
    }
  }
  return undefined
}

/**
 * Restore a session role exactly once, on entry.
 *
 * The server reads its database (or its in-memory fallback) for us; the browser
 * only falls back to localStorage when that read yields nothing. Once applied,
 * the role bar is already read-only in the active phase and cannot change.
 */
async function restoreSessionRole(sessionId: string): Promise<void> {
  const role = await fetchRoleFromServer(sessionId)
    ?? findChatbiRole(readLocalRole(sessionId))?.key
  if (role) applySessionRole(role)
}

/**
 * Current session id if the sessions service is already available.
 *
 * Kept as a best-effort hint only: on reload the service mounts late, so the
 * durable localStorage session id is the reliable source for read-back.
 */
function liveSessionId(ctx: Context): string {
  const current = getSessions(ctx)?.list?.getSnapshot()?.current
  return typeof current === 'string' ? current.trim() : ''
}

/**
 * 服务端是否把角色真正落在数据库里。
 *
 * 只有 `db` 才值得在刷新时读回：内存后端在进程重启后就是空的，读回必然 404，
 * 只会在网络面板留下一条失败请求。未注入或尚未探测（`unknown`）一律按“没有
 * 数据库”处理——浏览器缓存本来就是这次上报的同一份数据，结果一致。
 */
function roleStorageIsDurable(): boolean {
  return window.__DATABUFF_CHATBI_CONFIG__?.roleStorage === 'db'
}

/**
 * Restore the session's bound role once, right after a page load.
 *
 * Design constraints from the deployment:
 * - The role is fixed when a session is created and never changes, so there is
 *   no need to re-read on every send or every node switch.
 * - The `sessions` service mounts after this plugin (`immediately: true`) and
 *   `data-phase` does not change on reload, so observing either one never fired
 *   the read-back. The session id is instead persisted by the report call and
 *   read straight from localStorage here.
 * - One GET per page load is enough; switching sessions relies on the cached
 *   `sessionId -> role` entries, which need no network request.
 * - 服务端没有数据库后端（`dsh-storage-db` 未启动）时完全不发这次 GET：
 *   服务端只有进程内内存，读回拿不到值，还会打出一条 404。此时直接用
 *   localStorage 里的缓存，它就是唯一持久副本。
 */
function restoreRoleOnPageLoad(ctx: Context): () => void {
  const sessionId = readLocalSessionId() || liveSessionId(ctx)
  if (!sessionId) return () => {}
  if (!roleStorageIsDurable()) {
    const cached = findChatbiRole(readLocalRole(sessionId))?.key
    if (cached) applySessionRole(cached)
    return () => {}
  }
  void restoreSessionRole(sessionId)
  return () => {}
}

/** Keep the host's per-session role aligned with the hero selection. */
function installRoleSync(ctx: Context): () => void {
  const conversation = ctx.get?.('conversation') as ConversationTransport | undefined
  if (!conversation || typeof conversation.sendSession !== 'function') return () => {}

  const report = async (session: unknown): Promise<void> => {
    const sessionId = sessionIdOf(session) || currentSessionId(ctx)
    const role = getSelectedRole()
    // Always mirror to local storage: when the server has no database the
    // browser still has a durable binding to read back after a reload.
    writeLocalRole(sessionId, role)
    if (await publishSelectedRole(sessionId) === 'failed') showRoleSyncWarning()
  }

  const original = conversation.sendSession
  const wrapped: SendSession = async function (this: ConversationTransport, session, text, attachmentIds, mode, signal) {
    await report(session)
    return original.call(this, session, text, attachmentIds, mode, signal)
  }
  conversation.sendSession = wrapped

  // Report as soon as the role is picked, so the host already knows it before
  // the first step even when a submission bypasses the wrapper above. This
  // listener sits on the document, so it runs after the role bar's own handler
  // has updated the selection.
  const onRoleClick = (event: Event) => {
    const target = event.target instanceof Element
      ? event.target.closest('[data-databuff-roles] [data-role]')
      : null
    if (!target) return
    // Persist immediately on pick, before any session exists, so a reload
    // during the hero phase still reopens with the same role.
    writeLocalRole('', getSelectedRole())
    void report(undefined)
  }
  document.addEventListener('click', onRoleClick)

  return () => {
    document.removeEventListener('click', onRoleClick)
    if (conversation.sendSession === wrapped) conversation.sendSession = original
  }
}

interface BrowserConfig {
  authRequired: boolean
  authStatusUrl: string
  loginUrl: string
  redirectUrl: string
  authCheckIntervalMs: number
  showTestModeBanner: boolean
  /** 服务端没发现 DataBuff MCP 工具时，顶部横幅给出配置指引。 */
  mcpUnavailable: boolean
  /**
   * 服务端角色存储的落点（服务端探测后注入）。
   *
   * 只有 `db` 才意味着刷新后服务端还留有角色；`memory` 说明数据库后端没启动，
   * 进程重启即空，读回只会得到 404。旧宿主不注入时按 `unknown` 处理。
   */
  roleStorage?: 'db' | 'memory' | 'unknown'
}

/**
 * Config used when the host injected none, so the server-declared default role
 * still resolves against the shipping auth status endpoint.
 */
const FALLBACK_BROWSER_CONFIG: BrowserConfig = {
  authRequired: false,
  authStatusUrl: '/webapi/api/v1/dsh/auth/status',
  loginUrl: '/databuff/login',
  redirectUrl: '',
  authCheckIntervalMs: 60_000,
  showTestModeBanner: true,
  mcpUnavailable: false,
  roleStorage: 'unknown',
}

declare global {
  interface Window {
    __DATABUFF_CHATBI_CONFIG__?: BrowserConfig
    __DATABUFF_WORKSPACE_LOCKED__?: boolean
    __DATABUFF_WORKSPACE_CONFIG__?: LockedWorkspaceConfig
    __DATABUFF_UI_LOCKED__?: boolean
  }
}

function hideNewSessionWorkspacePicker(): () => void {
  const style = document.createElement('style')
  style.id = 'databuff-chatbi-workspace-lock-style'
  style.textContent = `
    [class*="heroWorkspaceRow"] > button[aria-haspopup="menu"] {
      display: none !important;
    }
  `
  document.head.appendChild(style)

  const config = window.__DATABUFF_WORKSPACE_CONFIG__
  const lockedLabel = config?.label?.trim()
    ? `默认工作区：${config.label.trim()}`
    : '默认工作区'
  const placeholders = new Set(['选择一个工作区开始', 'Choose a workspace to start'])
  const sync = () => {
    for (const node of document.querySelectorAll<HTMLElement>('[data-composer-placeholder]')) {
      if (!placeholders.has(node.textContent?.trim() ?? '')) continue
      node.textContent = lockedLabel
      node.dataset.databuffWorkspacePlaceholder = 'true'
    }
    for (const node of document.querySelectorAll<HTMLElement>('[data-placeholder]')) {
      if (!placeholders.has(node.dataset.placeholder?.trim() ?? '')) continue
      node.dataset.placeholder = lockedLabel
      node.setAttribute('aria-label', lockedLabel)
    }
  }
  const observer = new MutationObserver(sync)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true })
  sync()
  return () => {
    observer.disconnect()
    style.remove()
  }
}

/** Single source of truth for admin access, reused by UI gating and delete guard. */
function currentAdminAccess(): boolean {
  let storageValue: string | null = null
  try {
    storageValue = window.localStorage.getItem(ADMIN_STORAGE_KEY)
  } catch {
    // An unreadable storage flag must never grant admin privileges.
  }
  return isAdminAccessGranted(
    window.__DATABUFF_WORKSPACE_CONFIG__?.adminMode === true,
    storageValue,
  )
}

function gateAdminUi(): () => void {
  const style = document.createElement('style')
  style.id = 'databuff-chatbi-admin-ui-visibility-style'
  style.textContent = `
    /* Non-admin: hide the workspace "..." menu (rename / delete workspace). */
    html[data-databuff-chatbi-admin-ui="false"] button[data-context-menu-trigger][aria-haspopup="menu"][aria-label^="工作区“"],
    html[data-databuff-chatbi-admin-ui="false"] button[data-context-menu-trigger][aria-haspopup="menu"][aria-label^="Workspace actions for "] {
      display: none !important;
    }
    html[data-databuff-chatbi-admin-ui="false"] [data-sidebar-right-expand="true"],
    html[data-databuff-chatbi-admin-ui="false"] button[aria-label*="右侧边栏"],
    html[data-databuff-chatbi-admin-ui="false"] button[aria-label*="right sidebar" i],
    html[data-databuff-chatbi-admin-ui="false"] [data-dsh-bottom-toggle="true"],
    html[data-databuff-chatbi-admin-ui="false"] nav[aria-label="全局面板"],
    html[data-databuff-chatbi-admin-ui="false"] nav[aria-label="Global panels"],
    html[data-databuff-chatbi-admin-ui="false"] [class*="footArea"],
    html[data-databuff-chatbi-admin-ui="false"] [data-inset]:has(button[aria-label="账号菜单"]),
    html[data-databuff-chatbi-admin-ui="false"] [data-inset]:has(button[aria-label="Account menu"]),
    html[data-databuff-chatbi-admin-ui="false"] button[aria-label="账号菜单"],
    html[data-databuff-chatbi-admin-ui="false"] button[aria-label="Account menu"] {
      display: none !important;
    }
  `
  document.head.appendChild(style)

  const sync = () => {
    document.documentElement.setAttribute('data-databuff-chatbi-admin-ui', String(currentAdminAccess()))
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === ADMIN_STORAGE_KEY || event.key === null) sync()
  }
  sync()
  window.addEventListener('storage', onStorage)
  window.addEventListener('focus', sync)

  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('focus', sync)
    document.documentElement.removeAttribute('data-databuff-chatbi-admin-ui')
    style.remove()
  }
}

/**
 * Refuse workspace deletion for non-admins. Hiding the "..." button is only a
 * UI convenience; wrapping the runtime service also blocks a direct call or a
 * menu that slips through. The browser-only admin flag is invisible to the
 * server, so the authoritative guard necessarily lives here in the client.
 */
function guardWorkspaceDelete(ctx: Context): () => void {
  const workspaces = (ctx as Context & { get?: (key: string) => unknown }).get?.('workspaces') as WorkspaceDeleteLike | undefined
  if (!workspaces || typeof workspaces.delete !== 'function') return () => {}

  const original = workspaces.delete
  const guarded: WorkspaceDeleteLike['delete'] = async function (this: WorkspaceDeleteLike, workspaceId) {
    if (!currentAdminAccess()) {
      throw new Error('无权限删除工作区：需要管理员权限')
    }
    return original.call(this, workspaceId)
  }
  workspaces.delete = guarded

  return () => {
    if (workspaces.delete === guarded) workspaces.delete = original
  }
}

/** Start the server-selected Workspace once the remote Workspace snapshot is ready. */
function startLockedWorkspace(ctx: Context): () => void {
  const config = window.__DATABUFF_WORKSPACE_CONFIG__
  if (!config?.locked || !config.workspaceId) return () => {}

  const workspaces = (ctx as Context & { get?: (key: string) => unknown }).get?.('workspaces') as WorkspaceStateLike | undefined
  const uiWorkspace = (ctx as Context & { get?: (key: string) => unknown }).get?.('uiWorkspace') as UiWorkspaceLike | undefined
  if (!workspaces?.list || typeof uiWorkspace?.startSession !== 'function') return () => {}

  let started = false
  const start = () => {
    if (started) return
    const snapshot = workspaces.list.getSnapshot()
    if (snapshot.phase !== 'ready' || !snapshot.items?.some(item => item.workspaceId === config.workspaceId)) return
    started = true
    uiWorkspace.startSession(config.workspaceId)
  }
  const unsubscribe = workspaces.list.subscribe(start)
  start()
  return () => {
    unsubscribe()
  }
}

/** Hide administrative surfaces while the active session runs ChatBI. */
function lockSettingsAndPetEntrances(ctx: Context): () => void {
  // The Settings and Plugins entrances stay available unless the deployment
  // opted into the locked surface with DATABUFF_DSH_UI_LOCKED, the same switch
  // that disables the matching loader entries in cordis.patch.yml.
  if (window.__DATABUFF_UI_LOCKED__ !== true) return () => {}
  const style = document.createElement('style')
  style.id = 'databuff-chatbi-admin-surface-lock-style'
  style.textContent = `
    html[data-databuff-chatbi-ui-lock="true"] [class*="settingsArea"],
    html[data-databuff-chatbi-ui-lock="true"] .dshp-settings-trigger,
    html[data-databuff-chatbi-ui-lock="true"] .dshp-pet__icon-button,
    html[data-databuff-chatbi-ui-lock="true"] [data-dshp-pet],
    html[data-databuff-chatbi-ui-lock="true"] [class*="panelRow"][aria-label="插件"],
    html[data-databuff-chatbi-ui-lock="true"] [class*="panelRow"][aria-label="Plugins"],
    html[data-databuff-chatbi-ui-lock="true"] button[aria-label="设置"],
    html[data-databuff-chatbi-ui-lock="true"] button[aria-label="Settings"],
    html[data-databuff-chatbi-ui-lock="true"] button[aria-label*="宠物"],
    html[data-databuff-chatbi-ui-lock="true"] button[aria-label*="Pet"] {
      display: none !important;
      width: 0 !important;
      height: 0 !important;
      min-width: 0 !important;
      min-height: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
      pointer-events: none !important;
    }
  `
  document.head.appendChild(style)

  const selector = [
    '[class*="settingsArea"]',
    '.dshp-settings-trigger',
    '.dshp-pet__icon-button',
    '[data-dshp-pet]',
    '[class*="panelRow"][aria-label="插件"]',
    '[class*="panelRow"][aria-label="Plugins"]',
    'button[aria-label="设置"]',
    'button[aria-label="Settings"]',
    'button[aria-label*="宠物"]',
    'button[aria-label*="Pet"]',
  ].join(',')
  const sessions = getSessions(ctx)
  let locked = false
  const sync = () => {
    const next = isChatBiMode(sessions)
    if (next === locked) return
    locked = next
    if (locked) document.documentElement.setAttribute('data-databuff-chatbi-ui-lock', 'true')
    else document.documentElement.removeAttribute('data-databuff-chatbi-ui-lock')
  }
  const unsubscribe = sessions?.list?.subscribe(sync) ?? (() => {})
  sync()
  const block = (event: Event) => {
    if (!locked) return
    if (event.target instanceof Element && event.target.closest(selector)) {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }
  document.addEventListener('click', block, true)
  document.addEventListener('keydown', block, true)
  return () => {
    unsubscribe()
    document.removeEventListener('click', block, true)
    document.removeEventListener('keydown', block, true)
    document.documentElement.removeAttribute('data-databuff-chatbi-ui-lock')
    style.remove()
  }
}

/** Keep the role transport aligned with the active preset. */
function watchChatBiModeEffects(ctx: Context): () => void {
  const sessions = getSessions(ctx)
  let active = false
  let disposeModeEffects: () => void = () => {}
  const sync = () => {
    const next = isChatBiMode(sessions)
    if (next === active) return
    active = next
    disposeModeEffects()
    if (!next) {
      disposeModeEffects = () => {}
      return
    }
    const disposeRoleSync = installRoleSync(ctx)
    const disposeHero = mountDataBuffHero()
    disposeModeEffects = () => {
      disposeRoleSync()
      disposeHero()
    }
  }
  const unsubscribe = sessions?.list?.subscribe(sync) ?? (() => {})
  sync()
  return () => {
    unsubscribe()
    disposeModeEffects()
  }
}
/** Start the locked DataBuff workspace with the navigation rail collapsed. */
function collapseSidebarByDefault(ctx: Context): () => void {
  const layout = (ctx as Context & { layout?: LayoutController }).layout
  if (!layout || typeof layout.toggleSidebar !== 'function') return () => {}

  let applied = false
  const collapse = () => {
    if (applied) return
    const overlay = document.querySelector<HTMLElement>('[data-shell-overlay]')
    const frame = overlay?.parentElement
    if (!frame) return
    if (!frame.hasAttribute('data-sidebar-collapsed')) layout.toggleSidebar()
    applied = true
  }

  const observer = new MutationObserver(collapse)
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-sidebar-collapsed'],
  })
  collapse()
  return () => {
    observer.disconnect()
  }
}

function renderBanner(text: string, background: string, top = 0): HTMLDivElement {
  const banner = document.createElement('div')
  banner.id = 'databuff-chatbi-auth-banner'
  banner.textContent = text
  banner.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    `top:${top}px`,
    'z-index:2147483647',
    `background:${background}`,
    'color:#fff',
    'font:600 13px/32px system-ui,sans-serif',
    'text-align:center',
    'box-shadow:0 1px 4px rgba(0,0,0,.2)',
  ].join(';')
  document.body.appendChild(banner)
  return banner
}

/**
 * MCP 未配置时的提示横幅。
 *
 * 会话照常创建，横幅说明后果并给出可展开、可复制的配置步骤；用户按步骤
 * 在 DSH profile 的 cordis.patch.yml 里补上 mcp-client 条目并重启即可。
 */
const MCP_SETUP_YAML = `- insert:
    - id: mcp-chatbi-databuff
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: chatbi-databuff
        transport: streamable-http
        url: https://opt.uletm.com/webapi/mcp`

const MCP_SETUP_STEPS = [
  '确认 DSH 用的是需要修复的 profile：默认地址是 ~/.dsh/profiles/web/cordis.patch.yml；若设置了 DSH_HOME，则把 ~/.dsh 换成 <DSH_HOME>。',
  '用文本编辑器打开该文件，它是 YAML 数组，把下方配置追加到文件末尾（不要缩进到已有条目里面）。serverName 必须是 chatbi-databuff，与插件配置一致。',
  '保存后重启 DSH web 服务，再新建会话。若后端要求鉴权，在 config 下补 headers，例如 Authorization: Bearer <token>。',
]

function showMcpUnavailableBanner(): () => void {
  const banner = document.createElement('div')
  banner.id = 'databuff-chatbi-mcp-banner'
  banner.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    'top:0',
    'z-index:2147483647',
    'background:#b45309',
    'color:#fff',
    'font:600 13px/32px system-ui,sans-serif',
    'text-align:center',
    'box-shadow:0 1px 4px rgba(0,0,0,.2)',
  ].join(';')

  const label = document.createElement('span')
  label.textContent = 'DataBuff ChatBI 提示：未检测到 DataBuff MCP 工具，问数工具不可用'
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.textContent = '查看配置方法'
  toggle.style.cssText = [
    'margin-left:12px',
    'padding:2px 10px',
    'border:1px solid rgba(255,255,255,.7)',
    'border-radius:6px',
    'background:transparent',
    'color:#fff',
    'font:600 12px/20px system-ui,sans-serif',
    'cursor:pointer',
    'vertical-align:middle',
  ].join(';')
  banner.append(label, toggle)

  const panel = document.createElement('div')
  panel.id = 'databuff-chatbi-mcp-help'
  panel.hidden = true
  panel.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    // 32px 留给可能同时出现的鉴权横幅，避免两个横幅互相遮挡配置步骤。
    'top:64px',
    'z-index:2147483646',
    'max-height:calc(100vh - 32px)',
    'overflow:auto',
    'padding:14px 20px 18px',
    'background:#fff7ed',
    'color:#7c2d12',
    'font:13px/1.6 system-ui,sans-serif',
    'box-shadow:0 4px 14px rgba(0,0,0,.16)',
  ].join(';')

  const title = document.createElement('strong')
  title.textContent = '配置 DataBuff MCP（追加一次，重启后生效）'
  const list = document.createElement('ol')
  list.style.cssText = 'margin:8px 0;padding-left:22px;'
  for (const step of MCP_SETUP_STEPS) {
    const item = document.createElement('li')
    item.textContent = step
    list.appendChild(item)
  }
  const code = document.createElement('pre')
  code.textContent = MCP_SETUP_YAML
  code.style.cssText = [
    'margin:8px 0',
    'padding:10px 12px',
    'border:1px solid #fed7aa',
    'border-radius:8px',
    'background:#fff',
    'color:#431407',
    'font:12px/1.5 ui-monospace,Consolas,monospace',
    'white-space:pre-wrap',
    'word-break:break-all',
  ].join(';')
  const copy = document.createElement('button')
  copy.type = 'button'
  copy.textContent = '复制这段 YAML'
  copy.style.cssText = [
    'padding:5px 12px',
    'border:1px solid #b45309',
    'border-radius:6px',
    'background:#b45309',
    'color:#fff',
    'font:600 12px/18px system-ui,sans-serif',
    'cursor:pointer',
  ].join(';')
  copy.addEventListener('click', () => {
    const clipboard = navigator.clipboard
    if (!clipboard) {
      copy.textContent = '请手动选中上面的配置'
      return
    }
    void clipboard.writeText(MCP_SETUP_YAML)
      .then(() => { copy.textContent = '已复制' })
      .catch(() => { copy.textContent = '复制失败，请手动选中' })
  })
  panel.append(title, list, code, copy)

  toggle.addEventListener('click', () => {
    panel.hidden = !panel.hidden
    toggle.textContent = panel.hidden ? '查看配置方法' : '收起配置方法'
  })

  document.body.append(banner, panel)
  return () => {
    banner.remove()
    panel.remove()
  }
}

export function redirectToLogin(config: BrowserConfig): void {
  const redirectUrl = config.redirectUrl || window.location.href
  window.location.assign(safeLoginUrl(config.loginUrl, redirectUrl))
}

/** One auth status body, or undefined when the response is not a JSON object. */
async function readStatusPayload(response: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const payload = await response.json() as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
    return payload as Record<string, unknown>
  } catch {
    // A 2xx body that is not JSON (a SPA shell, an empty reply) is not the
    // auth status endpoint; the next candidate gets a chance.
    return undefined
  }
}

/** The `role` a status body declares, tolerating a `data` wrapper. */
function declaredRoleOf(payload: Record<string, unknown> | undefined): unknown {
  if (!payload) return undefined
  const wrapped = payload.data
  const nested = wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped)
    ? (wrapped as { role?: unknown }).role
    : undefined
  return payload.role ?? nested
}

/**
 * Auth status request, carrying both the login state and the declared role.
 *
 * Candidates are tried in order (same-origin first, the local dev server as a
 * fallback): a deployment behind a reverse proxy answers on the same origin,
 * while a local page may only have the DataBuff backend on the dev port. The
 * first candidate that answers 2xx with a JSON object wins, so an HTML shell
 * or an empty reply never masks a working endpoint.
 */
export async function readAuthStatus(config: BrowserConfig): Promise<{
  authenticated: boolean
  role?: unknown
}> {
  for (const url of resolveAuthStatusUrlCandidates(
    config.authStatusUrl,
    window.location.hostname,
    window.location.origin,
  )) {
    try {
      const response = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      })
      if (!response.ok) continue
      const payload = await readStatusPayload(response)
      if (!payload) continue
      return { authenticated: true, role: declaredRoleOf(payload) }
    } catch {
      // An unreachable candidate simply falls through to the next one.
    }
  }
  return { authenticated: false }
}

export async function checkAuthentication(config: BrowserConfig): Promise<boolean> {
  if (!config.authRequired) return true
  return (await readAuthStatus(config)).authenticated
}

/**
 * Adopt the default role declared by the auth status endpoint.
 *
 * Read once at startup: a missing endpoint, a non-JSON body, or a `role` value
 * that names no known role all leave the existing default (智能问数) in place.
 */
async function syncServerDefaultRole(config: BrowserConfig): Promise<void> {
  const status = await readAuthStatus(config)
  if (!findChatbiRole(status.role)) {
    // 明确区分“接口没给角色”和“给了但界面没变”，排查时不必靠猜。
    console.info(
      '[databuff-chatbi] auth/status 未提供可识别的 role，角色条沿用本地默认值。',
      status.role,
    )
    return
  }
  applyServerDefaultRole(status.role)
}

export function apply(ctx: Context): void {
  const config = window.__DATABUFF_CHATBI_CONFIG__

  ctx.effect(gateAdminUi, 'databuff-chatbi.admin-ui-visibility')
  ctx.effect(() => guardWorkspaceDelete(ctx), 'databuff-chatbi.workspace-delete-guard')
  ctx.effect(() => lockSettingsAndPetEntrances(ctx), 'databuff-chatbi.admin-surface-lock')
  ctx.effect(() => watchChatBiModeEffects(ctx), 'databuff-chatbi.mode-effects')
  ctx.effect(() => restoreRoleOnPageLoad(ctx), 'databuff-chatbi.session-role-restore')

  const browser = config ?? FALLBACK_BROWSER_CONFIG

  // 登录与登录态验证已由 dsh-login 插件统一负责（登录墙 + 会话校验），
  // chatbi 不再请求 authStatusUrl，也不再读取接口声明的默认角色。
  // 需要恢复时取消下面两段注释即可。
  // The declared default role is independent of the login check below, so it
  // is resolved even when the host injected no config or disabled auth.
  // void syncServerDefaultRole(browser)

  // MCP 没配好时不再阻断会话创建，用顶部横幅给出带步骤的配置指引。
  ctx.effect(
    () => browser.mcpUnavailable ? showMcpUnavailableBanner() : () => {},
    'databuff-chatbi.mcp-unavailable-banner',
  )

  if (window.__DATABUFF_WORKSPACE_LOCKED__ === true) {
    ctx.effect(() => startLockedWorkspace(ctx), 'databuff-chatbi.default-workspace-session')
    ctx.effect(hideNewSessionWorkspacePicker, 'databuff-chatbi.workspace-picker-lock')
    ctx.effect(() => collapseSidebarByDefault(ctx), 'databuff-chatbi.sidebar-default-collapsed')
  }
  if (!config) return

  // 登录校验与未登录跳转已停用：登录墙、会话过期跳转、登录失效横幅
  // 都交给 dsh-login；聊天界面的“测试模式”提示横幅也随之停用。
  // 恢复时取消整段注释即可。
  // ctx.effect(() => {
  //   let stopped = false
  //   let timer: ReturnType<typeof setTimeout> | undefined
  //   let banner: HTMLDivElement | undefined
  //
  //   const bannerTop = config.mcpUnavailable ? 32 : 0
  //   if (!config.authRequired && config.showTestModeBanner) {
  //     banner = renderBanner('DataBuff ChatBI 测试模式：登录鉴权已关闭', '#b45309', bannerTop)
  //   }
  //
  //   const verify = async () => {
  //     const authenticated = await checkAuthentication(config)
  //     if (stopped) return
  //     if (!authenticated) {
  //       if (!banner) banner = renderBanner('DataBuff 登录已失效，正在跳转登录页…', '#b91c1c', bannerTop)
  //       redirectToLogin(config)
  //       return
  //     }
  //     timer = setTimeout(verify, config.authCheckIntervalMs)
  //   }
  //
  //   void verify()
  //   return () => {
  //     stopped = true
  //     if (timer) clearTimeout(timer)
  //     banner?.remove()
  //   }
  // })
}
