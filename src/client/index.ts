import type { Context } from '@deepseek-ai/cordis'
import { ADMIN_STORAGE_KEY, isAdminAccessGranted } from '../admin-access'
import { safeLoginUrl } from '../policy'
import { findChatbiRole, roleSyncUrlCandidates } from '../roles'
import { applyServerDefaultRole, applySessionRole, clearSessionRole, getSelectedRole, mountDataBuffHero } from './hero'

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

async function postRoleReport(url: string, sessionId: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ sessionId, role: getSelectedRole() }),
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
  const discovered = roleSyncUrlCandidates(document.baseURI, window.location.pathname)
  const candidates = roleSyncEndpoint
    ? [roleSyncEndpoint, ...discovered.filter(url => url !== roleSyncEndpoint)]
    : discovered
  for (const url of candidates) {
    if (await postRoleReport(url, sessionId)) {
      roleSyncEndpoint = url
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

function writeLocalRole(sessionId: string, role: string): void {
  try {
    window.localStorage.setItem(ROLE_STORAGE_LAST, role)
    if (sessionId) window.localStorage.setItem(`${ROLE_STORAGE_PREFIX}${sessionId}`, role)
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
 * Current session id, read fresh on every check.
 *
 * The `sessions` service can mount after this plugin (immediately: true), so it
 * is resolved lazily rather than once at setup time.
 */
function liveSessionId(ctx: Context): string {
  const current = getSessions(ctx)?.list?.getSnapshot()?.current
  return typeof current === 'string' ? current.trim() : ''
}

/**
 * Read each ChatBI session's role once, when it becomes the active session.
 *
 * Triggers mirror the role bar's own mounting: a MutationObserver on
 * `data-phase` plus a retrying subscription to the session list. Both are
 * needed because (a) the session service may be absent at setup time and
 * (b) reloads preserve `data-phase=active` without emitting a phase change.
 * No `isChatBiMode` gate here: this plugin only loads for the ChatBI preset,
 * so any current session id is a valid restore target.
 */
function restoreRoleOnSessionEnter(ctx: Context): () => void {
  const restored = new Set<string>()
  let lastSessionId = ''
  const check = () => {
    const sessionId = liveSessionId(ctx)
    if (!sessionId || restored.has(sessionId)) return
    // A different session may have a different bound role; drop the previous
    // binding before reading this one back.
    if (sessionId !== lastSessionId) clearSessionRole()
    lastSessionId = sessionId
    restored.add(sessionId)
    void restoreSessionRole(sessionId)
  }

  // (1) Subscribe to the session list, retrying until the service appears.
  let unsubscribe: (() => void) | undefined
  let retry: ReturnType<typeof setInterval> | undefined
  const subscribeWhenReady = () => {
    if (unsubscribe) return
    const sessions = getSessions(ctx)
    if (sessions?.list) {
      unsubscribe = sessions.list.subscribe(check)
      check()
    } else if (!retry) {
      retry = setInterval(subscribeWhenReady, 200)
    }
  }
  subscribeWhenReady()

  // (2) Also watch the DOM phase, matching the role bar's own trigger. This
  // covers the moment `data-phase` flips to active on send and on navigation.
  const observer = new MutationObserver(check)
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-phase'],
  })

  return () => {
    observer.disconnect()
    if (retry) clearInterval(retry)
    unsubscribe?.()
  }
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

function renderBanner(text: string, background: string): HTMLDivElement {
  const banner = document.createElement('div')
  banner.id = 'databuff-chatbi-auth-banner'
  banner.textContent = text
  banner.style.cssText = [
    'position:fixed',
    'left:0',
    'right:0',
    'top:0',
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

export function redirectToLogin(config: BrowserConfig): void {
  const redirectUrl = config.redirectUrl || window.location.href
  window.location.assign(safeLoginUrl(config.loginUrl, redirectUrl))
}

/** Read the `role` field a deployment may declare, tolerating a `data` wrapper. */
async function readDeclaredRole(response: Response): Promise<unknown> {
  try {
    const payload = await response.json() as unknown
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
    const record = payload as { role?: unknown; data?: { role?: unknown } | null }
    return record.role ?? record.data?.role
  } catch {
    // A 2xx body that is not JSON simply declares no role.
    return undefined
  }
}

/** One auth status request, carrying both the login state and the declared role. */
export async function readAuthStatus(config: BrowserConfig): Promise<{
  authenticated: boolean
  role?: unknown
}> {
  try {
    const response = await fetch(config.authStatusUrl, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    })
    if (!response.ok) return { authenticated: false }
    return { authenticated: true, role: await readDeclaredRole(response) }
  } catch {
    return { authenticated: false }
  }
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
  applyServerDefaultRole(status.role)
}

export function apply(ctx: Context): void {
  const config = window.__DATABUFF_CHATBI_CONFIG__

  ctx.effect(gateAdminUi, 'databuff-chatbi.admin-ui-visibility')
  ctx.effect(() => guardWorkspaceDelete(ctx), 'databuff-chatbi.workspace-delete-guard')
  ctx.effect(() => lockSettingsAndPetEntrances(ctx), 'databuff-chatbi.admin-surface-lock')
  ctx.effect(() => watchChatBiModeEffects(ctx), 'databuff-chatbi.mode-effects')
  ctx.effect(() => restoreRoleOnSessionEnter(ctx), 'databuff-chatbi.session-role-restore')

  // The declared default role is independent of the login check below, so it
  // is resolved even when the host injected no config or disabled auth.
  void syncServerDefaultRole(config ?? FALLBACK_BROWSER_CONFIG)

  if (window.__DATABUFF_WORKSPACE_LOCKED__ === true) {
    ctx.effect(() => startLockedWorkspace(ctx), 'databuff-chatbi.default-workspace-session')
    ctx.effect(hideNewSessionWorkspacePicker, 'databuff-chatbi.workspace-picker-lock')
    ctx.effect(() => collapseSidebarByDefault(ctx), 'databuff-chatbi.sidebar-default-collapsed')
  }
  if (!config) return

  ctx.effect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let banner: HTMLDivElement | undefined

    if (!config.authRequired && config.showTestModeBanner) {
      banner = renderBanner('DataBuff ChatBI 测试模式：登录鉴权已关闭', '#b45309')
    }

    const verify = async () => {
      const authenticated = await checkAuthentication(config)
      if (stopped) return
      if (!authenticated) {
        if (!banner) banner = renderBanner('DataBuff 登录已失效，正在跳转登录页…', '#b91c1c')
        redirectToLogin(config)
        return
      }
      timer = setTimeout(verify, config.authCheckIntervalMs)
    }

    void verify()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      banner?.remove()
    }
  })
}
