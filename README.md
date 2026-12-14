# DataBuff ChatBI plugin for DSH

面向 DeepSeek Harness 的 DataBuff/APM 专用 Agent 插件。最低要求 DSH `0.3.0-0`
（含后续预发布与稳定版），不支持 `0.3.0-0` 之前的版本。

项目构建依赖固定在 `0.3.0-rc.1`（cordis `4.2.0`）。必须保留 native tool root
（`tool-registry-native`）；若 profile 启用了 PTC tool root（`run_code`），
本插件会明确报错，因为 PTC 入口不是 MCP 工具，也无法传给 `tools.restrict()`。

登录校验已停用：登录墙与会话校验由 `dsh-login` 插件统一负责，本插件不再请求
`authStatusUrl`（默认 `/webapi/api/v1/dsh/auth/status`），也不再跳转 DataBuff 登录页
或显示测试模式横幅。原逻辑保留在 `src/client/index.ts` 中（`apply()` 里两段已注释），
需要恢复时取消注释即可。

它提供以下边界：

- 使用完整 persona，将 Agent 限定为 DataBuff 和 APM 问题；
- Uses the chatbi-databuff MCP server registered by DSH;
- 隐藏所有继承的 DSH 全局工具，并通过最终 guard 只允许明确配置的 DataBuff MCP Tool；
- ~~设置 `DATABUFF_AUTH_REQUIRED=true` 后，浏览器定期验证 DataBuff 登录，未登录或登录失效时跳转登录页~~（已停用，由 dsh-login 负责）；
- ~~登录校验关闭时进入测试模式并显示警告横幅~~（随登录校验一并停用）；
- 附带问数、巡检 Skill 文档和 DataBuff 专用 preset。

## 安全边界

插件不会连接 Doris 或 Prometheus。表结构、只读业务查询、DataBuff 系统 Tool 和
Prometheus API 都应由 DataBuff 后端包装成 MCP Tool。数据库及 Prometheus 凭据只保存在
DataBuff 服务。

Prompt 不是安全边界。实际约束由 preset 中未装载通用工具、`tools.restrict({ allow: [] })`
以及精确 MCP Tool allow-list 三层共同完成。

## 依赖的 DataBuff 后端能力

当前 DataBuff `/webapi/mcp` 已实现基础 APM Tool，并已加入下列标准 MCP 能力：

- `listDataTables`
- `getTableSchema`
- `searchDataFields`
- `getMetricCatalog`
- `queryDorisBusinessData`
- `querySelfMonitorMetrics`
- `prometheus_query`
- `prometheus_query_range`
- `prometheus_series`
- `prometheus_metadata`

`tools/list` 当前返回 25 个 Tool。未由 MCP 服务发布的 Tool 不会出现在 DSH 中。

DataBuff 同时提供：

```http
GET /webapi/api/v1/dsh/auth/status
```

- 登录有效：返回任意 `2xx`；
- 未登录或过期：返回 `401`；
- 建议支持浏览器 Cookie；跨域部署需允许 credentials 和精确 Origin；
- `/webapi/mcp` 在生产环境必须校验短期用户 Token 或受限服务 Token。

## 本地安装

前提：本机已有 `E:/workspace/vscode/dsh/deepseek-harness`，Node.js 满足 DSH 要求。

```powershell
cd E:\workspace\vscode\dsh\databuff-chatbi-plugin
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
```

把插件加入 DSH Web profile：

```powershell
cd E:\workspace\vscode\dsh\deepseek-harness
pnpm dsh plugin --profile web add "E:/workspace/vscode/dsh/databuff-chatbi-plugin"
```

测试模式启动：

```powershell
$env:DATABUFF_AUTH_REQUIRED='false'
pnpm dsh web --patch E:/workspace/vscode/dsh/databuff-chatbi-plugin/cordis.patch.yml
```

## DSH MCP configuration

