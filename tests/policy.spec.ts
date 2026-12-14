import { describe, expect, it, vi } from 'vitest'
import {
  createAllowedToolSet,
  isAllowedTool,
  publicToolName,
  resolveAuthStatusUrl,
  resolveAuthStatusUrlCandidates,
  safeLoginUrl,
} from '../src/policy'
import { normalizeConfig } from '../src/index'

describe('DataBuff tool policy', () => {
  it('qualifies raw MCP names with the configured server namespace', () => {
    expect(publicToolName('queryMetricData')).toBe('mcp__chatbi-databuff__queryMetricData')
    expect(publicToolName('queryMetricData', 'apm')).toBe('mcp__apm__queryMetricData')
  })

  it('allows only exact configured DataBuff tools', () => {
    const allowed = createAllowedToolSet(['queryMetricData', 'getTableSchema'])
    expect(isAllowedTool('mcp__chatbi-databuff__queryMetricData', allowed)).toBe(true)
    expect(isAllowedTool('mcp__chatbi-databuff__queryDorisBusinessData', allowed)).toBe(false)
    expect(isAllowedTool('skill', allowed)).toBe(true)
    expect(isAllowedTool('saveChatbiHtmlReport', allowed)).toBe(true)
    expect(isAllowedTool('bash', allowed)).toBe(false)
    expect(isAllowedTool('read', allowed)).toBe(false)
  })

  it('normalizes empty values and clamps the auth interval', () => {
    const config = normalizeConfig({
      serverName: ' ',
      allowedTools: [' queryMetricData ', '', 'queryMetricData'],
      authCheckIntervalMs: 100,
    })
    expect(config.serverName).toBe('chatbi-databuff')
    expect(config.allowedTools).toEqual(['queryMetricData'])
    expect(config.authCheckIntervalMs).toBe(10_000)
    expect(config.authRequired).toBe(false)
    expect(config.reportDirectory).toBe('')
    expect(config.reportPublicBaseUrl).toBe('')
  })

  it('allows authentication to be explicitly enabled', () => {
    expect(normalizeConfig({ authRequired: true }).authRequired).toBe(true)
  })

  it('trims configured report storage and public URL values', () => {
    const config = normalizeConfig({
      reportDirectory: ' /data/reports ',
      reportPublicBaseUrl: ' https://dsh.example.test/ai/ ',
    })
    expect(config.reportDirectory).toBe('/data/reports')
    expect(config.reportPublicBaseUrl).toBe('https://dsh.example.test/ai/')
  })

  it('keeps the administration surfaces visible unless the switch is set', () => {
    vi.stubEnv('DATABUFF_DSH_UI_LOCKED', '')
    expect(normalizeConfig({}).uiLocked).toBe(false)
    vi.stubEnv('DATABUFF_DSH_UI_LOCKED', 'true')
    expect(normalizeConfig({}).uiLocked).toBe(true)
    vi.unstubAllEnvs()
  })

  it('builds an encoded login redirect', () => {
    expect(safeLoginUrl('/databuff/login', 'https://example.test/ai?a=1')).toBe(
      '/databuff/login?redirect=https%3A%2F%2Fexample.test%2Fai%3Fa%3D1',
    )
    expect(safeLoginUrl('/login?lang=zh', '/ai')).toBe('/login?lang=zh&redirect=%2Fai')
  })

  it('points the auth status request at localhost:5173 on local hosts', () => {
    expect(resolveAuthStatusUrl('/webapi/api/v1/dsh/auth/status', '127.0.0.1')).toBe(
      'http://localhost:5173/webapi/api/v1/dsh/auth/status',
    )
    expect(resolveAuthStatusUrl('/webapi/api/v1/dsh/auth/status', 'localhost')).toBe(
      'http://localhost:5173/webapi/api/v1/dsh/auth/status',
    )
    expect(resolveAuthStatusUrl('/webapi/api/v1/dsh/auth/status?a=1', 'LOCALHOST')).toBe(
      'http://localhost:5173/webapi/api/v1/dsh/auth/status?a=1',
    )
    // 绝对地址同样只换域名，路径与查询串保留。
    expect(resolveAuthStatusUrl('https://opt.uletm.com/webapi/api/v1/dsh/auth/status', '127.0.0.1')).toBe(
      'http://localhost:5173/webapi/api/v1/dsh/auth/status',
    )
  })

  it('leaves the auth status URL untouched on every other host', () => {
    expect(resolveAuthStatusUrl('/webapi/api/v1/dsh/auth/status', 'dsh.example.test')).toBe(
      '/webapi/api/v1/dsh/auth/status',
    )
    expect(resolveAuthStatusUrl('https://opt.uletm.com/webapi/api/v1/dsh/auth/status', '10.0.0.8')).toBe(
      'https://opt.uletm.com/webapi/api/v1/dsh/auth/status',
    )
    // 形似但不是本地主机名，不应被改写。
    expect(resolveAuthStatusUrl('/webapi/api/v1/dsh/auth/status', 'localhost.evil.test')).toBe(
      '/webapi/api/v1/dsh/auth/status',
    )
  })

  it('tries the same origin first and the local dev server second', () => {
    expect(resolveAuthStatusUrlCandidates('/webapi/api/v1/dsh/auth/status', 'dsh.example.test')).toEqual([
      '/webapi/api/v1/dsh/auth/status',
    ])
    expect(resolveAuthStatusUrlCandidates('/webapi/api/v1/dsh/auth/status', '127.0.0.1')).toEqual([
      '/webapi/api/v1/dsh/auth/status',
      'http://localhost:5173/webapi/api/v1/dsh/auth/status',
    ])
  })
})
