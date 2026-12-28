/**
 * Compatibility regressions for DSH 0.4: the workspace environment model, the
 * tools registry's getAll()/get() surface, ctx.sessionSearch, subagent
 * listDescendants, forge diffBases and per-call file sandbox policies.
 */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'

import { DshDriver } from '../src/dsh/driver.js'
import { testConfig } from './harness.js'

const SESSION = 'session-1'
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function makeDriver(services: Record<string, unknown>): { driver: DshDriver; ctx: Context } {
  const ctx = new Context()
  contexts.push(ctx)
  for (const [name, value] of Object.entries(services)) ctx.provide(name, value)
  return { ctx, driver: new DshDriver(ctx, () => testConfig()) }
}

describe('DSH 0.4 workspace environments', () => {
  const workspace = {
    id: 'ws-1',
    defaultEnvironmentId: 'env-1',
    title: 'repo',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    sessionIds: [SESSION],
    setTitle: async () => {},
  }
  const registry = {
    get: (id: string) => (id === 'ws-1' ? workspace : undefined),
    list: () => [workspace],
    create: async () => workspace,
    resolveByPath: async () => workspace,
    delete: async () => true,
    environments: { mainDirectory: (id: string) => (id === 'env-1' ? '/repo' : '') },
  }
  const fs = {
    resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
    stat: async () => ({ type: 'directory' as const }),
  }

  it('lists workspaces without Workspace.path or Workspace.status()', async () => {
    const { driver } = makeDriver({ workspaceRegistry: registry, fs })
    await expect(driver.listWorkspaces()).resolves.toEqual([{
      id: 'ws-1',
      path: '/repo',
      title: 'repo',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      sessionCount: 1,
      sessionIds: [SESSION],
      status: 'ok',
    }])
  })

  it('computes missing-dir when the environment directory is absent', async () => {
    const { driver } = makeDriver({
      workspaceRegistry: registry,
      fs: { ...fs, stat: async () => undefined },
    })
    const listed = await driver.listWorkspaces()
    expect(listed[0]?.status).toBe('missing-dir')
  })

  it('reports the environment directory when creating a session by workspaceId', async () => {
    const creates: unknown[] = []
    const sessionController = {
      create: async (request: unknown) => {
        creates.push(request)
        return { sessionId: SESSION }
      },
    }
    const { driver } = makeDriver({ workspaceRegistry: registry, sessionController })
    const created = await driver.createSession({ workspaceId: 'ws-1' })
    expect(created.cwd).toBe('/repo')
    expect(creates).toEqual([{ workspaceId: 'ws-1' }])
  })
})

describe('DSH 0.4 tools registry', () => {
  it('lists and calls through getAll() and the batch executor without resolve()', async () => {
    const scopes: unknown[] = []
    const batches: { calls: { type: string; id: string; name: string; arguments: string }[] }[] = []
    const agent = { id: 'agent-1' }
    const tools = {
      getAll: (scope?: unknown) => {
        scopes.push(scope)
        return [
          { name: 'read', description: 'Read a file', parameters: { type: 'object' } },
          { name: 'run_code', description: 'Run a program', parameters: { type: 'object' } },
        ]
      },
      execute: async (input: { calls: { type: string; id: string; name: string; arguments: string }[] }) => {
        batches.push({ calls: input.calls })
        return {
          results: [{
            callId: input.calls[0]!.id,
            result: { isError: false, value: { ok: true }, content: [{ type: 'text', text: 'ok' }] },
          }],
        }
      },
    }
    const { driver } = makeDriver({
      tools,
      sessionController: { resolveAgent: async () => ({ agent }) },
    })

    const listed = await driver.listAgentTools({ sessionId: SESSION })
    expect(listed.tools.map((tool) => tool.name)).toEqual(['read'])
    expect(scopes).toEqual([agent])

    const called = await driver.callAgentTool({
      name: 'read',
      sessionId: SESSION,
      args: { path: 'README.md' },
      timeoutMs: 1000,
    })
    expect(called.ok).toBe(true)
    expect(batches[0]?.calls[0]).toMatchObject({
      type: 'tool-call',
      name: 'read',
      arguments: JSON.stringify({ path: 'README.md' }),
    })
  })
})