The plugin consumes the MCP server already registered by DSH. Configure one
streamable-http server with the exact name chatbi-databuff and endpoint
https://opt.uletm.com/webapi/mcp. Keep any Authorization header in the DSH
MCP entry. The plugin does not register a URL or token.
## 锁定模式与运维入口

插件默认以锁定模式运行：新会话固定使用 `databuff-chatbi`，服务端也不注册其他
agent preset。**设置入口与插件管理（市场）入口默认可见**，便于运维在本机检查
和调整 profile。该开关同时作用于 DSH 加载器条目和浏览器端的入口守卫，两者不会
各自为政。

默认 agent preset 由插件按启动事实推导，而不是写死：读取 profile 补丁层
（`<profile>/cordis.patch.yml`，插件开关把 `disabled: true` 写在这里）与 bundle
栈，插件启用时用 `databuff-chatbi`，插件被关闭时回落到 DSH 自带的 `standard`。
这样即使有人在插件市场或设置页把本插件关掉，新建会话也不会因为默认 preset 指向
一个已不存在的 preset 而报 `agent-preset/not-found`。

需要隐藏设置与插件入口时，在启动 DSH 的服务端环境中设置：

```powershell
$env:DATABUFF_DSH_UI_LOCKED = 'true'
```

然后重启 DSH。删除该环境变量并再次重启，即恢复可见：

```powershell
Remove-Item Env:DATABUFF_DSH_UI_LOCKED
```

Agent preset 切换（`ui-agent-preset`）仍属于锁定契约，只能用管理面开关临时解锁：

```powershell
$env:DATABUFF_DSH_ADMIN_MODE = 'true'
```

维护完成后删除该环境变量并再次重启，即恢复锁定：

```powershell
Remove-Item Env:DATABUFF_DSH_ADMIN_MODE
```

`DATABUFF_DSH_ADMIN_MODE` 是整个 DSH 实例的服务端开关，会解锁相应的宿主管理操作，
并让浏览器管理控件对所有用户可见。浏览器也可通过
`localStorage.setItem('dsh_admin', 'zmzAdmin')` 单独显示受控的右侧栏、底部面板、
全局面板导航、侧栏底部操作区和账号菜单；
任意一种条件成立即可显示这些控件。该值只控制前端显隐，用户可自行修改，不能作为身份
认证或服务端授权。工作区选择、Agent preset 等宿主策略仍由上述环境变量控制。

## 工作区与会话策略

插件**不再创建或固定工作区**：会话由 DSH 自己决定其工作区（沿用当前工作区或最近
工作区），插件不会覆盖客户端提交的 `cwd` / `workspaceId` / `reuseWorkspaceBlank`，
因此不会与 DSH 已有的会话产生 `session/conflict`。插件在宿主 API 层只固定
`agentPreset` 为 `databuff-chatbi`：

```powershell
$env:DATABUFF_DSH_WORKSPACE_LOCKED = 'true'
```

上面的“锁定”只影响浏览器外观：隐藏“添加/选择工作区”入口、侧边栏默认折叠，
让界面固定在 DSH 当前工作区，不涉及服务端目录绑定。需要明确隐藏入口时设置：

```powershell
$env:DATABUFF_DSH_HIDE_ADD_WORKSPACE = 'true'
```

该变量优先级高于 `DATABUFF_DSH_ADMIN_MODE`。设为 `false` 可重新显示工作区选择入口；
未设置时沿用 `DATABUFF_DSH_WORKSPACE_LOCKED` 与 `DATABUFF_DSH_ADMIN_MODE` 的既有行为。
修改变量后必须重启 DSH。`DATABUFF_DSH_WORKSPACE_ROOT` 已不再生效，无需设置。

## 报告保存与浏览器下载

当前会话生成并保存的文件是经过清理的独立 HTML 报告。默认保存到当前会话工作区的
`databuff-reports` 子目录；可在 DSH 服务进程环境中设置：

