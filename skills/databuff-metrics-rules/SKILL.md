---
name: databuff-metrics-rules
description: DataBuff APM 指标、Trace、日志、告警与 Prometheus 查询口径；问数、巡检、诊断的共享规则。
---

# DataBuff APM 查询规则

本 Skill 是问数、巡检、运维的共享口径。工具调用前先确定时间与对象，调用后如实说明范围。

## 总则

1. 查询动态数据前必须先确定时间范围；结果中必须注明实际使用的 `fromTime`/`toTime`。
2. 服务名称不确定时先调用服务发现工具，不猜测 serviceId、实例、标签或指标名。
3. 指标查询优先使用 `queryMetricData`，Trace 用 Trace 工具，日志用日志工具；只有结构化工具无法满足时才读取表结构并调用受控只读 SQL。
4. 无数据不等于系统正常，如实说明「未查到数据」及可能的口径原因。
5. 对比趋势时保持过滤条件、聚合维度和时间粒度一致。
6. 涉及服务器、主机、节点、容器、虚拟机、操作系统或硬件资源时，必须使用 DataBuff Prometheus Tool：CPU、Load、内存、Swap、磁盘、文件系统、磁盘 IO、网络、GPU、温度、功耗和主机存活状态均在此列。
7. 当前值用 `prometheus_query`，区间趋势用 `prometheus_query_range`；指标名、标签、实例或节点不明确时先用 `prometheus_metadata` 或 `prometheus_series` 发现真实值。
8. 同一问题同时涉及应用与系统指标时，分别查询结构化 APM Tool 与 Prometheus Tool，用相同时间范围关联分析，并在答案中标明各项数据来源。
9. 完成统计、趋势、排行、对比或异常汇总后，按 `databuff-report-html` 生成并保存 HTML 报告。

## 时间范围与服务发现

- 查询类工具时间格式为 `yyyy-MM-dd HH:mm:ss`。
- 用户给出完整时间范围：直接使用；只给 `HH:mm`：调用 `getTimeRangeAroundTime`；未明确时间：调用 `getCurrentTimeRange`。
- 用户问服务列表/全部服务时用 `queryServicesAll` 或 `queryServicesByServiceType`，**禁止**用 `queryMetricData` 查服务列表。
- 带时间窗口的服务列表先确定 `fromTime`/`toTime` 再传参；不带时间限制的全量目录不传时间。
- 代码里的方法名、类名（如 `findListingDetailDtoByIds`）既不是服务名，也不是 Trace 的 `resource`/`url` 值；先用 `queryServicesAll` 找到真实服务名，再用该服务名查 Trace，不要拿方法名直接当过滤条件。

## 工具选择

| 场景 | 工具 |
|------|------|
| 全部服务 / 按类型查服务 | `queryServicesAll` / `queryServicesByServiceType` |
| 服务上下游拓扑 | `queryServiceTopology(serviceName, serviceInstance, fromTime, toTime, direction, size)`，参数是服务名；`direction` 取 `in`/`out`/`both`（默认），`size` 默认 50 |
| 条件查 Trace / Trace 详情 | `queryTraceListByCondition` / `queryTraceDetail(traceId)` |
| 服务告警 | `queryServiceAlarms(serviceId, status, fromTime, toTime)` |
| 指标明细 / 聚合 / 趋势 | `queryMetricData(queryRequests, size)` |
| 日志量趋势 | `queryLogTrend(fromTime, toTime, services, serviceIds, serviceInstances, severities, query, interval, maxBuckets)`；桶数超 `maxBuckets`（默认 2000）时自动放大 `interval` 并回传实际值 |
| 日志明细检索 | `queryLogDetail(...)`，**禁止**传 traceId/spanId |
| 某 trace / span 的日志 | `queryLogsByTraceId` / `queryLogsBySpanId`（后者尽量同时传 traceId） |
| 查看 measurement 目录（tags/fields/表名映射） | `getMetricCatalog(measurement)`，`measurement` 传**逻辑名**如 `service.http`；不传参数列出全部 |
| 查字段/标签属于哪个 measurement | `searchDataFields(keyword)` |
| 查某张表的 Doris 列 | `getTableSchema(table)`，`table` 传**表名**如 `metric_service_http` |
| 趋势展示 | 对话区用 `drawTrendCharts`；写入 HTML 报告时按 `databuff-report-html` 内嵌自包含图表 |

## measurement 命名口径：两个工具不通用

DataBuff 有两类名字，**不能混用**：

