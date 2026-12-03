/**
 * 推理等级：名册字段、派活参数，以及 /dsh-team/models 下发的可选档位。
 *
 * 口径：BOT 没主动设置时跟随主会话——派活不带 agentOptions，
 * 由 DSH 的 resolveChildAgentOptions 从父会话继承 provider/model/effort。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeBot } from '../host/bots.js'
import { botAgentOptions } from '../host/tools.js'
import { installTeamMode } from '../host/team-mode.js'
import { describeLlmModels } from '../host/models.js'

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

test('normalizeBot 收下合法的推理等级，空串和非法字符都丢弃', () => {
  const kept = normalizeBot({ id: 'nova', role: '研究员', reasoningEffort: 'max' })
  assert.equal(kept.ok, true)
  assert.equal(kept.bot.reasoningEffort, 'max')

  const empty = normalizeBot({ id: 'nova', role: '研究员', reasoningEffort: '' })
  assert.equal(empty.ok, true)
  assert.equal('reasoningEffort' in empty.bot, false)

  const bad = normalizeBot({ id: 'nova', role: '研究员', reasoningEffort: 'max lvl' })
  assert.equal(bad.ok, true)
  assert.equal('reasoningEffort' in bad.bot, false)
})

test('botAgentOptions：都没设置就返回 undefined，让子会话跟随主会话', () => {
  assert.equal(botAgentOptions({}), undefined)
  assert.equal(botAgentOptions({ model: '', reasoningEffort: '' }), undefined)
  assert.deepEqual(botAgentOptions({ model: 'deepseek-pro' }), { model: 'deepseek-pro' })
  assert.deepEqual(botAgentOptions({ reasoningEffort: 'max' }), { reasoningEffort: 'max' })
  assert.deepEqual(botAgentOptions({ model: 'deepseek-pro', reasoningEffort: 'max' }), {
    model: 'deepseek-pro',
    reasoningEffort: 'max',
  })
})

test('describeLlmModels 逐模型取推理档位，取不到就按无档位处理', async () => {
  const llm = {
    listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }, { id: 'broken', name: 'Broken' }],
    listModels: async (provider) => {
      if (provider === 'broken') throw new Error('provider down')
      return [
        { id: 'flash', name: 'Flash' },
        { id: 'pro', name: 'Pro' },
      ]
    },
    resolveModelInfo: async (provider, model) => {
      if (model === 'pro') throw new Error('unsupported')
      return {
        reasoning: {
          efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
          defaultEffort: 'high',
        },
      }
    },
  }

  const groups = await describeLlmModels(llm)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].provider, 'deepseek')
  assert.equal(groups[0].name, 'DeepSeek')
  assert.deepEqual(groups[0].models[0].efforts, [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }])
  assert.equal(groups[0].models[0].defaultEffort, 'high')
  assert.deepEqual(groups[0].models[1].efforts, [])
  assert.equal(groups[0].models[1].defaultEffort, '')
})

test('/dsh-team/models 把模型声明过的推理档位与默认档一起下发', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-model-effort-'))
  const server = fakeWebServer()
  const ctx = { get: (name) => (name === 'webServer' || name === 'webserver' ? server : undefined) }
  const groups = [{
    provider: 'deepseek-account',
    name: 'DeepSeek',
    models: [{
      id: 'deepseek-flash',
      name: 'DeepSeek-V4.1-Flash',
      efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }],
      defaultEffort: 'high',
    }],
  }]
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
      getModels: async () => groups,
      api: {},
    })

    const route = server.routes.get('/dsh-team/models')
    assert.ok(route, 'models 路由应当注册')

    const res = fakeRes()
    await route.handler({ method: 'GET', url: '/dsh-team/models' }, res)

    assert.equal(res.out.status, 200, res.out.body)
    const body = JSON.parse(res.out.body)
    assert.equal(body.ok, true)
    assert.deepEqual(body.groups[0].models[0].efforts, groups[0].models[0].efforts)
    assert.equal(body.groups[0].models[0].defaultEffort, 'high')
  } finally {
    mode?.dispose?.()
    await rm(root, { recursive: true, force: true })
  }
})
