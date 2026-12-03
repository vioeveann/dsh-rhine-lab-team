import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMailbox, formatMailPrompt, replySubject } from '../host/mailbox.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-mailbox-'))
  return { root, box: createMailbox({ root }) }
}

test('mailbox：发件进收件箱，未读计数正确，标记已读后清零', async () => {
  const { root, box } = await fixture()
  try {
    const sent = await box.send({ from: 'auditor', to: 'writer', subject: '口径', body: '第三段请用 UTC 日期。' })
    assert.equal(sent.ok, true)
    assert.equal(sent.message.from, 'auditor')
    assert.equal((await box.unreadCounts()).writer, 1)
    const rows = await box.inbox('writer')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].subject, '口径')
    assert.equal(await box.markRead('writer', [rows[0].id]), 1)
    assert.equal((await box.unreadCounts()).writer, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：同一线程按时间正序，回复沿用 threadId', async () => {
  const { root, box } = await fixture()
  try {
    const first = await box.send({ from: 'auditor', to: 'writer', subject: '问题', body: '这句出处是哪一页？' })
    await box.send({ from: 'writer', to: 'auditor', subject: '回复', body: '第 12 页，表 3。', threadId: first.message.threadId })
    const rows = await box.thread(first.message.threadId)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].from, 'auditor')
    assert.equal(rows[1].from, 'writer')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：不能发给自己，正文不能为空', async () => {
  const { root, box } = await fixture()
  try {
    await assert.rejects(() => box.send({ from: 'writer', to: 'writer', body: 'x' }), /不能给自己/)
    await assert.rejects(() => box.send({ from: 'writer', to: 'auditor', body: '   ' }), /正文不能为空/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：每小时限额 20 条', async () => {
  const { root, box } = await fixture()
  try {
    for (let i = 0; i < 20; i += 1) {
      await box.send({ from: 'auditor', to: 'writer', body: `第 ${i} 条` })
    }
    await assert.rejects(() => box.send({ from: 'auditor', to: 'writer', body: '第 21 条' }), /每小时最多 20 条/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：peekForPrompt 不标读，markRead 才清未读', async () => {
  const { root, box } = await fixture()
  try {
    await box.send({ from: 'auditor', to: 'writer', subject: '待核', body: '先别标读。' })
    const first = await box.peekForPrompt('writer')
    const second = await box.peekForPrompt('writer')
    assert.equal(first.length, 1)
    assert.equal(second.length, 1)
    assert.equal((await box.unreadCounts()).writer, 1)
    assert.equal(await box.markRead('writer', first.map((row) => row.id)), 1)
    assert.equal((await box.unreadCounts()).writer, undefined)
    assert.deepEqual(await box.peekForPrompt('writer'), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：takeForPrompt 取出未读并标读，formatMailPrompt 带线程提示', async () => {
  const { root, box } = await fixture()
  try {
    await box.send({ from: 'auditor', to: 'writer', subject: '核对', body: '第 3 节数字不对。' })
    const taken = await box.takeForPrompt('writer')
    assert.equal(taken.length, 1)
    assert.match(formatMailPrompt(taken), /来自 auditor/)
    assert.match(formatMailPrompt(taken), /team_reply/)
    assert.match(formatMailPrompt(taken), /秘书发来的信不用回/)
    assert.deepEqual(await box.takeForPrompt('writer'), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：按任务号取线程，错任务的信不混进来', async () => {
  const { root, box } = await fixture()
  try {
    await box.send({ from: 'auditor', to: 'writer', body: '属于 A', taskId: 't-a' })
    await box.send({ from: 'writer', to: 'auditor', body: '也属于 A', taskId: 't-a' })
    await box.send({ from: 'auditor', to: 'writer', body: '属于 B', taskId: 't-b' })
    const rows = await box.forTask('t-a')
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((row) => row.body), ['属于 A', '也属于 A'])
    assert.deepEqual(await box.forTask('t-none'), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('replySubject：只加一次前缀，长主题截断到上限，不会让回复失败', async () => {
  assert.equal(replySubject('口径'), '回复：口径')
  assert.equal(replySubject('回复：口径'), '回复：口径')
  assert.equal(replySubject(''), '回复：（无主题）')
  const long = '甲'.repeat(120)
  assert.equal(replySubject(long).length, 120)
  assert.ok(replySubject(long).startsWith('回复：'))
})

test('默认能力卡：成员信箱三个工具不下发 deny，派活/评审照旧拦', async () => {
  const { DEFAULT_DENY } = await import('../host/tools.js')
  for (const name of ['team_send', 'team_inbox', 'team_reply']) {
    assert.equal(DEFAULT_DENY.includes(name), false, `${name} 不该被默认 deny，否则 Bot 之间发不了信`)
  }
  for (const name of ['team_dispatch', 'team_review', 'team_assign', 'team_teach']) {
    assert.equal(DEFAULT_DENY.includes(name), true, `${name} 仍应留在默认 deny 里`)
  }
})

test('mailbox：claimForPrompt 预占后并发派活不重复注入，确认后标读', async () => {
  const { root, box } = await fixture()
  try {
    await box.send({ from: 'auditor', to: 'writer', subject: '甲', body: '第一封' })
    await box.send({ from: 'auditor', to: 'writer', subject: '乙', body: '第二封' })
    const first = await box.claimForPrompt('writer')
    assert.equal(first.length, 2)
    // 第二张任务单拼的时候，同一批信已经被预占，不会再塞一遍。
    assert.deepEqual(await box.claimForPrompt('writer'), [])
    await box.confirmPrompt('writer', first.map((row) => row.id))
    assert.equal((await box.unreadCounts()).writer, undefined)
    assert.deepEqual(await box.claimForPrompt('writer'), [])
    await box.send({ from: 'auditor', to: 'writer', subject: '丙', body: '第三封' })
    assert.equal((await box.claimForPrompt('writer')).length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：派活失败时 releasePrompt 把信还回去，不算已读', async () => {
  const { root, box } = await fixture()
  try {
    await box.send({ from: 'auditor', to: 'writer', subject: '待核', body: '先预占。' })
    const claimed = await box.claimForPrompt('writer')
    assert.equal(claimed.length, 1)
    await box.releasePrompt('writer', claimed.map((row) => row.id))
    const again = await box.claimForPrompt('writer')
    assert.equal(again.length, 1)
    assert.equal(again[0].id, claimed[0].id)
    assert.equal((await box.unreadCounts()).writer, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mailbox：清理 30 天前的已读信，未读和近期的不动', async () => {
  const { root, box } = await fixture()
  try {
    await box.send({ from: 'auditor', to: 'writer', body: '预热目录' })
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000
    const rows = [
      { id: 'm-old-read', from: 'a', to: 'b', subject: '旧', body: '已读', threadId: 'th', taskId: '', chainId: '', createdAt: old, readAt: old + 1000 },
      { id: 'm-old-unread', from: 'a', to: 'b', subject: '旧', body: '未读', threadId: 'th', taskId: '', chainId: '', createdAt: old, readAt: null },
    ]
    await writeFile(box.file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')
    await box.send({ from: 'collector', to: 'writer', body: '新信' })
    const raw = await readFile(box.file, 'utf8')
    assert.equal(raw.includes('m-old-read'), false, '30 天前的已读信应被清掉')
    assert.ok(raw.includes('m-old-unread'), '旧但未读的信不能清')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