| 名字类型 | 示例 | 用在哪 |
|---|---|---|
| 逻辑 measurement | `service`、`service.http`、`service.db`、`service.rpc`、`jvm` | `getMetricCatalog(measurement)`；`searchDataFields` 的返回结果 |
| Doris 表名 | `metric_service`、`metric_service_http`、`metric_service_db`、`metric_jvm` | `queryMetricData` 的 `queryRequests[].measurement`；`getTableSchema(table)` |

- 转换规则：逻辑名加前缀 `metric_`、点号换下划线，如 `service.http` → `metric_service_http`；`jvm`、`jvm.gc` 等都归到 `metric_jvm`。
- **典型错误**：给 `getMetricCatalog` 传 `metric_service_http` 会报 `unknown measurement: metric_service_http`，正确写法是 `service.http`。这个报错表示参数口径错了，不是表不存在。
- 不确定时先调 `getMetricCatalog()`（空参数，列出全部逻辑 measurement），或 `searchDataFields(keyword)` 反查 measurement / table / tag / field 映射。

## queryMetricData 参数红线

- `queryRequests` 是 QueryRequest 对象列表，不是 JSON 字符串。
- Doris 库名由服务端配置固定，不要传 `databaseName` / `database`；`config_metric_core.app`（如 `apm`）不是库名。
- `measurement` 是 Doris 表名，如 `metric_service`、`metric_service_http`，不要用抽象名。
- `aggregations` 只允许 `SUM|AVG|MAX|MIN|COUNT`，格式 `{ "function": "SUM", "field": "<字段>", "alias": "<别名>" }`。
- **禁止** `QUANTILE`、`PERCENTILE`、`P99`、`TP99` 等分位数函数：Doris 不支持，会直接报错。
- `wheres` 的 field 和 `groupBy` 字段必须来自该表 tags 列表；不要编造 tag 或 field。
- `INLIST` / `IN` 的 `value` 必须是 JSON 数组 `["id1","id2"]`，禁止写成字符串，否则会被当成一个整体匹配。
- `interval` 为 0 或不传表示单次聚合，正数表示时序；`intervalUnit` 支持 `s`、`m`、`h`、`ms`，默认秒。
- 完整 tags/fields 以运行时 `config_metric_core` 或 Doris 元数据为准。

## 批量查询与维度

- 对比多个实体时用 `groupBy` 一次查完，不要逐个循环调用；已知多个服务时用 `INLIST` 过滤 + `groupBy`。
- 同一 measurement、时间、过滤条件下，多个指标合并到一个 QueryRequest 的多个 `aggregations`；只有 measurement、时间、interval 或过滤逻辑不同时才拆成多个 queryRequests。
- 只有 `serviceId`→`service_id`、`serviceInstance`→`service_instance` 两种列名映射，其余 tag 用目录原名（camelCase）。
- 调用链表（http/rpc/db/redis/mq）支持 `isIn`、`isOut`、`srcService*`；自身/JVM/系统表没有这些字段。

## 日志查询

- 服务实例参数是 `serviceInstances`（对应 Doris `service_instance`、OTel `service.instance.id`），**禁止**用 `hostname` 代替服务实例——hostname 是主机节点，不是 Pod/进程实例。
- 问 trace/调用链日志用 `queryLogsByTraceId`；问 span 日志用 `queryLogsBySpanId`；按服务/实例/级别搜日志用 `queryLogDetail`；看日志量趋势用 `queryLogTrend`。
- `queryLogDetail` 默认 `size=50`，上限以工具 schema 为准（通常 200）；需要翻页时增大 `offset`。
- `queryLogTrend` / `queryLogDetail` 需先确定 `fromTime`/`toTime`；trace/span 专用工具默认最近 24 小时。

## 关键指标默认口径

用户问「请求量、错误数、错误率、耗时」时，只查下面 3 个聚合，不要查 TP99/P99/分位数，也不要对 `sumDuration` 用 `AVG`/`MAX` 冒充平均或最大耗时：

| 别名 | function | field | 含义 |
|------|----------|-------|------|
| `total_cnt` | SUM | cnt | 请求量 |
| `error_cnt` | SUM | error | 错误数 |
| `sum_duration` | SUM | sumDuration | 总耗时（毫秒） |

查询后计算：平均耗时 = `sum_duration / total_cnt`（`total_cnt` 为 0 时写「无请求」）；错误率 = `error_cnt / total_cnt`（百分比，保留 2 位小数）。同一条件下把 3 个 aggregation 合并进**一个** QueryRequest。

## 常用 measurement 与视角

