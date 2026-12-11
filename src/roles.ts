/**
 * DataBuff ChatBI role catalog shared by the host policy and the browser hero.
 *
 * The browser selects the active role; the host turns that selection into
 * model-facing context through the DSH context-injection channel
 * (`agent/pre-step` → `user/message` with a producer `source`). The directive
 * therefore never becomes part of the user's own message text.
 */

/** One selectable ChatBI role and the skill its directive loads. */
export interface ChatbiRole {
  /** Stable identifier reported by the browser and stored per session. */
  readonly key: string
  /** Short glyph rendered by the hero role bar. */
  readonly icon: string
  /** Model- and user-facing role name. */
  readonly label: string
  /** DSH skill the injected directive asks the model to load. */
  readonly skill: string
}

/** Roles offered by the hero role bar, in display order. */
export const CHATBI_ROLES: readonly ChatbiRole[] = [
  { key: 'query', icon: '\u25a5', label: '\u667a\u80fd\u95ee\u6570', skill: 'databuff-query' },
  { key: 'inspection', icon: '\u25c9', label: '\u667a\u80fd\u5de1\u68c0', skill: 'databuff-inspection' },
  { key: 'support', icon: '?', label: '\u4ea7\u54c1\u7b54\u7591', skill: 'databuff-product-support' },
  { key: 'operations', icon: '\u265f', label: '\u8fd0\u7ef4\u4e13\u5bb6', skill: 'databuff-operations' },
]

/** Role in force before the browser has reported a selection. */
export const DEFAULT_CHATBI_ROLE = 'query'

/**
 * Durable `MessageSourceMap` kind naming this plugin's injected context.
 *
 * `dsh-client-ui-chat` renders an unknown producer kind as an `inject` context
 * row labelled with the kind itself, so the plugin id doubles as the label.
 */
export const CHATBI_ROLE_SOURCE_KIND = 'databuff-role'

/**
 * Same-origin endpoint the browser reports the selected role to.
 *
 * Deliberately outside the DataBuff backend namespaces (`/webapi/*`,
 * `/databuff/*`) so a reverse proxy that forwards everything else to DSH keeps
 * routing it to the DSH web server.
 */
export const CHATBI_ROLE_SYNC_PATH = '/dsh-chatbi-role'

/**
 * Candidate URLs for the role report endpoint, most likely first.
 *
 * The DSH web app is often served under a reverse-proxy path prefix (`/dsh/`),
 * and that proxy strips the prefix before forwarding to DSH. Posting to the
 * origin root therefore reaches the gateway instead of the plugin route, which
 * answers 404/500 with an HTML body. The client tries the page base first and
 * accepts only the endpoint's own 204, so a gateway that answers 200 with the
 * SPA shell can never be mistaken for a successful report.
 */
export function roleSyncUrlCandidates(baseUri: string, pathname: string): string[] {
  const candidates: string[] = []
  const push = (value: string): void => {
    if (value && !candidates.includes(value)) candidates.push(value)
  }
  try {
    push(new URL(CHATBI_ROLE_SYNC_PATH.replace(/^\//, ''), baseUri).href)
  } catch {
    // An unparsable base URI simply contributes no candidate.
  }
  const firstSegment = pathname.split('/').filter(Boolean)[0]
  if (firstSegment) push(`/${firstSegment}${CHATBI_ROLE_SYNC_PATH}`)
  push(CHATBI_ROLE_SYNC_PATH)
  return candidates
}

/** Validate the browser's role report before storing it for a session. */
export function parseChatbiRoleSyncPayload(value: unknown): {
  sessionId: string
  role: ChatbiRole
} | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const payload = value as Record<string, unknown>
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
  const role = CHATBI_ROLES.find(item => item.key === payload.role)
  if (!sessionId || !role) return undefined
  return { sessionId, role }
}

/**
 * Validate a GET role-report query (`?sessionId=&role=`).
 *
 * Returns undefined for a missing session id or an unrecognised role; a present
 * role is matched by key or display name so an address-bar GET can use either.
 */
export function parseRoleQuery(sessionId: unknown, role: unknown): {
  sessionId: string
  role: ChatbiRole
} | undefined {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!id) return undefined
  const matched = findChatbiRole(role)
  if (!matched) return undefined
  return { sessionId: id, role: matched }
}

/** Resolve a reported role key, falling back to the default role. */
export function resolveChatbiRole(key: unknown): ChatbiRole {
  return CHATBI_ROLES.find(role => role.key === key)
    ?? CHATBI_ROLES.find(role => role.key === DEFAULT_CHATBI_ROLE)
    ?? CHATBI_ROLES[0]!
}

/**
 * Resolve a role from a server-declared value, or `undefined` when it names none.
 *
 * The auth status endpoint declares the default role by its display name
 * (智能问数 / 智能巡检 / 产品答疑 / 运维专家); the stable key is accepted too so a
 * deployment may report either form. Matching is exact apart from key case, so
 * an unexpected value never silently selects the wrong role.
 */
export function findChatbiRole(value: unknown): ChatbiRole | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (!text) return undefined
  const lowered = text.toLowerCase()
  return CHATBI_ROLES.find(role => role.label === text || role.key === lowered)
}

/** Model-facing directive text injected as context for one role. */
export function roleDirectiveText(role: ChatbiRole): string {
  return [
    'DataBuff system role directive.',
    `Role: ${role.label}.`,
    `Before answering, load the ${role.skill} skill with the skill tool and follow that workflow.`,
  ].join(' ')
}

/** One-line account rendered on the collapsed context row. */
export function roleDirectiveSummary(role: ChatbiRole): string {
  return `DataBuff \u89d2\u8272\uff1a${role.label}`
}