```powershell
$env:DATABUFF_DSH_REPORT_DIR = 'D:\databuff\reports'
$env:DATABUFF_DSH_REPORT_PUBLIC_BASE_URL = 'https://opt.beta.uletm.com/dsh'
```

`DATABUFF_DSH_REPORT_DIR` 支持绝对目录；相对目录以当前会话工作区为基准。DSH 服务用户
必须有该目录的写入权限。报告工具会在会话回复中返回“直接打开”和“下载 HTML 文件”链接；
下载请求返回附件响应，并支持中文文件名。

报告链接的 token→文件映射会持久化到索引目录。未配置共享工作区时，默认位于 DSH 服务用户
home 目录下的 `.databuff-chatbi/report-index.json.entries`；如果 dsh-storage-db 配置了
`sharedWorkspaceRoot`，则自动放在 `<sharedWorkspaceRoot>/.databuff-chatbi/report-index.json.entries`。
每个 token 独立存储，并且每次预览/下载请求都会重新读取映射，避免多节点使用过期进程缓存。
如需指定位置，可设置绝对路径：

```powershell
$env:DATABUFF_DSH_REPORT_INDEX_FILE = 'D:\databuff\report-index.json'
```

设置该环境变量时，各节点必须指向同一共享路径；它会覆盖数据库插件的自动共享路径。
集群中的每个节点都必须挂载同一工作区/报表目录，并使用相同绝对挂载路径及 dsh-storage-db
配置。若 `DATABUFF_DSH_REPORT_DIR` 设置为绝对路径，该目录也必须是共享目录；默认情况下，
报告保存在会话工作区的 `databuff-reports` 子目录。索引最多保留 2048 个链接。
**升级前生成的报告没有写入索引，重启后其链接无法恢复**，需要重新生成报告获得新链接。
索引只保存在服务端，不对外暴露。

通过反向代理访问 DSH 时，必须将 `/databuff-chatbi/reports/` 转发到 DSH Web 服务并保留
查询参数，且转发目标可以是集群中的任一节点；若公开地址包含路径前缀，代理需在转发时去掉此前缀。`DATABUFF_DSH_REPORT_PUBLIC_BASE_URL`
默认为 `https://opt.beta.uletm.com/dsh`，是浏览器可访问的 DSH 公共基址。部署地址不同则覆盖此值。

配置环境变量后重启 DSH。插件不会开放任意文件系统写入；此功能只保存并下载插件生成的 HTML 报告。

生产模式示例：

```powershell
$env:DATABUFF_AUTH_REQUIRED='true'
$env:DATABUFF_AUTH_STATUS_URL='/webapi/api/v1/dsh/auth/status'
$env:DATABUFF_LOGIN_URL='/databuff/login'
$env:DATABUFF_DSH_REDIRECT_URL='/ai/'
pnpm dsh web --patch E:/workspace/vscode/dsh/databuff-chatbi-plugin/cordis.patch.yml
```

MCP authorization remains a DSH process-level setting; configure it in the DSH MCP server entry rather than in this plugin.
## 角色指令与上下文注入

新会话页面的角色条（智能问数 / 智能巡检 / 产品答疑 / 运维专家）决定本轮要
加载的 Skill。

### 四个角色的功能与区别

四个角色不是独立 Agent，而是同一套 persona 底座加一份角色专属 Skill 的组合。
它们共享完整 persona（能力与数据规则）以及三个共享 Skill：
`databuff-metrics-rules`（查询口径）、`databuff-inspection-rules`（巡检流程）、
`databuff-report-html`（报告产出），并受同一套 MCP Tool 白名单约束。角色只改变
入口方式、查询侧重和产出形态，能力本身可以串联。

