import { describe, expect, it } from 'vitest'
import {
  findChatbiRole,
  parseChatbiRoleSyncPayload,
  parseRoleQuery,
  roleSyncUrlCandidates,
} from '../src/roles'

describe('role sync payload validation', () => {
  it('accepts a known role and trims the session id', () => {
    expect(parseChatbiRoleSyncPayload({ sessionId: ' session-1 ', role: 'inspection' }))
      .toMatchObject({ sessionId: 'session-1', role: { key: 'inspection' } })
  })

  it('rejects empty session ids and unknown roles', () => {
    expect(parseChatbiRoleSyncPayload({ sessionId: ' ', role: 'query' })).toBeUndefined()
    expect(parseChatbiRoleSyncPayload({ sessionId: 'session-1', role: 'admin' })).toBeUndefined()
  })

  it('rejects non-object payloads', () => {
    expect(parseChatbiRoleSyncPayload(null)).toBeUndefined()
    expect(parseChatbiRoleSyncPayload([])).toBeUndefined()
  })
})

describe('GET role report query', () => {
  it('accepts a session id plus a role key', () => {
    expect(parseRoleQuery(' session-1 ', 'operations'))
      .toMatchObject({ sessionId: 'session-1', role: { key: 'operations' } })
  })

  it('accepts a display name as the role, for address-bar testing', () => {
    expect(parseRoleQuery('session-1', '\u8fd0\u7ef4\u4e13\u5bb6')?.role.key).toBe('operations')
  })

  it('rejects a missing session id or an unknown role', () => {
    expect(parseRoleQuery('  ', 'operations')).toBeUndefined()
    expect(parseRoleQuery('session-1', 'admin')).toBeUndefined()
    expect(parseRoleQuery(undefined, 'query')).toBeUndefined()
  })
})

describe('role sync endpoint candidates', () => {
  it('prefers the proxied page base over the origin root', () => {
    expect(roleSyncUrlCandidates('https://opt.uletm.com/dsh/', '/dsh/')[0])
      .toBe('https://opt.uletm.com/dsh/dsh-chatbi-role')
  })

  it('keeps the origin root as a fallback and never duplicates it', () => {
    const candidates = roleSyncUrlCandidates('https://opt.uletm.com/', '/')
    expect(candidates).toEqual(['https://opt.uletm.com/dsh-chatbi-role', '/dsh-chatbi-role'])
  })

  it('covers a base URI without a trailing slash', () => {
    expect(roleSyncUrlCandidates('https://opt.uletm.com/dsh', '/dsh/session/1'))
      .toContain('/dsh/dsh-chatbi-role')
  })

  it('survives an unparsable base URI', () => {
    expect(roleSyncUrlCandidates('not a url', '/dsh/')).toEqual([
      '/dsh/dsh-chatbi-role',
      '/dsh-chatbi-role',
    ])
  })
})

describe('server-declared default role', () => {
  it('accepts the four display names', () => {
    expect(findChatbiRole('\u667a\u80fd\u95ee\u6570')?.key).toBe('query')
    expect(findChatbiRole('\u667a\u80fd\u5de1\u68c0')?.key).toBe('inspection')
    expect(findChatbiRole('\u4ea7\u54c1\u7b54\u7591')?.key).toBe('support')
    expect(findChatbiRole('\u8fd0\u7ef4\u4e13\u5bb6')?.key).toBe('operations')
  })

  it('accepts role keys regardless of case and surrounding space', () => {
    expect(findChatbiRole(' Operations ')?.key).toBe('operations')
    expect(findChatbiRole('QUERY')?.key).toBe('query')
  })

  it('rejects unknown values and non-strings', () => {
    expect(findChatbiRole('\u7ba1\u7406\u5458')).toBeUndefined()
    expect(findChatbiRole('')).toBeUndefined()
    expect(findChatbiRole('   ')).toBeUndefined()
    expect(findChatbiRole(42)).toBeUndefined()
    expect(findChatbiRole(undefined)).toBeUndefined()
    expect(findChatbiRole(null)).toBeUndefined()
  })
})