describe('DSH 0.4 sessionSearch', () => {
  it('searches through ctx.sessionSearch when sessionController.search is gone', async () => {
    const requests: unknown[] = []
    const sessionSearch = {
      search: async (query: unknown) => {
        requests.push(query)
        return {
          items: [
            { sessionId: 's-1', match: { snippet: 'found needle' } },
            { sessionId: 's-2', snippet: 'legacy shape' },
          ],
          hasMore: false,
        }
      },
    }
    const { driver } = makeDriver({
      sessionSearch,
      sessionController: { list: async () => ({ items: [] }) },
    })

    const result = await driver.searchSessions({ query: 'needle' })
    expect(requests).toEqual([{ query: 'needle' }])
    expect(result.items).toEqual([
      { sessionId: 's-1', snippet: 'found needle' },
      { sessionId: 's-2', snippet: 'legacy shape' },
    ])
    expect(driver.describeCapabilities().sessionSearch).toBe(true)
  })
})

describe('DSH 0.4 subagent listDescendants', () => {
  it('extracts direct children from the descendant list', async () => {
    const descendants = [
      { id: 'child-1', createdAt: 5, mode: 'one-shot', label: 'explore', hasChildren: true, parentId: SESSION, depth: 1 },
      { id: 'grandchild-1', createdAt: 6, mode: 'one-shot', parentId: 'child-1', depth: 2 },
    ]
    const { driver } = makeDriver({
      subagents: { listDescendants: async (root: string) => {
        expect(root).toBe(SESSION)
        return descendants
      } },
    })
    expect(driver.describeCapabilities().subagents).toBe(true)
    const shallow = await driver.subagentTree({ sessionId: SESSION })
    expect(shallow).toEqual({
      sessionId: SESSION,
      children: [{ id: 'child-1', createdAt: 5, mode: 'one-shot', label: 'explore', hasChildren: true }],
    })
    const deep = await driver.subagentTree({ sessionId: SESSION, includeDescendants: true })
    expect(deep.children).toEqual(shallow.children)
    expect(deep.descendants).toEqual(descendants)
  })
})

describe('DSH 0.4 forgePanel.diffBases', () => {
  it('lists branches and reads the current branch from the panel stream', async () => {
    const live = { id: SESSION }
    const panel = {
      localDiff: async () => ({ base: null, files: [], omitted: 0 }),
      localText: async () => '',
      diffBases: async (_session: unknown, head: string | null, query: string) => {
        expect(head).toBeNull()
        expect(query).toBe('')
        return {
          automatic: null,
          remote: [{ ref: 'refs/remotes/origin/main', name: 'origin/main' }],
          local: [{ ref: 'refs/heads/main', name: 'main' }],
        }
      },
      follow: async function* () {
        yield { checkout: { state: 'ready' as const, checkout: { branch: 'feature' } } }
      },
    }
    const { driver } = makeDriver({
      sessions: { get: (id: string) => (id === SESSION ? live : undefined) },
      forgeSession: { changeRequests: () => [] },
      forgePanel: panel,
    })
    await expect(driver.forgeBranches({ sessionId: SESSION })).resolves.toEqual({
      sessionId: SESSION,
      current: 'feature',
      branches: ['feature', 'main', 'origin/main'],
    })
  })
})

describe('DSH 0.4 file sandbox policy', () => {
  it('passes cwd as the workspace-write root for write, edit, delete and move', async () => {
    const policies: unknown[] = []
    const fs = {
      resolve: async (path: string) => ({ targetKey: path, displayPath: path }),
      processPath: (target: { displayPath: string }) => target.displayPath,
      stat: async (target: { displayPath: string }) => (target.displayPath.endsWith('b.txt')
        ? undefined
        : { type: 'file' as const, size: 3, version: { rev: 1 } }),
      readText: async () => 'old',
      writeText: async (...args: unknown[]) => {
        policies.push(args[4])
        return { operation: 'create' as const }
      },
      deleteFile: async (...args: unknown[]) => {
        policies.push(args[3])
        return { before: 'old' }
      },
      moveFile: async (...args: unknown[]) => {
        policies.push(args[4])
        return {
          sourceBefore: 'old',
          destination: { operation: 'create' as const, before: null },
          sourceDeleted: true,
        }
      },
    }
    const { driver } = makeDriver({
      fs,
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: '/profile' }) },
    })
    await driver.writeFile({ path: '/repo/a.txt', content: 'new', cwd: '/repo', createDirectories: true })
    await driver.editFile({
      path: '/repo/a.txt', cwd: '/repo', oldText: 'old', newText: 'new', replaceAll: false, maxBytes: 100,
    })
    await driver.deleteFile({ path: '/repo/a.txt', cwd: '/repo' })
    await driver.moveFile({ source: '/repo/a.txt', destination: '/repo/b.txt', cwd: '/repo' })
    await driver.writeFile({ path: '/elsewhere/c.txt', content: 'new', createDirectories: true })

    const expected = { mode: 'workspace-write', workspaceRoot: '/repo' }
    expect(policies).toEqual([expected, expected, expected, expected, undefined])
  })
})
