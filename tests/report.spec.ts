import { describe, expect, it } from 'vitest'
import {
  buildReportSessionTitle,
  buildReportUrl,
  loadReportEntry,
  loadReportIndex,
  normalizeReportFileName,
  normalizeReportIndex,
  normalizeReportPublicBaseUrl,
  reportContentDisposition,
  resolveReportDirectory,
  resolveReportIndexFile,
  sanitizeReportHtml,
  writeReportIndex,
  writeReportEntry,
} from '../src/report'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

describe('report naming', () => {
  const now = new Date('2026-09-22T02:00:00.000Z')

  it('uses the explicit report title with the Shanghai date', () => {
    expect(buildReportSessionTitle('metrics.html', '<h1>ignored</h1>', '服务健康巡检报告', now))
      .toBe('2026-09-22 服务健康巡检报告')
  })

  it('falls back to the HTML title and avoids a duplicate date', () => {
    expect(buildReportSessionTitle(
      'metrics.html', '<title>2026-09-22 JVM 指标趋势</title>', undefined, now,
    )).toBe('2026-09-22 JVM 指标趋势')
  })

  it('keeps report file names plain and strips active content', () => {
    expect(normalizeReportFileName('服务 巡检')).toBe('服务-巡检.html')
    expect(sanitizeReportHtml('<h1>x</h1><script>alert(1)</script>')).not.toContain('<script>')
  })

  it('resolves report directories from the workspace unless an absolute path is configured', () => {
    const workspace = resolve('session-workspace')
    expect(resolveReportDirectory(workspace)).toBe(join(workspace, 'databuff-reports'))
    expect(resolveReportDirectory(workspace, 'exports/reports')).toBe(join(workspace, 'exports', 'reports'))

    const absolute = resolve('shared-reports')
    expect(resolveReportDirectory(workspace, absolute)).toBe(absolute)
  })

  it('builds browser URLs with an optional public base path', () => {
    const base = normalizeReportPublicBaseUrl('https://opt.beta.uletm.com/dsh/')
    expect(buildReportUrl(base, '/databuff-chatbi/reports/token'))
      .toBe('https://opt.beta.uletm.com/dsh/databuff-chatbi/reports/token')
    expect(buildReportUrl('', '/databuff-chatbi/reports/token'))
      .toBe('/databuff-chatbi/reports/token')
  })

  it('emits an RFC 5987 filename for direct downloads with non-ASCII names', () => {
    const header = reportContentDisposition('attachment', '服务巡检.html')
    expect(header).toContain('attachment; filename="')
    expect(header).toContain("filename*=UTF-8''")
    expect(header).toContain('%E6%9C%8D%E5%8A%A1%E5%B7%A1%E6%A3%80.html')
  })
})

describe('report index persistence', () => {
  const goodToken = 'FjulaJaZ1Tdud-o2YJTetU6bT4W1sLrw'
  const directory = resolve('/srv/databuff-reports')

  it('resolves the index path from an absolute env override, otherwise from home', () => {
    const override = resolve('/srv/state/report-index.json')
    expect(resolveReportIndexFile({ DATABUFF_DSH_REPORT_INDEX_FILE: `  ${override}  ` })).toBe(override)
    expect(() => resolveReportIndexFile({ DATABUFF_DSH_REPORT_INDEX_FILE: 'relative.json' }))
      .toThrow(/absolute path/)
  })

  it('uses the database plugin shared workspace root for the report index by default', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'chatbi-shared-report-index-'))
    try {
      const configFile = join(tempDir, '.dsh-storage-db.json')
      const sharedRoot = join(tempDir, 'shared-workspaces')
      writeFileSync(configFile, JSON.stringify({ sharedWorkspaceRoot: sharedRoot }))
      expect(resolveReportIndexFile({ DSH_STORAGE_DB_CONFIG_PATH: configFile }))
        .toBe(join(sharedRoot, '.databuff-chatbi', 'report-index.json'))
      expect(resolveReportIndexFile({
        DSH_STORAGE_DB_CONFIG_PATH: configFile,
        DATABUFF_DSH_REPORT_INDEX_FILE: join(tempDir, 'override.json'),
      })).toBe(join(tempDir, 'override.json'))
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('keeps only valid tokens, absolute directories, plain names, and existing files', () => {
    const input = {
      version: 1,
      entries: {
        [goodToken]: { directory, fileName: '报告.html' },
        short: { directory, fileName: 'ok.html' },
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa': { directory: 'relative/reports', fileName: 'ok.html' },
        'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb': { directory, fileName: '../escape.html' },
        'cccccccccccccccccccccccccccccccc': { directory, fileName: 'gone.html' },
      },
    }
    const index = normalizeReportIndex(input, path => path === join(directory, '报告.html'))
    expect(Object.keys(index.entries)).toEqual([goodToken])
    expect(index.entries[goodToken]).toEqual({ directory, fileName: '报告.html' })
  })

  it('returns an empty index for malformed payloads', () => {
    expect(normalizeReportIndex(null).entries).toEqual({})
    expect(normalizeReportIndex({ version: 2, entries: {} }).entries).toEqual({})
    expect(normalizeReportIndex({ version: 1, entries: [] }).entries).toEqual({})
  })

  it('round-trips the index through disk', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'chatbi-report-index-'))
    try {
      const reportFile = join(tempDir, 'saved.html')
      writeFileSync(reportFile, '<h1>ok</h1>')
      const indexFile = join(tempDir, 'state', 'report-index.json')
      writeReportIndex(indexFile, {
        version: 1,
        entries: { [goodToken]: { directory: tempDir, fileName: 'saved.html' } },
      })
      expect(loadReportIndex(indexFile).entries[goodToken]).toEqual({
        directory: tempDir,
        fileName: 'saved.html',
      })
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('reads report token mappings from per-token shared entries on each lookup', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'chatbi-report-entry-'))
    try {
      const reportFile = join(tempDir, 'saved.html')
      writeFileSync(reportFile, '<h1>ok</h1>')
      const indexFile = join(tempDir, 'state', 'report-index.json')
      const report = { directory: tempDir, fileName: 'saved.html' }
      writeReportEntry(indexFile, goodToken, report)

      expect(loadReportEntry(indexFile, goodToken)).toEqual(report)
      expect(loadReportEntry(indexFile, goodToken)).toEqual(report)
      expect(loadReportEntry(indexFile, 'invalid')).toBeUndefined()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('keeps resolving entries from the legacy index file', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'chatbi-legacy-report-index-'))
    try {
      writeFileSync(join(tempDir, 'saved.html'), '<h1>ok</h1>')
      const indexFile = join(tempDir, 'report-index.json')
      const report = { directory: tempDir, fileName: 'saved.html' }
      writeReportIndex(indexFile, {
        version: 1,
        entries: { [goodToken]: report },
      })

      expect(loadReportEntry(indexFile, goodToken)).toEqual(report)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})
