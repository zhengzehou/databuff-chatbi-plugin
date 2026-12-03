---
name: databuff-inspection
description: 执行 DataBuff 服务健康巡检、异常发现和巡检报告。用户选择“智能巡检”，或要求检查健康状态、异常服务、风险项和生成巡检报告时使用。
---

# DataBuff 智能巡检

1. 确认巡检范围和时间窗口，先发现服务与实例清单。
2. 服务指标分析部分（流量、延迟、错误率、排行、健康分布）默认排除 WebSocket 服务，先取服务类型再剔除长连接服务，口径见 `databuff-metrics-rules`；巡检的异常与告警清单仍保留全量服务，并在报告中注明被排除的 WebSocket 服务数量与名单。
3. 优先调用 `inspectService`；再按流量、延迟、错误、Trace、日志、告警、实例、JVM和依赖拓扑补充证据。按 `databuff-metrics-rules` 的“先摘要、再下钻”规则，仅对异常补查详情；完整巡检流程见 `databuff-inspection-rules`。
4. 涉及服务器资源时同时调用 Prometheus Tool，覆盖 CPU、内存、磁盘、网络和存活状态。
5. 将结果分为正常、关注、异常、无数据四类，给出证据和影响范围。
6. 不把相关性写成确定因果；巡检统计完成后按 `databuff-report-html` 生成并保存 HTML 图表报告，返回直接打开报告和下载 HTML 文件的链接。
