---
name: databuff-inspection-rules
description: DataBuff 服务健康巡检、异常发现与诊断流程；巡检和故障排查时加载。
---

# 服务巡检流程

## 工作流程

1. 用户要求巡检某服务时，优先调用 `inspectService(serviceName)` 做异常检测与深挖；只需服务名称，不要求用户提供时间范围。
2. `inspectService` 默认近 1 小时，覆盖：入口请求量/错误率/平均响应时间；ERROR/WARN 日志量趋势与 ERROR 抽样；日志关键词（OOM / timeout / Connection refused / Deadlock 等）；服务告警（未恢复 + 近 1 小时触发）；上下游依赖错误放大；失败 Trace 样本；实例数变化与消失实例；Web/service 类型补充服务异常分布、JVM/GC、CPU/内存使用率。
3. 发现可疑问题后不要直接定论根因，按异常方向补证据：指标用 `queryMetricData`，依赖用 `queryServiceTopology`，链路用 `queryTraceListByCondition` / `queryTraceDetail`，告警用 `queryServiceAlarms`，日志用 `queryLogTrend` / `queryLogDetail` / `queryLogsByTraceId`。按 `databuff-metrics-rules` 的「先摘要、再下钻」规则，仅对异常补查详情。
4. 需要展开原因时按入口指标、错误 Trace、异常日志、告警、实例/JVM、依赖拓扑、下游延迟的顺序补充查询。
5. 涉及服务器、容器或硬件资源时必须补充 Prometheus Tool，与 APM 数据使用同一时间范围。
6. 未发现明显异常时也要说明这是工具检测结果，而不是「系统绝对正常」；结合用户问题决定是否继续查明细。

## 范围与时间口径

- 服务指标分析（流量、延迟、错误率、排行、健康分布）默认排除 WebSocket 服务，口径见 `databuff-metrics-rules`；异常与告警清单保留全量服务，并在结论与报告中注明排除数量与名单。
- 需要时间的查询工具必须先确定 `fromTime`/`toTime`，格式 `yyyy-MM-dd HH:mm:ss`：用户给出完整范围直接用；只给 `HH:mm` 调 `getTimeRangeAroundTime`；未明确时间调 `getCurrentTimeRange`。

## 结论与报告

- 结果分为正常、关注、异常、无数据四类，逐项给出证据和影响范围。
- 明确区分「工具检测结果」与「基于证据的分析判断」；不把时间相关性描述成确定因果，证据不足时给出候选根因与待验证项。
- 巡检结论较完整时，按 `databuff-report-html` 生成并保存 HTML 巡检报告，不需要先征求用户同意；保存后在回复中给出链接。
- 需要展示趋势时先在对话区调用 `drawTrendCharts` 传入所有图表数据，再输出文字结论；写入 HTML 报告时按 `databuff-report-html` 的规则内嵌自包含图表，不能留空容器或依赖对话区工具返回值。
- 使用中文回答，先给巡检结论，再列关键证据与后续建议。
- 输出依赖拓扑、调用关系、诊断流程时使用 Markdown 的 `mermaid` 代码块；节点 label 含特殊字符时用双引号包裹，如 `id["a/b:c"]`、`id[("db")]`，圆柱体 `)]` 必须紧贴。
- 不编造未查询到的数据。
