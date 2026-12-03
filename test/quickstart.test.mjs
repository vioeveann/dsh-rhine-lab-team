/**
 * 使用说明路由的回归测试。
 *
 * 事故回顾：`/dsh-team/quickstart` 从数据目录（root）读 `docs/QUICKSTART.md`，
 * 但 docs 只跟着 npm 包发布，数据目录里从来没有它。于是所有装包的用户一点
 * 「使用说明」就是 ENOENT 404。这条测试锁住：从包目录能读到，且开头正确。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installTeamMode } from '../host/team-mode.js'

/** 收集路由注册的假 webServer 服务。 */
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

/** 假响应：把 writeHead / end 的内容留下来。 */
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

test('使用说明从插件包目录读取，不依赖数据目录里有没有 docs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-quickstart-'))
  const server = fakeWebServer()
  const ctx = { get: (name) => (name === 'webServer' || name === 'webserver' ? server : undefined) }
  let mode
  try {
    mode = installTeamMode(ctx, {
      root,
      debug: async () => {},
      tasks: new Map(),
      getRoster: () => ({}),
      getSettings: () => ({}),
      saveSettings: async () => ({}),
      persistTasks: async () => {},
      api: {},
    })

    const route = server.routes.get('/dsh-team/quickstart')
    assert.ok(route, 'quickstart 路由应当注册')

    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/dsh-team/quickstart' }, res)

    assert.equal(res.out.status, 200, `使用说明应当读得到，实际 ${res.out.status}：${res.out.body}`)
    const body = JSON.parse(res.out.body)
    assert.equal(body.ok, true)
    assert.match(body.text, /^# dsh-rhine-lab-team 使用说明/, '读到的应当是包里的 QUICKSTART.md')
  } finally {
    mode?.dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})
