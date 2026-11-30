import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export const REPORT_TOOL_NAME = 'saveChatbiHtmlReport'
export const MAX_REPORT_BYTES = 2 * 1024 * 1024
const REPORT_ROUTE = '/databuff-chatbi/reports'

/**
 * 报告链接的 token→文件映射持久化文件。
 *
 * token 是随机值，不编码任何路径信息；只把映射落到磁盘，DSH 重启后可继续访问旧链接。
 * 默认放在服务用户的 home 下，避免随会话工作区变化而漂移。
 */
const REPORT_INDEX_ENV = 'DATABUFF_DSH_REPORT_INDEX_FILE'
const DEFAULT_INDEX_FILE = '.databuff-chatbi/report-index.json'
const INDEX_VERSION = 1
const MAX_INDEX_ENTRIES = 2048
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32}$/

export interface StoredReport {
  /** 报告所在目录（绝对路径）。 */
  directory: string
  /** 报告文件名（纯文件名，不含目录）。 */
  fileName: string
}

interface ReportIndex {
  version: typeof INDEX_VERSION
  entries: Record<string, StoredReport>
}

/** 同一进程内多个插件实例共享索引缓存，避免各自持有过期映射。 */
const reportIndexes = new Map<string, ReportIndex>()

/** 索引文件位置：显式环境变量优先，否则落在服务用户 home。 */
export function resolveReportIndexFile(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[REPORT_INDEX_ENV]?.trim()
  if (configured && isAbsolute(configured)) return resolve(configured)
  return join(homedir(), DEFAULT_INDEX_FILE)
}

/**
 * 校验索引内容并丢弃无效项：非法 token、非绝对路径、含目录的文件名、
 * 以及对应文件已被删除的条目。无索引或损坏时返回空索引。
 */
