/**
 * 成员信箱路由的回归测试。
 *
 * 事故回顾：任务详情按任务看线程时，前端只传 `taskId`，但路由只认 `bot`
 * 或 `threadId`，于是 `/dsh-team/mailbox?taskId=...` 永远 400，面板一直空白。
 * 这条测试锁住：只传 taskId 也能拿到该任务的消息，参数全空时才报错。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTeamMode } from '../host/team-mode.js'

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

function fakeRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      Object.assign(out.headers, headers ?? {})
    },
    end(body = '') {
      out.body = String(body)
    },
  }
}

function fakeMailbox() {
  const calls = []
  return {
    calls,
    thread: async (threadId) => {
      calls.push(['thread', threadId])
      return [{ id: 'm-1', threadId }]
    },
    inbox: async (bot, { limit } = {}) => {
      calls.push(['inbox', bot, limit])
      return [{ id: 'm-2', to: bot }]
    },
    forTask: async (taskId, limit) => {
      calls.push(['forTask', taskId, limit])
      return [{ id: 'm-3', taskId }]
    },
    unreadCounts: async () => ({ writer: 1 }),
  }
}

async function withRoute(run) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mailbox-route-'))
  const server = fakeWebServer()
  const ctx = { get: (name) => (name === 'webServer' || name === 'webserver' ? server : undefined) }
  const mailbox = fakeMailbox()
  let mode
  try {
    mode = installTeamMode(ctx, {
      root,
      debug: async () => {},
      tasks: new Map(),
      mailbox,
      getRoster: () => ({}),
      getSettings: () => ({}),
      saveSettings: async () => ({}),
      persistTasks: async () => {},
      api: {},
    })
    const route = server.routes.get('/dsh-team/mailbox')
    assert.ok(route, 'mailbox 路由应当注册')
    await run(route, mailbox)
  } finally {
    mode?.dispose?.()
    await rm(root, { recursive: true, force: true })
  }
}

test('信箱路由：只传 taskId 也返回该任务的消息', async () => {
  await withRoute(async (route, mailbox) => {
    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/dsh-team/mailbox?taskId=t-1&limit=10' }, res)
    assert.equal(res.out.status, 200, res.out.body)
    const body = JSON.parse(res.out.body)
    assert.equal(body.ok, true)
    assert.deepEqual(body.messages, [{ id: 'm-3', taskId: 't-1' }])
    assert.deepEqual(mailbox.calls, [['forTask', 't-1', 10]])
  })
})

test('信箱路由：bot 查收件箱不被 taskId 干扰，参数全空才 400', async () => {
  await withRoute(async (route) => {
    const byBot = fakeRes()
    await route.handler({ method: 'GET', url: '/dsh-team/mailbox?bot=writer&limit=5' }, byBot)
    assert.equal(byBot.out.status, 200, byBot.out.body)
    assert.deepEqual(JSON.parse(byBot.out.body).messages, [{ id: 'm-2', to: 'writer' }])

    const empty = fakeRes()
    await route.handler({ method: 'GET', url: '/dsh-team/mailbox' }, empty)
    assert.equal(empty.out.status, 400)
    assert.match(JSON.parse(empty.out.body).error, /taskId/)
  })
})