| 角色 | 核心功能 | 入口方式 | 独有侧重 | 典型场景 |
| --- | --- | --- | --- | --- |
| 智能问数 `databuff-query`（默认） | 自然语言转查询：统计、趋势、排行、明细、对比 | 先定时间范围、目标服务和维度，服务不确定时先发现真实服务 | 覆盖面最广；服务指标分析默认排除 WebSocket；先摘要再下钻 | 日常取数、自助分析、运营报表 |
| 智能巡检 `databuff-inspection` | 健康巡检、异常发现、巡检报告 | `inspectService(serviceName)` 一键检测，默认近 1 小时，只需服务名 | 结论分正常/关注/异常/无数据；可疑问题先补证不直接定论；异常清单保留全量服务 | 上线后体检、日常健康大盘、定时巡检 |
| 产品答疑 `databuff-product-support` | 产品功能、配置、接入、权限、自监控问题 | 先识别版本、部署方式和功能页面；纯概念问题不强制查数 | 用 `queryDorisBusinessData` 查配置落库、`querySelfMonitorMetrics` 查平台自监控；开源版不支持 OneAgent，引导 OTLP 4317/4318 | 功能怎么用、配置没生效、平台自身故障 |
| 运维专家 `databuff-operations` | 故障定位、根因分析、容量研判、优化建议 | 先建立事件时间线（故障时间、影响对象、现象、基线） | 应用侧与主机侧强制关联 Prometheus，同一时间窗对齐；区分事实/相关性/假设/待验证；给出止损到长期治理 | 线上故障、性能瓶颈、容量规划、根因复盘 |

关键区别点：

1. 驱动力不同：问数由问题驱动，巡检由服务驱动，答疑由知识驱动，运维由事件驱动。
2. 查询对象不同：问数、巡检、运维查业务可观测数据；只有产品答疑查平台自身（配置表与 `metric_platform` 自监控）。
3. 报告产出不同：产品答疑通常不出 HTML 报告，其余三个在完成统计、巡检或诊断后主动生成并保存。
4. 时间口径不同：问数与运维由用户指定，巡检默认近 1 小时，答疑视问题而定。
5. 分析深度递进：问数（描述性：是什么）→ 巡检（检测性：哪里不对）→ 运维（因果性：为什么）→ 答疑（解释性：怎么用）。
6. 边界是软隔离：三者都会走到"统计→报告"路径，角色通过注入指令引导侧重，而非硬性限制工具范围。

**默认角色**（当前随登录校验一并停用，角色条固定以内置默认值 `query` 即「智能问数」初始化；
恢复方式同上，取消 `apply()` 里 `syncServerDefaultRole` 的注释即可）：页面启动时会请求一次 `authStatusUrl`（默认
`/webapi/api/v1/dsh/auth/status`），若响应体含 `role` 字段（也兼容 `data.role`），
且取值是四个角色名之一（智能问数 / 智能巡检 / 产品答疑 / 运维专家）或对应角色 key
（`query` / `inspection` / `support` / `operations`，key 不区分大小写），就把它作为
角色条的默认选中项。接口不存在、返回非 JSON、缺少 `role` 或取值不在上述范围内时，
保持原有默认值 `query`（智能问数）。**用户手动点选过角色后不再被覆盖**；该请求只在
启动时发一次，与登录态轮询互不影响（鉴权关闭时同样会读一次）。

接口地址会依次尝试「同源路径 → 本地开发服务（`http://localhost:5173`）」，第一个
返回 2xx JSON 对象的候选生效；网关返回的 HTML 页面或空响应不会顶掉可用的候选。

**新会话页面始终按接口声明的角色初始化**：刷新页面时读回的历史会话角色只作用于
那个会话本身（对话页），不会把新会话页面的默认角色替换成上次用过的角色。优先级为
「当前会话绑定的角色 > 用户本次手动选择 > 接口声明的默认角色 > 内置默认 `query`」。

选定角色后，浏览器把角色上报给 DSH 宿主：

- `GET /dsh-chatbi-role?sessionId=<session id>&role=<role key>`，成功返回 204（无响应体）。
  用 GET 是为了方便在浏览器地址栏直接测试；`role` 也接受中文角色名。