export function normalizeReportIndex(
  input: unknown,
  fileExists: (path: string) => boolean = existsSync,
): ReportIndex {
  const empty: ReportIndex = { version: INDEX_VERSION, entries: {} }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return empty
  const raw = input as Record<string, unknown>
  if (raw.version !== INDEX_VERSION || !raw.entries || typeof raw.entries !== 'object' || Array.isArray(raw.entries)) {
    return empty
  }
  const entries: Record<string, StoredReport> = {}
  for (const [token, value] of Object.entries(raw.entries)) {
    if (!TOKEN_PATTERN.test(token) || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const candidate = value as Record<string, unknown>
    const { directory, fileName } = candidate
    if (typeof directory !== 'string' || !isAbsolute(directory)) continue
    if (typeof fileName !== 'string' || basename(fileName) !== fileName) continue
    if (!fileName.toLowerCase().endsWith('.html')) continue
    if (!fileExists(join(directory, fileName))) continue
    entries[token] = { directory, fileName }
  }
  return { version: INDEX_VERSION, entries }
}

/** 读取并归一化索引；读取失败按空索引处理，不阻断服务启动。 */
export function loadReportIndex(indexFile: string): ReportIndex {
  try {
    return normalizeReportIndex(JSON.parse(readFileSync(indexFile, 'utf8')) as unknown)
  } catch {
    return { version: INDEX_VERSION, entries: {} }
  }
}

/** 原子写入索引：先写临时文件再 rename，避免进程中断留下半截 JSON。 */
export function writeReportIndex(indexFile: string, index: ReportIndex): void {
  try {
    mkdirSync(dirname(indexFile), { recursive: true })
    const tempFile = `${indexFile}.${process.pid}.tmp`
    writeFileSync(tempFile, JSON.stringify(index), { encoding: 'utf8', mode: 0o600 })
    renameSync(tempFile, indexFile)
  } catch {
    // 索引写入失败不影响本次报告保存；仅在重启后该链接可能失效。
  }
}

function getReportIndex(indexFile: string): ReportIndex {
  let index = reportIndexes.get(indexFile)
  if (!index) {
    index = loadReportIndex(indexFile)
    reportIndexes.set(indexFile, index)
  }
  return index
}

const CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

export interface ReportToolOptions {
  directory?: string
  publicBaseUrl?: string
}

export function resolveReportDirectory(workspaceDirectory: string, configuredDirectory?: string): string {
  const configured = configuredDirectory?.trim()
  if (!configured) return resolve(workspaceDirectory, 'databuff-reports')
  return isAbsolute(configured)
    ? resolve(configured)
    : resolve(workspaceDirectory, configured)
}

export function normalizeReportPublicBaseUrl(input?: string): string {
  const value = input?.trim()
  if (!value) return ''

  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('reportPublicBaseUrl must be an absolute HTTP(S) URL')
  }
  if (!['http:', 'https:'].includes(url.protocol)
    || url.username
    || url.password
    || url.search
    || url.hash) {
    throw new Error('reportPublicBaseUrl must be an HTTP(S) base URL without credentials, query, or fragment')
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

export function buildReportUrl(publicBaseUrl: string, route: string): string {
  return publicBaseUrl ? `${publicBaseUrl}${route}` : route
}

export function reportContentDisposition(disposition: 'inline' | 'attachment', fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7E]|["\\]/g, '_')
  const encoded = encodeURIComponent(fileName)
    .replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z').replace('T', '-')
}

export function normalizeReportFileName(input?: string): string {
  const raw = input?.trim() || `databuff-report-${timestamp()}.html`
  if (basename(raw) !== raw || raw.includes('/') || raw.includes('\\')) {
    throw new Error('Report fileName must be a plain file name without directories')
  }
  const withExtension = raw.toLowerCase().endsWith('.html') ? raw : `${raw}.html`
  const stem = withExtension.slice(0, -5)
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  if (!stem) {
    throw new Error('Report fileName must contain a visible name before .html')
  }
  return `${stem.slice(0, 115)}.html`
}

export function sanitizeReportHtml(input: string): string {
  let html = input
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<(?:iframe|object|embed|applet|form)\b[^>]*>[\s\S]*?<\/(?:iframe|object|embed|applet|form)\s*>/gi, '')
    .replace(/<(?:iframe|object|embed|applet|form)\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s+(?:href|src|action|formaction)\s*=\s*(["'])\s*javascript:[\s\S]*?\1/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*(["'])?refresh\1?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')

  const csp = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`
  if (/<head\b[^>]*>/i.test(html)) {
    html = html.replace(/<head\b[^>]*>/i, match => `${match}\n${csp}`)
  } else if (/<html\b[^>]*>/i.test(html)) {
    html = html.replace(/<html\b[^>]*>/i, match => `${match}\n<head>${csp}</head>`)
  } else {
    html = `<!doctype html><html><head><meta charset="utf-8">${csp}</head><body>${html}</body></html>`
  }
  return html
}

interface SaveReportArgs {
  html: string
  fileName?: string
  reportTitle?: string
  overwrite?: boolean
}

function parseArgs(value: unknown): SaveReportArgs {
  if (!value || typeof value !== 'object') throw new Error('Report arguments must be an object')
  const args = value as Record<string, unknown>
  if (typeof args.html !== 'string' || !args.html.trim()) throw new Error('html is required')
  if (args.fileName !== undefined && typeof args.fileName !== 'string') throw new Error('fileName must be a string')
  if (args.reportTitle !== undefined && typeof args.reportTitle !== 'string') throw new Error('reportTitle must be a string')
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('overwrite must be a boolean')
  return { html: args.html, fileName: args.fileName, reportTitle: args.reportTitle, overwrite: args.overwrite }
}

function reportDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now)
}

function titleFromHtml(html: string): string | undefined {
  const raw = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]
    ?? html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i)?.[1]
  const value = raw?.replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ').trim()
  return value || undefined
}

export function buildReportSessionTitle(
  fileName: string,
  html: string,
  reportTitle?: string,
  now = new Date(),
): string {
  const fileStem = fileName.replace(/\.html$/i, '').replace(/[-_]+/g, ' ')
  const label = reportTitle?.trim() || titleFromHtml(html) || fileStem || 'DataBuff 分析报告'
  const withoutDate = label.replace(/^\d{4}-\d{2}-\d{2}\s*/, '').trim()
  return `${reportDate(now)} ${withoutDate}`.slice(0, 80)
}

export function registerReportTool(ctx: Context, options: ReportToolOptions = {}): void {
  const indexFile = resolveReportIndexFile()
  const index = getReportIndex(indexFile)
  const publicBaseUrl = normalizeReportPublicBaseUrl(options.publicBaseUrl)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: REPORT_ROUTE,
    handler(req, res) {
      if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' })
        res.end()
        return
      }
      const requestUrl = new URL(req.url ?? '/', 'http://localhost')
      const pathname = requestUrl.pathname
      const token = pathname.slice(`${REPORT_ROUTE}/`.length)
      const stored = TOKEN_PATTERN.test(token) ? index.entries[token] : undefined
      const reportPath = stored ? join(stored.directory, stored.fileName) : undefined
      if (!reportPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Report not found.')
        return
      }
      const disposition = requestUrl.searchParams.get('download') === '1' ? 'attachment' : 'inline'
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': reportContentDisposition(disposition, basename(reportPath)),
      })
      const stream = createReadStream(reportPath)
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(404)
        res.end()
      })
      stream.pipe(res)
    },
  }), 'databuff-chatbi.report-preview')

  ctx.tools.register(defineTool({
    name: REPORT_TOOL_NAME,
    description: 'Save a sanitized standalone DataBuff/APM HTML report under the configured report directory (default: current workspace/databuff-reports) for repeated viewing.',
    parameters: {
      html: { type: 'string', required: true, description: 'Complete standalone HTML report content.' },
      fileName: { type: 'string', description: 'Optional plain .html file name. Directories are not allowed.' },
      reportTitle: { type: 'string', description: 'Concise report name or content summary used to rename the current session after saving.' },
      overwrite: { type: 'boolean', description: 'Overwrite an existing report. Defaults to false.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fileName: { type: 'string', required: true },
          path: { type: 'string', required: true },
          previewUrl: { type: 'string', required: true },
          downloadUrl: { type: 'string', required: true },
          shareUrl: { type: 'string', required: true },
          sessionTitle: { type: 'string', required: true },
          sessionRenamed: { type: 'boolean', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: [
          `HTML report saved on the DSH server: ${value.path}`,
          `[直接打开报告](${value.previewUrl})`,
          `[下载 HTML 文件](${value.downloadUrl})`,
          `[分享报告](${value.shareUrl})（仅分享给有权访问当前 DSH/DataBuff 环境的用户）`,
          value.sessionRenamed ? `会话已重命名为：${value.sessionTitle}` : `建议会话名称：${value.sessionTitle}`,
        ].join('\n\n'),
      }],
    },
    async execute(rawArgs, exec) {
      const args = parseArgs(rawArgs)
      const cwd = exec.agent?.session.header.cwd
      if (!cwd) throw new Error('saveChatbiHtmlReport requires a session workspace')
      if (Buffer.byteLength(args.html, 'utf8') > MAX_REPORT_BYTES) {
        throw new Error(`HTML report exceeds the ${MAX_REPORT_BYTES} byte limit`)
      }
      if (exec.signal.aborted) throw exec.signal.reason

      const fileName = normalizeReportFileName(args.fileName)
      const reportDir = resolveReportDirectory(cwd, options.directory)
      const reportPath = join(reportDir, fileName)
      const html = sanitizeReportHtml(args.html)
      const bytes = Buffer.byteLength(html, 'utf8')
      if (bytes > MAX_REPORT_BYTES) throw new Error(`Sanitized HTML report exceeds the ${MAX_REPORT_BYTES} byte limit`)

      await mkdir(reportDir, { recursive: true })
      await writeFile(reportPath, html, {
        encoding: 'utf8',
        flag: args.overwrite === true ? 'w' : 'wx',
        signal: exec.signal,
      })
      const token = randomBytes(24).toString('base64url')
      index.entries[token] = { directory: reportDir, fileName }
      // 索引只保留最近条目，避免长期运行后无限增长。
      const tokens = Object.keys(index.entries)
      for (let i = 0; i < tokens.length - MAX_INDEX_ENTRIES; i += 1) {
        delete index.entries[tokens[i]]
      }
      writeReportIndex(indexFile, index)
      const previewUrl = buildReportUrl(publicBaseUrl, `${REPORT_ROUTE}/${token}`)
      const downloadUrl = `${previewUrl}?download=1`
      const shareUrl = previewUrl
      const sessionTitle = buildReportSessionTitle(fileName, html, args.reportTitle)
      let sessionRenamed = false
      try {
        const titleService = ctx.get?.('sessionTitle') as {
          rename?: (session: unknown, title: string) => unknown
        } | undefined
        if (titleService?.rename && exec.agent?.session) {
          titleService.rename(exec.agent.session, sessionTitle)
          sessionRenamed = true
        }
      } catch {
        // Report creation must remain successful if a title projection is
        // temporarily unavailable; the suggested title is still returned.
      }
      return {
        fileName, path: reportPath, previewUrl, downloadUrl, shareUrl,
        sessionTitle, sessionRenamed, bytes,
      }
    },
  }))
}
