import type { Context } from '@deepseek-ai/cordis'
import { isAdminAccessGranted } from './admin-access'

export const name = '@databuff/dsh-plugin-chatbi/workspace-policy'
export const inject = ['sessionController', 'webServer']

export interface Config {
  locked?: boolean
  agentPreset?: string
}

export function resolveAdminMode(adminMode = process.env.DATABUFF_DSH_ADMIN_MODE): boolean {
  return (adminMode || 'false').toLowerCase() === 'true'
}

export function resolveWorkspaceLock(
  hideAddWorkspace = process.env.DATABUFF_DSH_HIDE_ADD_WORKSPACE,
  legacyLocked = process.env.DATABUFF_DSH_WORKSPACE_LOCKED,
  adminMode = process.env.DATABUFF_DSH_ADMIN_MODE,
): boolean {
  const explicit = hideAddWorkspace?.trim()
  if (explicit) return explicit.toLowerCase() !== 'false'
  return (legacyLocked || 'true').toLowerCase() !== 'false'
    && !isAdminAccessGranted(resolveAdminMode(adminMode))
}

interface SessionControllerLike {
  create(request: Record<string, unknown>): unknown
}

interface BrowserWorkspaceConfig {
  locked: boolean
  adminMode: boolean
}

export async function apply(ctx: Context, input: Config = {}): Promise<void> {
  const locked = input.locked ?? resolveWorkspaceLock()
  const browserConfig: BrowserWorkspaceConfig = {
    locked,
    adminMode: resolveAdminMode(),
  }
  ctx.effect(() => ctx.webServer.tapIndex((html) => {
    const json = JSON.stringify(browserConfig).replaceAll('<', '\\u003c')
    const workspaceActionStyle = locked
      ? `<style id="databuff-hide-workspace-add">button[aria-label^="添加工作区"],button[aria-label^="Add workspace"],button[title^="添加工作区"],button[title^="Add workspace"]{display:none!important}</style>`
      : ''
    const script = `${workspaceActionStyle}<script>window.__DATABUFF_WORKSPACE_CONFIG__=${json};window.__DATABUFF_WORKSPACE_LOCKED__=${JSON.stringify(locked)}</script>`
    const index = html.indexOf('<head>')
    return index === -1 ? `${script}${html}` : `${html.slice(0, index + 6)}${script}${html.slice(index + 6)}`
  }), 'databuff-chatbi.workspace-browser-config')
  if (!locked) return

  /*
   * Pin only the ChatBI agent preset. Leave workspaceId / cwd /
   * reuseWorkspaceBlank intact so every session stays in the workspace DSH
   * assigned to it. Overriding those fields makes Workspace.attachSession
   * reject with session/conflict whenever the session cwd differs from the
   * injected workspace — the cause of the 0.1.17 "belongs to ... not ..."
   * error. The DSH default workspace is whatever the host already uses;
   * the plugin no longer creates or hard-codes one.
   */
  const agentPreset = input.agentPreset?.trim() || 'databuff-chatbi'
  const controller = ctx.get('sessionController') as unknown as SessionControllerLike
  const original = controller.create

  controller.create = function createLockedSession(request) {
    return original.call(controller, {
      ...request,
      agentPreset,
    })
  }

  ctx.effect(() => () => {
    controller.create = original
  }, 'databuff-chatbi.workspace-lock')
}
