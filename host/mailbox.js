/**
 * Bot mailbox: durable, asynchronous messages between team members.
 *
 * Storage is a single append-oriented JSONL file under the data root.  Reads
 * are cheap (the file is small), so a read-modify-write is used for the rare
 * "mark as read" path.  No message can leave the team: recipients are Bot ids
 * only; the secretary may send, and may inspect a Bot's box, but cannot be a
 * recipient.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_BODY = 4000
const MAX_SUBJECT = 120
const MAX_PER_HOUR = 20
// 已读信保留 30 天；未读的不清，免得把还没看的信误删。
const MAIL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
// 任务单预占的存活时间：派活走到一半出错时，过期自己放开，不会永久藏着信。
const CLAIM_TTL_MS = 10 * 60 * 1000

/** @param {unknown} value */
function text(value) {
  return String(value ?? '').trim()
}

/**
 * @param {{ root: string }} options
 */
export function createMailbox({ root }) {
  const dir = join(root, 'mailbox')
  const file = join(dir, 'messages.jsonl')
  /** Serialize read-modify-write so two sends in one turn cannot lose a line. */
  let chain = Promise.resolve()
  const locked = (fn) => {
    const run = chain.then(fn, fn)
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  async function readAll() {
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch (error) {
      // 没有文件 = 还没人发过信；其它读错误必须抛回调用方，
      // 否则 send/markRead 会拿空表写回，把整箱信清掉。
      if (error?.code === 'ENOENT') return []
      throw new Error(`读不到信箱（${error?.code ?? 'unknown'}）：${String(error?.message ?? error)}`)
    }
    const rows = []
    let seen = 0
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      seen += 1
      try {
        const row = JSON.parse(line)
        if (row?.id && row?.from && row?.to) rows.push(row)
      } catch {
        // A torn last line must not hide the rest.
      }
    }
    // 有一整箱却一条也解析不出来：文件坏了，宁可报错也不能当空箱覆写。
    if (seen > 0 && rows.length === 0) throw new Error('信箱文件损坏，拒绝覆盖')
    return rows
  }

  async function writeAll(rows) {
    await mkdir(dir, { recursive: true })
    const payload = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '')
    // 先写临时文件再改名：进程中途挂掉也不会留下半截 JSONL。
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, payload, 'utf8')
    await rename(tmp, file)
  }

  /**
   * Send one message.  Returns `{ ok, message }` or throws a user-readable error.
   */
  function send(input) {
    return locked(async () => {
      const from = text(input?.from)
      const to = text(input?.to)
      const body = text(input?.body)
      const subject = text(input?.subject) || '(无主题)'
      if (!from || !to) throw new Error('发件人和收件人都不能为空')
      if (from === to) throw new Error('不能给自己发消息')
      if (!body) throw new Error('正文不能为空')
      if (body.length > MAX_BODY) throw new Error(`正文不能超过 ${MAX_BODY} 字`)
      if (subject.length > MAX_SUBJECT) throw new Error(`主题不能超过 ${MAX_SUBJECT} 字`)

      const rawRows = await readAll()
      // 顺手清掉 30 天前的已读信；未读和近期的不动。
      const cutoff = Date.now() - MAIL_RETENTION_MS
      const rows = rawRows.filter((row) => !row.readAt || Number(row.createdAt ?? 0) >= cutoff)
      const hourAgo = Date.now() - 60 * 60 * 1000
      const recent = rows.filter((row) => row.from === from && Number(row.createdAt) >= hourAgo).length
      if (recent >= MAX_PER_HOUR) throw new Error(`发得太频繁：每小时最多 ${MAX_PER_HOUR} 条`)

      const threadId = text(input?.threadId) || `m-${randomUUID()}`
      const message = {
        id: `m-${randomUUID()}`,
        from,
        to,
        subject,
        body,
        threadId,
        taskId: text(input?.taskId) || '',
        chainId: text(input?.chainId) || '',
        createdAt: Date.now(),
        readAt: null,
      }
      rows.push(message)
      await writeAll(rows)
      return { ok: true, message, unread: rows.filter((row) => row.to === to && !row.readAt).length }
    })
  }

  /** Messages addressed to one Bot, newest first. */
  async function inbox(botId, { unreadOnly = false, limit = 50 } = {}) {
    const id = text(botId)
    const rows = (await readAll())
      .filter((row) => row.to === id && (!unreadOnly || !row.readAt))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return rows.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)))
  }

  /** All messages in one thread, oldest first. */
  async function thread(threadId) {
    const id = text(threadId)
    return (await readAll())
      .filter((row) => row.threadId === id)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  }

  /** All messages tied to one task, oldest first. */
  async function forTask(taskId, limit = 200) {
    const id = text(taskId)
    if (!id) return []
    return (await readAll())
      .filter((row) => row.taskId === id)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .slice(0, Math.max(1, Math.min(200, Number(limit) || 200)))
  }

  /** Mark messages read for one recipient.  Returns the number changed. */
  function markRead(botId, ids) {
    return locked(async () => {
      const id = text(botId)
      const wanted = new Set((Array.isArray(ids) ? ids : []).map((value) => text(value)).filter(Boolean))
      if (wanted.size === 0) return 0
      const rows = await readAll()
      let changed = 0
      const now = Date.now()
      for (const row of rows) {
        if (row.to !== id || row.readAt) continue
        if (!wanted.has(row.id)) continue
        row.readAt = now
        changed += 1
      }
      if (changed > 0) await writeAll(rows)
      return changed
    })
  }

  /**
   * 已经拼进某个任务单、但还没确认的消息：并发派活时第二轮不会重复注入。
   * 只放内存；10 分钟没确认就自动过期，避免派活中途异常把信一直藏住。
   */
  const claims = new Map()

  function claimEntry(botId) {
    const entry = claims.get(botId)
    if (entry && Date.now() - entry.at < CLAIM_TTL_MS) return entry
    const fresh = { ids: new Set(), at: Date.now() }
    claims.set(botId, fresh)
    return fresh
  }

  function dropClaims(botId, ids) {
    const entry = claims.get(botId)
    if (!entry) return
    for (const messageId of ids) entry.ids.delete(messageId)
    if (entry.ids.size === 0) claims.delete(botId)
  }

  /** 取未读给任务单并预占；同一批消息在确认前不会出现在第二张任务单里。 */
  function claimForPrompt(botId, limit = 5) {
    return locked(async () => {
      const id = text(botId)
      const entry = claimEntry(id)
      const rows = (await readAll())
        .filter((row) => row.to === id && !row.readAt && !entry.ids.has(row.id))
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .slice(0, Math.max(1, Math.min(20, Number(limit) || 5)))
      if (rows.length === 0) return []
      for (const row of rows) entry.ids.add(row.id)
      entry.at = Date.now()
      return rows
    })
  }

  /** 任务真的启动后再确认：标已读并释放预占。 */
  async function confirmPrompt(botId, ids) {
    const list = (Array.isArray(ids) ? ids : []).map((value) => text(value)).filter(Boolean)
    try {
      if (list.length > 0) await markRead(botId, list)
    } finally {
      dropClaims(text(botId), list)
    }
  }

  /** 任务没起来：释放预占，信留到下一次。 */
  function releasePrompt(botId, ids) {
    dropClaims(text(botId), (Array.isArray(ids) ? ids : []).map((value) => text(value)).filter(Boolean))
  }

  /** Unread messages for a bot, WITHOUT marking them read. */
  function peekForPrompt(botId, limit = 5) {
    return locked(async () => {
      const id = text(botId)
      return (await readAll())
        .filter((row) => row.to === id && !row.readAt)
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .slice(0, Math.max(1, Math.min(20, Number(limit) || 5)))
    })
  }

  /** Unread messages for a bot, marked read when handed to it. */
  function takeForPrompt(botId, limit = 5) {
    return locked(async () => {
      const id = text(botId)
      const rows = (await readAll())
        .filter((row) => row.to === id && !row.readAt)
        .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
        .slice(0, Math.max(1, Math.min(20, Number(limit) || 5)))
      if (rows.length === 0) return []
      const ids = new Set(rows.map((row) => row.id))
      const now = Date.now()
      const all = await readAll()
      for (const row of all) {
        if (row.to === id && !row.readAt && ids.has(row.id)) row.readAt = now
      }
      await writeAll(all)
      return rows
    })
  }

  /** `{ botId: unreadCount }` for the roster. */
  async function unreadCounts() {
    const rows = await readAll()
    const counts = {}
    for (const row of rows) {
      if (row.readAt) continue
      if (!row.to) continue
      counts[row.to] = (counts[row.to] ?? 0) + 1
    }
    return counts
  }

  /**
   * 改名后把历史信件里的 from/to 一起改掉，免得旧 id 的信再也查不到。
   * @param fromId - 旧 id。
   * @param toId - 新 id。
   */
  async function renamePeer(fromId, toId) {
    const from = text(fromId)
    const to = text(toId)
    if (!from || !to || from === to) return { ok: false, error: 'id 不合法' }
    return locked(async () => {
      const rows = await readAll()
      let changed = 0
      for (const row of rows) {
        if (row.from === from) {
          row.from = to
          changed += 1
        }
        if (row.to === from) {
          row.to = to
          changed += 1
        }
      }
      if (changed > 0) await writeAll(rows)
      return { ok: true, changed }
    })
  }

  return {
    file,
    send,
    inbox,
    thread,
    forTask,
    markRead,
    peekForPrompt,
    takeForPrompt,
    claimForPrompt,
    confirmPrompt,
    releasePrompt,
    unreadCounts,
    renamePeer,
  }
}

/**
 * Reply subject for a thread.  Keeps one "回复：" prefix and never exceeds the
 * stored subject limit, so a long original subject cannot make a reply fail.
 */
export function replySubject(subject) {
  const base = text(subject) || '（无主题）'
  const prefixed = base.startsWith('回复：') ? base : `回复：${base}`
  return prefixed.slice(0, MAX_SUBJECT)
}

/** Format unread messages for injection into a task prompt. */
export function formatMailPrompt(messages) {
  const list = Array.isArray(messages) ? messages : []
  if (list.length === 0) return ''
  const lines = ['', '【成员信箱】你有未读消息：']
  for (const row of list) {
    lines.push(`- 来自 ${row.from}（thread ${row.threadId}）：${row.subject}`)
    lines.push(`  ${String(row.body ?? '').replace(/\n/g, '\n  ')}`)
  }
  lines.push('要回复，用 team_reply(threadId, body)；只看不回复可以用 team_inbox。')
  lines.push('秘书发来的信不用回；把结论写回任务结果，秘书会转述。')
  return lines.join('\n')
}