- 自身：`metric_service`（tags: service、service_id、service_instance；fields: cnt、error、sumDuration）、`metric_service_exception`、`metric_jvm*`、`metric_service_cpu/mem/io/net`。
- 调用链：`metric_service_http`、`metric_service_rpc`、`metric_service_db`、`metric_service_redis`、`metric_service_mq`（Elasticsearch 归入 `metric_service_db`）。
- 按服务类型选表：`service`/`web`→`metric_service`，`db`→`metric_service_db`，`cache`→`metric_service_redis`，`mq`→`metric_service_mq`，`remote`→`metric_service_http` 或 `metric_service_remote`。不要把不同类型服务的 id 全塞进 `metric_service`。
- 视角：入口=被调服务 + `isIn=1`；自身=请求量/耗时/错误率/JVM/系统；出口=主调服务 + `isOut=1`。

## 查询编排与结果规模控制

1. 按子问题拆分查询，但只调用能够提供必要证据的工具，不要机械地全量查询。
2. 「先摘要、再下钻」：先查聚合指标或概览，发现异常后再查相关 Trace、日志或详情；证据充分即停止。
3. 每次查询限定服务、时间、指标和维度，只使用工具 schema 明确提供的参数，不臆造参数。
4. 查询列表时如工具支持限制条数，首次最多取 20 条；需要明细时优先针对最多 5 个代表性异常下钻。用户要求全量或样本不足时，用工具支持的聚合或分页并说明覆盖范围。
5. 仅在目标字段不明确或查询受阻时搜索字段/schema，避免无必要地获取整份资源。
6. 后续查询和报告只引用前序结果中的汇总值、关键异常 ID 和必要证据。模型事后总结不会释放已进入上下文的原始工具结果，应从查询条件与工具返回端控制规模。
7. 分页未完成或结果被截断时明确标注实际覆盖范围，不得将部分结果表述为全量结果。

## 失败重试上限

1. 同一查询因参数缺失或参数错误失败时，先按报错补齐参数再重试，最多重试 1 次；不要原样重复提交。
2. 后端资源类失败（Doris 内存不足、超时、BE 低水位等）最多尝试 1 次降级查询（缩小时间范围、减少字段或改用聚合），仍失败即停止，如实说明阻塞点，不要连续多次试探。
3. 同一子问题连续 2 次失败后不得继续重试；把失败事实、实际覆盖范围和受影响指标写入结论或报告，换用其它可用证据或直接结束。
4. 重试过程不要逐条输出给用户；最终回答只保留结论、关键证据和失败说明。
5. 失败结果不丢事实、不留大 payload；压缩成结构化摘要进上下文，成功结果也限规模，证据充分即停止。

## 服务指标分析的默认排除口径：WebSocket 服务

“服务指标分析”指服务维度的指标统计、趋势、排行、对比、健康分布和容量水位分析，默认排除 WebSocket 服务，避免长连接常驻连接数、心跳流量拉偏均值、峰值和排行。

1. 排除发生在“选取分析对象”阶段：先取服务清单与类型，剔除 WebSocket 服务，再用剩余 serviceId 查指标、Trace、日志和告警；不要先查全量指标再按名字删结果。
2. 若 `queryServicesByServiceType` 支持按类型筛选，优先只取非长连接类型。
3. 判定优先级：服务类型/技术栈为 `WEBSOCKET`/`WS`/`WSS`；其次名称命中 `websocket`、`ws-`、`wss-`、`socket.io`、`sockjs`、`stomp`。仅凭名称判定时必须注明“按服务名判定”。
4. 同一份分析的所有指标、Trace、日志和告警必须基于同一个剔除后的服务集合。
5. 查询条件中写明排除结果，例如“服务范围：共 32 个，已排除 WebSocket 服务 3 个（a-ws、b-socket、c-wss）”；无可排除项时写“未发现 WebSocket 服务”。
6. 用户明确要求分析 WebSocket 服务，或问题本身指向某个 WebSocket 服务时不排除，并说明本次为全量口径。
7. 被排除服务若有严重告警或错误突增，用一句话提示“另有 N 个 WebSocket 服务存在告警，未纳入本次指标分析”。

## 回答要求

- 基于工具结果回答，不估算、不编造；说明实际时间范围与数据来源。缺少服务名时先查服务列表再回答。
- 使用中文回答，先给结论再列证据。
- 输出拓扑、调用关系、流程图时使用 Markdown 的 `mermaid` 代码块，前端会渲染为图。节点 label 含特殊字符时用双引号包裹，如 `id["a/b:c"]`、`id[("db")]`；圆柱体 `)]` 必须紧贴。
- 不要在 Markdown 中插入 `![...](chart)` 图片代替图表。
