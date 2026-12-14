export const DATABUFF_MCP_PREFIX = 'mcp__chatbi-databuff__'

/** DSH-native tools that are safe and necessary in the ChatBI preset. */
export const CHATBI_LOCAL_TOOLS = new Set(['skill', 'saveChatbiHtmlReport'])

export const DEFAULT_ALLOWED_TOOLS = [
  'getCurrentTimeRange',
  'getTimeRangeAroundTime',
  'drawTrendCharts',
  'queryServicesAll',
  'queryServicesByServiceType',
  'queryServiceTopology',
  'queryTraceListByCondition',
  'queryTraceDetail',
  'queryServiceAlarms',
  'queryMetricData',
  'queryLogTrend',
  'queryLogDetail',
  'queryLogsByTraceId',
  'queryLogsBySpanId',
  'inspectService',
  'listDataTables',
  'getTableSchema',
  'searchDataFields',
  'getMetricCatalog',
  'queryDorisBusinessData',
  'querySelfMonitorMetrics',
  'prometheus_query',
  'prometheus_query_range',
  'prometheus_series',
  'prometheus_metadata',
] as const

export function publicToolName(rawName: string, serverName = 'chatbi-databuff'): string {
  return `mcp__${serverName}__${rawName}`
}

export function createAllowedToolSet(
  rawNames: readonly string[] = DEFAULT_ALLOWED_TOOLS,
  serverName = 'chatbi-databuff',
): ReadonlySet<string> {
  return new Set(rawNames.map(name => publicToolName(name, serverName)))
}

export function isAllowedTool(
  name: string,
  allowed: ReadonlySet<string>,
): boolean {
  return allowed.has(name) || CHATBI_LOCAL_TOOLS.has(name)
}

export function safeLoginUrl(loginUrl: string, redirectUrl: string): string {
  const separator = loginUrl.includes('?') ? '&' : '?'
  return `${loginUrl}${separator}redirect=${encodeURIComponent(redirectUrl)}`
}

/**
 * 本地开发时鉴权状态接口统一使用的域名。
 *
 * 浏览器以 127.0.0.1 / localhost 打开 DSH 时，页面同源下并没有 DataBuff
 * 后端，`/webapi/api/v1/dsh/auth/status` 会落到 DSH 自己的路由上而拿不到
 * 登录态和默认角色；本地联调时把这个接口指到前端开发服务即可。
 */
export const LOCAL_AUTH_STATUS_ORIGIN = 'http://localhost:5173'

/** 命中后才会改写鉴权状态接口域名的页面主机名。 */
const LOCAL_DEV_HOSTNAMES = new Set(['127.0.0.1', 'localhost'])

/**
 * 按当前页面主机名决定鉴权状态接口的实际请求地址。
 *
 * 页面是 127.0.0.1 或 localhost 时，域名换成 `http://localhost:5173`，
 * 路径、查询串、哈希原样保留（配置里写绝对地址时同样只换域名）；其他主机
 * 一律返回配置值，线上部署行为不变。
 */
export function resolveAuthStatusUrl(
  authStatusUrl: string,
  hostname: string,
  baseOrigin = 'http://localhost',
): string {
  if (!LOCAL_DEV_HOSTNAMES.has(hostname.trim().toLowerCase())) return authStatusUrl
  try {
    const url = new URL(authStatusUrl, baseOrigin)
    return new URL(`${url.pathname}${url.search}${url.hash}`, LOCAL_AUTH_STATUS_ORIGIN).href
  } catch {
    // 配置值无法解析时保持原样，交给 fetch 自己报错。
    return authStatusUrl
  }
}

/**
 * 鉴权状态接口的候选地址，按优先级排列。
 *
 * 同源地址永远排在第一位：反向代理把 `/webapi/*` 转给 DataBuff 后端时，
 * 这就是线上真实可用的地址。本地开发（127.0.0.1 / localhost）再把开发服务
 * 上的同一路径作为兜底，避免把“页面由 DSH 同源提供”误判成“同源一定没有
 * DataBuff 后端”而丢掉线上分支。
 */
export function resolveAuthStatusUrlCandidates(
  authStatusUrl: string,
  hostname: string,
  baseOrigin = 'http://localhost',
): string[] {
  const candidates: string[] = []
  const push = (value: string): void => {
    if (value && !candidates.includes(value)) candidates.push(value)
  }
  push(authStatusUrl)
  push(resolveAuthStatusUrl(authStatusUrl, hostname, baseOrigin))
  return candidates
}