- **去重**：同一个 `sessionId` + 角色只上报一次，不再每次发消息都请求；切换角色或
  切到另一个会话才会产生新的上报。携带可读的 query，没有请求体大小限制。
- `POST /dsh-chatbi-role`（请求体 `{"sessionId": "...", "role": "..."}`）仍保留兼容，
  同样返回 204；该端点在 profile 作用域注册。

宿主在每轮的第一个 step 通过 DSH 的上下文注入通道（`agent/pre-step`）写入一条
`user/message`，其 `source.kind` 为 `databuff-role`、`form` 为 `notice`。模型能读到
角色指令，浏览器把它渲染为一条可折叠的 context 行，**不会**出现在用户消息气泡里，
也不会进入用户自己输入的文字。

部署注意：

- 反向代理必须把 `/dsh-chatbi-role` 转发给 DSH Web 服务，否则浏览器上报失败。
  该路径刻意放在 `/webapi/*`、`/databuff/*` 之外，避免与 DataBuff 后端命名空间冲突。
- DSH 挂在路径前缀下（例如 `/dsh/`）时，代理按前缀剥离规则转发，浏览器必须请求
  `<前缀>/dsh-chatbi-role`。客户端会依次尝试「页面 base → 路径首段 → 源根」三个候选地址，
  **只把插件路由自己返回的 204 视为成功**，因此网关返回 200 HTML 页面不会被误判为已上报；
  成功的地址会被记住，后续轮次直接复用。
- 上报失败时角色退回默认值 `query`（智能问数），对话本身不受影响；此时角色条右侧会
  出现「角色未生效：未能上报到 DSH」提示，控制台也会打印具体失败地址与状态码。
- 只有通过 `cordis.patch.yml` 启动（同时加载 profile 作用域与 preset 作用域的插件行）
  时角色注入才完整；缺少 profile 作用域那一行时，端点不存在，行为同上降级。

**角色与会话绑定（刷新/切节点不变）**：角色在会话创建时确定，之后绑定到该会话。
浏览器上报时同时把 `sessionId → 角色` 写入存储，服务端按以下顺序选择存储后端：

1. **优先走 dsh-storage-db 的内部 KV 桥接**（需要 `@houze/dsh-storage-db`
   升级到含桥接的版本）：本插件通过 `http://127.0.0.1:<webServer.port>/api/dsh-storage-kv`
   调用同机 dsh-storage-db 暴露的 KV 接口（open/get/put，读取单条记录），写入其 KV 表（unit
   `databuff_chatbi_role`，表 `roles`；unit 名只允许小写字母、数字、下划线）。
   HTTP 路由全局可见，因此即使两个插件处于
   不同 Cordis isolate 也能复用同一个数据库后端，进程重启后仍可读回。桥接仅接受
   回环地址，并可用 `DSH_STORAGE_KV_TOKEN` 环境变量设置共享密钥（两端需一致）。
2. 桥接不可用（dsh-storage-db 未装/旧版/未配置）时，回退到 `ctx.get('storage')`
   与 `ctx.get('storage.backend.dsh-db')` 两条本地服务通道（同一作用域时可用）。
3. 以上都不可用（未安装数据库插件、尚未注册、或读写抛错）时，自动回退到进程内
   Map；浏览器端另有 localStorage 兜底，因此刷新页面后角色依旧保持。

读取侧另有一层进程内缓存：角色绑定写入后即进缓存，每轮会话注入直接读缓存，不再
访问数据库；只有进程刚启动、跨节点或缓存条目被淘汰时才回查数据库并回填，避免
会话数增长后读开销线性放大（服务端 `/get` 内部仍是快照读取，因此这一层不可省）。

排查存储实际落点：`GET /dsh-chatbi-role?sessionId=<id>&diagnose=1` 返回诊断字段，
其中 `activeBackend` 为 `bridge`/`local`/`memory`，并含 `bridgeService`、`bridgeOpen`
等逐步骤结果。

