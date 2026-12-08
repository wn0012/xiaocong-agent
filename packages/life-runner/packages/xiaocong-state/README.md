# xiaocong-state · 状态层纯内核（S1a）

> **性质：本机新包，只做纯内核与单测。未部署、未上传、未改服务器、未重启任何服务或计划任务。**
> 不碰 `memory.db` / `cordis.patch.yml` / `AGENTS.md`；不改 `_lab/persona-v2/packages/` 之外的现有代码。
> 状态层接入常驻进程、杀掉服务器假心跳是**下一步（S1b，另派）**，不在本包范围。

## 1 一句话

把"她"的数值状态做成可纯函数回放的东西：

```
状态(now) = 合成(锚点状态, 事件序列, now)
```

时间与事件各走各的路，由一个唯一的合并者按时间戳依次折叠；事件先落盘再合并；停机后一次对齐到真实时间。

## 2 文件清单与职责

| 文件 | 职责（一句话） | IO/时钟 |
|---|---|---|
| `index.js` | 包出口，只做 re-export | 无 |
| `lib/model.mjs` | 状态/锚点形状、边界、基线、时间常数、归一化 | 无 |
| `lib/circadian.mjs` | 昼夜节律曲线（疲劳目标/精力目标）与"本地整点"切段 | 无 |
| `lib/evolve.mjs` | `evolve(state, toTime)`：闭式回落/累积 + 限幅 + 时钟防护 | 无 |
| `lib/inject.mjs` | `inject(state, event)`：事件（促进/阻碍目标）→ PAD 冲量 | 无 |
| `lib/merge.mjs` | `merge(anchor, events, now)` / `recover(...)`：按 `(at, seq)` 全序折叠 | 无 |
| `lib/store.mjs` | **唯一 IO 边界**：事件 append-only jsonl + 快照原子写 + last-good + WAL + 恢复（可靠性机制沿用 `_mvp/three-modules/lib/state.js`，只换业务字段） | 有文件 IO；无时钟/网络 |
| `test/run-tests.mjs` | 31 条单测（验收 8 项 + 补充 23 条，含 S1a 补丁 M1–M4/L1） | 测试里才有 IO |
| `test/crash-child.mjs` | 子进程崩溃模拟：append 后直接 exit，不写快照 | 测试辅助 |
| `scripts/replay-24h.mjs` | 虚构 24 小时时间戳回放示例 + 断言 + 每小时曲线 | 无 |

## 3 判据对照

| 判据 | 落点 |
|---|---|
| 总纲 §2.1 停机对齐真实时间 / 倒流按 0 告警 | `evolve.mjs` 时钟防护、`merge.mjs`/`store.mjs` 对齐与告警落盘 |
| 总纲 §2.2 心跳=采样 / 内在节律推进状态 / 事件只注入 | `evolve`（时间）与 `inject`（事件）分离；合并器唯一 |
| 总纲 §2.3 PAD + 困 + 精力 + 处境、平滑/回落/昼夜/事件注入 | `model.mjs` 字段与常量、`evolve.mjs`、`inject.mjs` |
| 总纲 §6 状态由时间与事件合成、唯一合并者、决策权互斥 | `merge.mjs`（本包不做调度，只提供"谁写"的机制） |
| 实现决策 D2 解析解一次算到 now、允许超限幅、倒流按 0 | `align:true` 对齐路径 + `CLOCK_BACKWARDS` 告警 |
| 实现决策 D4 纯函数 + fake clock 回放 | 5 个纯内核文件零 IO/零时钟；`scripts/replay-24h.mjs` |
| 实现决策 D5 唯一写者、写快照不写 tick 累加 | 只有 `store.mjs` 写盘；快照只存锚点 |
| 实现决策 D8/D8.1 三概念、采样上限 30 分钟 | `MAX_TICK_MS`、`evolve` 的 align 判定 |
| 实现决策 D10 缓冲合并、事件先落盘、不可交换 | `merge.mjs` 串行折叠；`store.commit` 先 append 再 merge |
| 实现决策 D11 物化→渲染→判定里的"物化" | `evolve`/`merge` 就是物化；渲染与判定不在本包 |
| 审计 P4-01/P4-02 推翻假心跳与字符串 state | 数值状态模型 + 事件/时间驱动；保留原子写/last-good/WAL 机制 |

