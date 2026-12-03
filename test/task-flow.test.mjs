/**
 * 任务流程图的数据侧回归：交接关系落账、任务行下发标题。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerTeamTools } from '../host/tools.js'
import { installTeamMode } from '../host/team-mode.js'

/** 收集注册结果的假 tools 服务。 */
function fakeTools() {
  const registered = []
  return {
    registered,
    register(definition) {
      registered.push({ definition })
      return () => {}
    },
  }
}

/** 收集路由注册的假 webServer。 */
function fakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(definition) {
      routes.set(definition.path, definition)
      return () => routes.delete(definition.path)
    },
  }
}

/** 假响应。 */
function fakeRes() {
  const out = { status: 0, body: '' }
  return {
    out,
    writeHead(status) {
      out.status = status
    },
    end(body = '') {
      out.body = String(body)
    },
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-flow-'))
  await mkdir(join(root, 'bots'), { recursive: true })
  await writeFile(join(root, 'bots', 'a.json'), JSON.stringify({ id: 'a', name: '甲', role: '采集' }), 'utf8')
  await writeFile(join(root, 'bots', 'b.json'), JSON.stringify({ id: 'b', name: '乙', role: '写作' }), 'utf8')
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
}

test('派活带 fromTask 时，把交接关系写进账本', async () => {
  const { root, cleanup } = await fixture()
  try {
    const tools = fakeTools()
    const subagents = {
      async startActivation(activation) {
        return {
          childId: 'child-1',
          name: activation?.name ?? 'child-1',
          dispose: async () => {},
          result: Promise.resolve({ output: [{ type: 'text', text: '完成' }] }),
        }
      },
    }
    const tasks = new Map()
    const options = {
      root,
      tools,
      agents: {},
      subagents,
      debug: async () => {},
      pending: new Map(),
      tasks,
      deliverableRoot: join(root, 'deliverables'),
      getDeliverableRoot: () => join(root, 'deliverables'),
      getSettings: () => ({ maxConcurrent: 2, taskTimeoutSec: 5 }),
      persistTasks: async () => {},
      isTeamSession: () => true,
    }
    registerTeamTools({}, options)

    const previousCwd = join(root, 'previous')
    await mkdir(previousCwd, { recursive: true })
    await writeFile(join(previousCwd, 'notes.md'), '底稿', 'utf8')
    tasks.set('t-prev', { taskId: 't-prev', bot: 'a', status: 'ready', cwd: previousCwd, chainId: 't-prev' })

    const dispatch = tools.registered.find((row) => row.definition.name === 'team_dispatch').definition
    const raw = await dispatch.execute(
      { bot: 'b', task: '写稿', fromTask: 't-prev' },
      { agent: { session: { header: { id: 'session-test' } } }, signal: undefined },
    )
    assert.ok(raw)

    const next = [...tasks.values()].find((entry) => entry.taskId !== 't-prev' && entry.bot === 'b')
    assert.ok(next, '应当记下新任务')
    assert.equal(next.handoffFrom, 't-prev', 'fromTask 必须落成 handoffFrom，流程图才能画出交接线')
  } finally {
    await cleanup()
  }
})

test('/dsh-team/tasks 下发任务标题与交接关系', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-task-flow-route-'))
  const server = fakeWebServer()
  const ctx = { get: (name) => (name === 'webServer' || name === 'webserver' ? server : undefined) }
  const tasks = new Map([
    ['t-1', {
      taskId: 't-1',
      bot: 'b',
      status: 'ready',
      startedAt: 1,
      brief: { task: '写一篇科普' },
      handoffFrom: 't-0',
    }],
  ])
  let mode
  try {
    mode = installTeamMode(ctx, {
      root,
      debug: async () => {},
      tasks,
      getRoster: () => ({}),
      getSettings: () => ({}),
      saveSettings: async () => ({}),
      persistTasks: async () => {},
      api: {},
    })
    const route = server.routes.get('/dsh-team/tasks')
    assert.ok(route, 'tasks 路由应当注册')

    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/dsh-team/tasks?sessionId=unknown' }, res)
    assert.equal(res.out.status, 200)
    const body = JSON.parse(res.out.body)
    const row = body.tasks.find((entry) => entry.taskId === 't-1')
    assert.ok(row, '应当返回刚放进去的任务')
    assert.equal(row.title, '写一篇科普')
    assert.equal(row.handoffFrom, 't-0')
  } finally {
    mode?.dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})