**读回只发生在刷新页面时**：浏览器把最后一次上报的 `sessionId` 存在 localStorage
（`databuff-chatbi-role:lastSessionId`），页面加载后用它请求一次
`GET /dsh-chatbi-role?sessionId=<id>`（不带 `role` 即读回），用返回的角色覆盖默认值；
服务端每轮注入也从同一份存储读取。若服务端没有记录（如仅内存后端且进程重启），
则回退读 localStorage 里缓存的 `sessionId → 角色`。

读回的角色只在**进入那个会话时**生效：新会话页面（`data-phase="hero"`）的默认选中项
始终来自接口声明的 `role`，不受上次会话角色的影响，否则后端调整默认角色后页面永远
停留在旧值。

**没有数据库后端时不发这次读回请求**：插件启动时会探测一次存储后端，并把结论
（`roleStorage`: `db` / `memory` / `unknown`）随其它配置注入页面。只有 `db` 时浏览器
才在刷新后请求 `GET /dsh-chatbi-role?sessionId=<id>`；`memory`（`dsh-storage-db`
未装或数据库未启用）与 `unknown`（尚未探测完成、或宿主未注入该字段）都直接使用
localStorage 缓存——那份缓存本来就是同一浏览器上报时写下的，结果一致，同时避免
在网络面板里留下一条必然 404 的请求。`dsh-storage-db` 后于本插件加载时，探测结论
会更新，下一次刷新页面即自动恢复读回。

除刷新外不再发读回请求：切换会话、切换节点都用已缓存的角色，不作网络请求。
会话开始后角色条变为只读（不显示下拉箭头、不可切换），角色在该会话内保持不变。

## 鉴权说明

`DATABUFF_AUTH_REQUIRED=false` 只跳过 DSH 页面登录检查。以下限制始终生效：

- DSH 通用工具不可用；
- DataBuff MCP Tool 精确白名单；
- DataBuff 后端的只读 SQL、表/列白名单、时间范围、最大行数和 PromQL 限制；
- MCP 服务端网络隔离。

当前 DSH 官方 MCP Client 的 HTTP headers 是进程级配置，不是每个浏览器用户动态配置。


1. 网关验证 DataBuff 登录后才放行 DSH 页面；
2. DSH 使用范围受限的服务 Token 连接 MCP；
3. DataBuff MCP 先保持只读和租户固定；
4. 后续增加“DSH 会话 → DataBuff 用户短期 Token”的服务端会话交换插件，再实现逐用户租户授权。

在完成第 4 项前，不要将一个可访问所有租户的管理 Token 配置给 DSH。

## 默认允许的 Tool

白名单维护在 `src/policy.ts`。它包含现有 APM、Trace、日志、告警和巡检 Tool，以及规划中的
Schema、只读 Doris、自监控与 Prometheus Tool。工具必须同时满足：

1. DataBuff MCP 确实发布；
2. 名称在插件白名单中；
3. DataBuff 服务端权限校验允许。

任意 Shell、文件、Git、Browser、Web、插件管理和子 Agent Tool 都会被拒绝。

# 服务器部署
## 需要的变量和跳过token的插件
#dsh plugin --profile web add github:zerodegress/dsh-authless
#dsh plugin --profile web remove @islibaodong/dsh-login
#dsh plugin --profile web remove @databuff/dsh-plugin-chatbi
#dsh plugin --profile web add 
export DATABUFF_DSH_REPORT_PUBLIC_BASE_URL=https://opt.uletm.com/dsh
export DATABUFF_AUTH_REQUIRED='false'
export DSH_LOGIN_AUTH_API_URL=https://opt.uletm.com/webapi/api/v1/dsh/auth/status
export DSH_LOGIN_LOGIN_REDIRECT_URL=https://opt.uletm.com/databuff/
export DSH_LOGIN_WEB_BASE_PATH=/dsh