## 4 状态模型

```
P ∈ [-1,1]      愉悦          基线 0     τ 2.0h
A ∈ [0,1]       唤醒          基线 0.3   τ 1.5h
D ∈ [0,1]       支配          基线 0.5   τ 2.5h
fatigue ∈ [0,1] 困            按昼夜目标值 + τ（醒 3h / 睡 2h）
energy ∈ [0,1]  精力          按昼夜目标值 + τ（醒 4h / 睡 3h）
place / doing   处境          字符串，本层不推进（由事件/后续行动系统透传）
asleep          睡没睡        由 sleep_start / wake 事件翻标志
lastTickAt      数值对应的真实毫秒时刻
mergedSeq       已合并到的事件序号（0 = 无）
```

锚点（快照内容，D10）：`{ at, seq, state }` = `{锚点时刻, 已合并序号, 锚点状态}`。

## 5 API 速览

```js
import { createInitialState, evolve, inject, merge, snapshotOf,
         commit, materialize, recover } from './index.js'

// 纯内核（无 IO、无时钟）
let s = createInitialState(Number(ms), { P: 0.2, asleep: false })
s = evolve(s, ms + 15 * 60_000).state            // 常规 tick：单次变化 ≤ min(1.0, 0.6/h × 时长)
s = evolve(s, ms + 12 * 3600_000, { align: true }).state // 停机对齐（D2：允许超限幅；不传 align 会抛错）
s = inject(s, { type: 'interrupted', goalEffect: -0.8, intensity: 0.9 }).state

// 合并器（时间 × 事件，按时间戳全序折叠）
const { state } = merge(snapshotOf(s), events, now)

// 持久化（唯一写者；事件先落盘再合并）
const r = commit(dir, { events: pending, now })
// r.state / r.warnings / r.appended / r.source
```

## 6 事件语义

四类必需事件 + 两类睡眠事件：

| type | 语义 | P | A | D |
|---|---|---|---|---|
| `spoken_to` | 被说话 | + | + | + |
| `interrupted` | 被打断 | − | + | − |
| `action_success` | 行动成功 | + | + | + |
| `action_failure` | 行动失败 | − | + | − |
| `sleep_start` / `wake` | 入睡 / 醒来 | 微 + | ∓ | 微 + |

冲量不是按类型硬编码，而是：

```
P 冲量 = (类型基底 + 0.12 × goalEffect) × intensity   // goalEffect ∈ [-1,1]：促进 / 阻碍目标
D 冲量 = (类型基底 + 0.10 × (control-0.5)×2) × intensity // control ∈ [0,1]：我能不能控制
单条事件单维冲量硬上限 ±0.15（防一次注入打爆状态）
```

## 7 单测：验收 8 项 → 用例名

| 验收项 | 用例名 |
|---|---|
| 1 τ 回落 | `T1 τ回落：无事件 288 次 tick（72h），P/A/D 单调趋近基线且不越界`；`T1b τ回落（睡眠段）：睡着 8 小时 fatigue 单调降、energy 单调升且不越界` |
| 2 限幅 | `T2 限幅（按时间归一化）：常规 tick 单维变化不超上限，且自然衰减永不被截断`；`M2a`（budget 表 + 限幅器截断）、`M2b`（5/15/30/60min × P0=0.5/0.9 数值表） |
| 3 边界 | `T3 边界：P 夹在 [-1,1]、其余夹在 [0,1]（超量注入/长演化/脏输入都不越界）` |
| 4 不可交换性 | `T4 不可交换性：先吵架后睡觉 ≠ 先睡觉后吵架（同一 now，末态显著不同）` |
| 5 崩溃恢复 | `T5 崩溃恢复：快照落后 3 条事件，恢复结果与连续计算完全一致`；`T5b 先落盘后合并：事件先写日志、快照没跟上，重启重放后与连续一致`；`T5c 子进程真崩溃：append 后直接 exit，快照没写，重启仍算回正确的她` |
| 6 重启接续 | `T6 重启接续：停机 12 小时，一次对齐 == 逐 tick 算 12 小时（无跳变、不越界）`；`T6b 合并器等价性：merge 的折叠 == 手工逐 tick（事件中点注入）` |
| 7 时钟倒流 | `T7 时钟倒流：lastTickAt > now 不产生负演化，记一条告警` |
| 8 纯函数性 / 无 IO | `T8 纯函数性：两次调用结果相同、不改输入、纯内核无 Date.now/IO/网络` |

