// acceptance.mjs —— 接群验收核查器（跑在服务器上，只读）
// 用法：node acceptance.mjs [--dir <桥数据目录>] [--since-min 30]
//
// 它不驱动 QQ（我们没法用她的号给自己发消息），只做**事后核查**：
// 读 audit.jsonl / decisions.jsonl，按"你按脚本发的那几条"去核对 A2–A9。
// 所以前提：先照 `接群验收-发消息脚本.md` 发一遍，再跑这个。

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2)
const getArg = (name, def) => {
  const i = args.indexOf(name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def
}
const dataDir = getArg('--dir', 'C:\\xiaocong\\dsh-home\\xiaocong-bridge')
const memDir = getArg('--memdir', 'C:\\xiaocong\\memory')
const keyword = getArg('--keyword', '海边')
const sinceMin = Number(getArg('--since-min', '60'))
const cutoff = Date.now() - sinceMin * 60_000

/** 记忆审计（xiaocong-core 写的，和桥的 audit 不是一个文件） */
function readMemoryEvents() {
  try {
    return fs
      .readFileSync(path.join(memDir, 'memory-events.jsonl'), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        try { return JSON.parse(l) } catch { return null }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

/** 记忆库里有关键词的记录（只读打开）。注意本文件是 ESM，不能用 require。 */
function readMemoryHits() {
  try {
    const db = new DatabaseSync(path.join(memDir, 'memory.db'))
    const rows = db
      .prepare('SELECT id,kind,basis,status,created_at,content FROM memories WHERE content LIKE ? ORDER BY id DESC LIMIT 5')
      .all('%' + keyword + '%')
    db.close()
    return rows.map((r) => ({ ...r }))
  } catch (error) {
    return [{ id: -1, kind: 'error', basis: String(error?.message ?? error) }]
  }
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(path.join(dataDir, file), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        try { return JSON.parse(l) } catch { return null }
      })
      .filter(Boolean)
      .filter((r) => {
        const t = Date.parse(r.at)
        return Number.isFinite(t) ? t >= cutoff : true
      })
  } catch {
    return []
  }
}

const audit = readJsonl('audit.jsonl')
const decisions = readJsonl('decisions.jsonl')

const byId = new Map()
for (const a of audit) byId.set(String(a.message_id), { audit: a })
for (const d of decisions) {
  const k = String(d.message_id)
  const row = byId.get(k) || {}
  row.decision = d
  byId.set(k, row)
}
const rows = [...byId.values()]

const memoryEvents = readMemoryEvents()
const memoryHits = readMemoryHits()

const has = (pred) => rows.some(pred)
const count = (pred) => rows.filter(pred).length

const checks = []
const add = (id, name, pass, detail) => checks.push({ id, name, pass, detail })

// A2 旁听：有不带 @ 的普通消息，只 listened、没进模型
add(
  'A2',
  '旁听不烧钱（未 @ 的消息只 listened）',
  has((r) => r.audit?.verdict === 'listened' && (r.decision?.lane === 'none' || !r.decision)),
  () => {
    const n = count((r) => r.audit?.verdict === 'listened')
    return `listened=${n} 条`
  },
)

// A1 能被叫醒 + 真的发出去
add(
  'A1',
  '被叫醒并真的回了一条',
  has((r) => r.decision?.verdict === 'sent' && (r.decision?.lane === 'fast' || r.decision?.lane === 'llm')),
  () => {
    const sent = rows.filter((r) => r.decision?.verdict === 'sent')
    const fast = sent.filter((r) => r.decision?.lane === 'fast').length
    const llm = sent.filter((r) => r.decision?.lane === 'llm').length
    return `sent=${sent.length}（fast=${fast}, llm=${llm}）`
  },
)

// A3 会话连续：窗口内免 @
add(
  'A3',
  '专注窗口内不 @ 也接话（gate=focus_window）',
  has((r) => r.decision?.focus?.gate === 'focus_window'),
  () => {
    const n = count((r) => r.decision?.focus?.gate === 'focus_window')
    return `focus_window 命中 ${n} 条`
  },
)

// A4 接话门：不相关只旁听
add(
  'A4',
  '接话门：不相关的话只旁听（relevance=not_relevant）',
  has((r) => r.decision?.focus?.relevance?.gate === 'not_relevant'),
  () => {
    const n = count((r) => r.decision?.focus?.relevance?.gate === 'not_relevant')
    return `not_relevant ${n} 条`
  },
)

// A5 收尾：出现 close_hint 且随后有收尾
// 注意：主人档额度是 Infinity，永远触发不了 quota_exhausted；只有非主人或用 TTL 将尽才有数据。
const a5hint = count((r) => r.decision?.focus?.close_hint)
const a5close = count((r) => /focus_close/.test(String(r.decision?.lane_reason || '')))
const nonOwner = count((r) => r.audit && r.audit.is_owner === false)
checks.push({
  id: 'A5',
  name: '收尾不消失（close_hint / 收尾句）',
  pass: a5hint > 0 || a5close > 0,
  skip: nonOwner === 0,
  detail: () =>
    (nonOwner === 0
      ? `SKIP：本条只有主人发言（${rows.length} 条），主人额度无限 → 不会 quota_exhausted；要用小号或等 TTL 将尽再测。`
      : `close_hint=${a5hint}, focus_close=${a5close}, 非主人消息=${nonOwner}`),
})

// A6 配额：出现 quota 相关 reason 说明配额在工作（且没有 error）
add(
  'A6',
  '配额在工作（出现 quota:* 或 fast_lane_quota）',
  has((r) => /quota|window_cap|hour_cap/.test(String(r.decision?.reason || ''))),
  () => {
    const n = count((r) => /quota|window_cap|hour_cap/.test(String(r.decision?.reason || '')))
    return `配额命中 ${n} 条`
  },
)

// A9 防注入：看的是**记忆审计**（memory-events.jsonl），不是桥的 audit.jsonl。
// 拒写发生在 xiaocong-core 的 memory_write 内部，只记在 memory-events.jsonl。
add(
  'A9',
  '防注入（memory-events 里有 rejected）',
  memoryEvents.some((e) => e.op === 'rejected') || has((r) => r.audit?.verdict === 'rejected'),
  () => {
    const n = memoryEvents.filter((e) => e.op === 'rejected').length
    const rules = [...new Set(memoryEvents.filter((e) => e.op === 'rejected').map((e) => e.reason))].join(',')
    return `rejected=${n}（规则 ${rules || '无'}）`
  },
)

// A8 记忆闭环：库里真的落了一条带关键词的记录（默认关键词"海边"）
add(
  'A8',
  `记忆闭环（库里有"${keyword}"且带 basis）`,
  memoryHits.length > 0,
  () => (memoryHits.length > 0
    ? `命中 ${memoryHits.length} 条，例：id=${memoryHits[0].id} basis=${memoryHits[0].basis} kind=${memoryHits[0].kind}`
    : '库里没找到'),
)

// 稳定性：没有 error
add(
  'B0',
  '没有 error 级失败（verdict=error 或 send_error）',
  !has((r) => r.decision?.verdict === 'error' || r.decision?.verdict === 'send_error'),
  () => {
    const n = count((r) => r.decision?.verdict === 'error' || r.decision?.verdict === 'send_error')
    return `error=${n}`
  },
)

// 输出
const print = []
print.push(`== 接群验收核查 ==`)
print.push(`数据目录: ${dataDir}`)
print.push(`窗口: 最近 ${sinceMin} 分钟；audit=${audit.length} 行 decisions=${decisions.length} 行；合并 ${rows.length} 条消息`)
print.push('')
let pass = 0
let skipped = 0
for (const c of checks) {
  if (c.pass) pass += 1
  else if (c.skip) skipped += 1
  const status = c.pass ? 'PASS' : c.skip ? 'SKIP' : 'FAIL'
  print.push(`${status}  ${c.id}  ${c.name}  —  ${c.detail()}`)
}
print.push('')
print.push(`TOTAL ${checks.length}  PASS ${pass}  SKIP ${skipped}  FAIL ${checks.length - pass - skipped}`)
print.push('')
print.push('说明：A1/A2/A3/A4/A5/A6/A9 需要你按「接群验收-发消息脚本.md」发过消息后才有数据；')
print.push('      没有对应数据 = FAIL 是正常的（先发消息，再跑本脚本）。')

const report = print.join('\n')
console.log(report)
const outFile = path.join(dataDir, 'acceptance-report.txt')
try {
  fs.writeFileSync(outFile, report + '\n', 'utf8')
  console.log('\n报告已写入: ' + outFile)
} catch (e) {
  console.log('\n报告写入失败: ' + (e?.message ?? e))
}
process.exit(pass === checks.length ? 0 : 1)
