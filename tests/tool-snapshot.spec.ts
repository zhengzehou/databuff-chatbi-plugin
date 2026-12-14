import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { createAllowedToolSet, snapshotToolNames, waitForMcpTools } from '../src/index'

function ctxWithTools(tools: unknown): Context {
  return { tools } as unknown as Context
}

describe('DSH 0.3.x 工具快照', () => {
  it('从 getAll() 读取可见工具名', () => {
    const getAll = vi.fn(() => [{ name: 'skill' }, { name: 'bash' }])
    const snapshot = snapshotToolNames(ctxWithTools({ getAll }))

    expect(getAll).toHaveBeenCalledOnce()
    expect(snapshot).toEqual({ names: ['skill', 'bash'], ptcRoot: false })
  })

  it('native root 尚未选中时 getAll() 抛错，返回空快照而不是中断轮询', () => {
    const snapshot = snapshotToolNames(ctxWithTools({
      getAll: () => { throw new Error('ToolRegistryUnavailableError') },
    }))

    expect(snapshot).toEqual({ names: [], ptcRoot: false })
  })

  it('PTC root 的保留入口 run_code 被剔除并单独标记', () => {
    const snapshot = snapshotToolNames(ctxWithTools({
      getAll: () => [{ name: 'run_code' }],
    }))

    expect(snapshot).toEqual({ names: [], ptcRoot: true })
  })

  it('只有 DSH 自带工具时返回 mcpAvailable=false，不抛错', async () => {
    const result = await waitForMcpTools(
      ctxWithTools({ getAll: () => [{ name: 'team_task_create' }] }),
      createAllowedToolSet(),
      1,
    )

    expect(result).toEqual({ names: ['team_task_create'], mcpAvailable: false })
  })

  it('发现配置允许的 MCP 工具后立即返回 mcpAvailable=true', async () => {
    const result = await waitForMcpTools(
      ctxWithTools({
        getAll: () => [{ name: 'mcp__chatbi-databuff__getCurrentTimeRange' }],
      }),
      createAllowedToolSet(),
      500,
    )

    expect(result).toEqual({
      names: ['mcp__chatbi-databuff__getCurrentTimeRange'],
      mcpAvailable: true,
    })
  })
})