另有补充用例：`E1` 事件语义、`E2` 全序折叠、`E3` 未来事件推迟、`E4` 早于游标事件、`E5` 快照损坏回退 last-good、`E6` 先落盘后合并的顺序、`E7` 24h 回放、`E8` 处境透传。

S1a 补丁新增：`M1a/M1b/M1c`（seq 重复/空洞晚到不再静默丢弃、append 显式重复 seq 抛错）、`M2a/M2b`（限幅按时间归一化）、`M3a/M3b`（`!align` 大 gap 抛错、对齐通路不受影响）、`M4a/M4b/M4c`（事件日志半行/坏记录/不可读三分支）、`L1`（长时回落归位到 target，不再落进次正规数）。

## 8 时间与限幅的两个约定（容易踩）

1. **限幅是速率上限，不是"每次调用上限"**（S1a 补丁 M2）：单次 `evolve` 允许的单维变化 = `min(1.0, 0.6/小时 × 时长)`（0.6/h = 0.15/15 分钟）。心跳 5–30 分钟可变，所以"每 tick ≤0.15"已无定义，改成时间当量后 30 分钟的自然衰减（≤0.2212）不会被截成慢爬。跨度 >30 分钟且**没传** `{align:true}` 时 `evolve` **直接抛错**（`LONG_GAP_REQUIRES_ALIGN`，S1a 补丁 M3），不再"只告警然后慢爬"——停机对齐走 `merge`/`commit`/`materialize`（它们自动对齐），对齐通路保留 `LONG_GAP_LIMITED` 告警，表示"这次跳过了限幅"。
2. **不把时间变化值与事件冲量相加**：合并器逐步 `evolve → inject → evolve`。先被骂再睡 8 小时与先睡 8 小时再被骂，末态不同（T4 就是这条的守门测试）。

## 9 无 IO / 无时钟证明

- 纯内核 5 个文件（`model/circadian/evolve/inject/merge`）不 import `node:fs`、不读文件、不联网、不调用 `Date.now()` / `new Date()` / `performance.now()` / `Math.random()`；时间只从参数进来。
- 唯一 IO 边界是 `lib/store.mjs`（D10 要求事件先落盘），它同样**没有** `Date.now()` / 网络 / 随机数；`materialize(dir, now)` 的时刻由调用方传。
- 静态检查在 `T8` 里自动跑；也可手工复核：

```bash
grep -nE "Date\.now|new Date\(\)|fetch\(|node:https?|Math\.random" packages/xiaocong-state/lib/*.mjs
# 预期：无输出
```

## 10 明确不做（本包边界）

- 不实现心跳进程 / IPC / 调度（决策权互斥只提供机制，不做拍板）。
- 不实现渲染成人话（数值不进 prompt；渲染是后续模块）。
- 不实现行动判定、念头/惦记、深层/表层。
- 不迁移服务器 `state.json`、不改桥、不改部署代码、不碰 `memory.db`。
- 事件并发写入按 D5 假设**单写者**；乱序到达用"按 `(at,seq)` 重排 + 早于游标只注入不倒退"兜底（并非完美顺序，已知边界）。`seq` 已合并过、但时间戳在锚点之后的晚到事件不重复应用，但会记 `EVENT_SEQ_BEHIND` 并计数（进 `warnings.jsonl`）；显式传重复/回退 `seq` 给 `appendEvents` 会直接抛错。
