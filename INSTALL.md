# DataBuff ChatBI DSH plugin

This package is a DSH bundle for the DataBuff/APM ChatBI agent.

## Requirements

- DSH `>=0.3.0-0` (including later pre-releases and stable); older versions are not supported
- Keep the native tool root (`tool-registry-native`) enabled; the PTC root (`run_code`) is not supported
- DSH MCP settings containing a streamable-http server named chatbi-databuff
- Node.js supported by the installed DSH release

## Install from the shared tarball

The plugin consumes MCP tools already registered by DSH. It does not own the
MCP URL, transport, or token. Install it into the profile that runs DSH:

```powershell
dsh plugin --profile web add 'C:\Downloads\databuff-dsh-plugin-chatbi-0.1.10.tgz'
```

Replace web with the profile that runs your DSH service if it is different.
Restart that service after installation. For a Tauri profile, use:

```powershell
dsh plugin --profile tauri add 'C:\Downloads\databuff-dsh-plugin-chatbi-0.1.10.tgz'
```

For Linux:

```sh
dsh plugin --profile web add '/opt/packages/databuff-dsh-plugin-chatbi-0.1.10.tgz'
```

Each session keeps the workspace DSH assigns to it; the plugin does not create
or pin one. This is independent of MCP.

## DSH MCP settings

Configure the MCP server once in the DSH profile MCP settings or patch. The
server name must exactly be chatbi-databuff:

```yaml
- id: mcp-chatbi-databuff
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: chatbi-databuff
    transport: streamable-http
    url: https://opt.uletm.com/webapi/mcp
    headers:
      Authorization: Bearer <token-if-required>
```

Do not set DATABUFF_MCP_URL, DATABUFF_MCP_HOST, DATABUFF_MCP_PATH, or
DATABUFF_MCP_TOKEN for this plugin. If an old value remains in the DSH service
environment, remove it so it cannot create a second or conflicting connection.

The plugin only checks that DSH exposes the configured server's allowed tools.
If the server is missing, disconnected, or exposes no supported tools, session
creation still succeeds: the server logs the missing MCP server, and the browser
shows a top banner with the exact `cordis.patch.yml` entry, the config file path,
and the restart step so the issue can be fixed without a hard failure.

## Workspace and authentication

The plugin does not create or pin a workspace. Each session keeps the workspace
DSH assigns to it, so existing sessions never conflict with a plugin-selected
directory. DATABUFF_DSH_WORKSPACE_ROOT is no longer used. The lock switch only
hides the workspace picker in the browser.

The plugin does not implement login checks, auth redirects, or authorization.
Login walls and session validation are owned by DSH / an external login plugin
such as `dsh-login`; this package makes no calls to any auth status endpoint.
Do not expose an unauthenticated deployment to untrusted users.

## HTML report storage and download

Reports are stored under the session workspace's `databuff-reports` directory
by default. Configure an absolute path, or a path relative to each session
workspace, in the DSH service environment:

```sh
export DATABUFF_DSH_REPORT_DIR='/data/dsh/reports'
export DATABUFF_DSH_REPORT_PUBLIC_BASE_URL='https://opt.beta.uletm.com/dsh'
```

The DSH service user must be able to write to the configured directory. The
tool returns a browser-openable report URL and a direct attachment download
link.

Report tokens are persisted as per-token entries so links keep working after a
DSH restart and concurrent nodes do not overwrite a shared index. Without a
configured shared workspace, entries live under
`~/.databuff-chatbi/report-index.json.entries` for the DSH service user. When
dsh-storage-db has `sharedWorkspaceRoot` configured, the entries are
automatically stored under
`<sharedWorkspaceRoot>/.databuff-chatbi/report-index.json.entries`. Set
`DATABUFF_DSH_REPORT_INDEX_FILE` to an absolute path to override this location;
in a cluster, every node must use the same shared path. Each preview/download
request reloads its token mapping from disk, and the index is capped at 2048
entries. Reports generated before persistence was added have no index entry and
their links cannot be restored after a restart; regenerate them to obtain new
links.

For cluster access, all DSH nodes must mount the same workspace and report
directories at identical absolute paths and have the same dsh-storage-db shared
workspace configuration. If `DATABUFF_DSH_REPORT_DIR` is set to an absolute
path, that directory must also be on shared storage. The reverse proxy/load
balancer must route `/databuff-chatbi/reports/` requests, preserving the query
string, to any DSH node.

When DSH is behind a reverse proxy, forward
`/databuff-chatbi/reports/` to the DSH web server and preserve its query string.
If the public URL includes a path prefix, rewrite that prefix before forwarding
the route. Set the public base URL to the browser-visible DSH origin, including
any path prefix. The default public base URL is https://opt.beta.uletm.com/dsh; override
it if your deployment uses a different address.

## Verify

After restart, databuff-chatbi should be the default agent preset. Create a
new session and verify that the DataBuff MCP tools are available.

## Role selection

The hero role bar (智能问数 / 智能巡检 / 产品答疑 / 运维专家) reports the
selected role via `GET /dsh-chatbi-role?sessionId=<id>&role=<key>`, which returns
204 on success. GET is used so the call can be tested straight from the address
bar; the `role` also accepts the Chinese display name. Each `sessionId`+role pair
is reported only once — not on every prompt — and a new report occurs only when
the role or session changes. `POST /dsh-chatbi-role` with a JSON body remains
supported for compatibility. The host turns the role into injected turn context,
so the directive never appears in the user's own message bubble.

When DSH is served under a path prefix (for example `/dsh/`), the browser must
reach `<prefix>/dsh-chatbi-role`, because the proxy strips the prefix before
forwarding to DSH. The client tries the page base, then the first path segment,
then the origin root, and accepts only the endpoint's own `204`; the working URL
is reused afterwards. The reverse proxy in front of DSH must forward that path to
the DSH web server. When it does not, the role falls back to `query`, chat still
works, and the role bar shows a "角色未生效" warning.

The chosen role is bound to the session, not to the page: it is persisted by
`sessionId` and read back **once on page reload** via
`GET /dsh-chatbi-role?sessionId=<id>` (no `role` parameter). The browser stores
the last reported `sessionId` in localStorage (`databuff-chatbi-role:lastSessionId`)
so the reload knows what to read; if the server has no record it falls back to the
cached `sessionId → role` in localStorage. Apart from a reload, no read-back
request is issued — switching sessions or nodes uses the cached role. The server
stores the binding in the `dsh-db` KV backend when `dsh-storage-db` is installed
and registered, and falls back to an in-process map otherwise. The role bar
becomes read-only once the session starts. No extra configuration is required
for the fallback.

The reload read-back only runs when the server actually has a database backend:
at startup the plugin probes the role store and injects the result as
`roleStorage` (`db` / `memory` / `unknown`) alongside the other browser config.
With `memory` (no `dsh-storage-db`, or its database disabled) or `unknown` the
browser skips the request entirely and uses the cached `sessionId → role`
instead, so no guaranteed-404 call shows up in the network panel. When
`dsh-storage-db` loads after this plugin the probe result updates and the next
page reload resumes the server read-back.
