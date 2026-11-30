import { describe, expect, it } from 'vitest'
import {
  resolveAdminMode,
  resolveWorkspaceLock,
} from '../src/workspace-policy'

describe('workspace locking', () => {
  it('lets the explicit hide switch override admin mode', () => {
    expect(resolveWorkspaceLock('true', 'false', 'true')).toBe(true)
    expect(resolveWorkspaceLock('false', 'true', 'false')).toBe(false)
  })

  it('preserves the legacy lock and admin switches when unset', () => {
    expect(resolveWorkspaceLock(undefined, 'true', 'false')).toBe(true)
    expect(resolveWorkspaceLock(undefined, 'true', 'true')).toBe(false)
  })

  it('recognizes the server-wide admin mode for browser UI visibility', () => {
    expect(resolveAdminMode('true')).toBe(true)
    expect(resolveAdminMode('false')).toBe(false)
    expect(resolveAdminMode(undefined)).toBe(false)
  })
})
