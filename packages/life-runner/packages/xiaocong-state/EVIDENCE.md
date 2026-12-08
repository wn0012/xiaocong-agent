# EVIDENCE · S1a 状态层纯内核（task-6）

- 时间：2026-11-30（Asia/Shanghai）
- 本机 node：`C:\Users\YOUR_USER\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`（v24.21.0）
- 包位置：`packages/xiaocong-state/`（新建目录；本包之外未改任何文件）
- **未部署、未重启、未碰服务器**：没有上传、没有改 `C:\xiaocong\`、没有碰 `memory.db` / `cordis.patch.yml` / `AGENTS.md`、没有动计划任务、没有起停任何服务。

---

## 1 新增文件清单（每个文件一句话职责）

| 文件 | 行数 | 一句话职责 |
|---|---:|---|
| `index.js` | 62 | 包出口，只做 re-export（纯内核 + store） |
| `package.json` | 12 | 包声明（ESM、private、test/replay 脚本） |
| `README.md` | 141 | 包说明：判据对照、状态模型、API、用例映射、边界 |
| `lib/model.mjs` | 157 | 状态/锚点形状、边界、基线、时间常数、归一化 |
| `lib/circadian.mjs` | 88 | 昼夜节律曲线与"本地整点"切段（纯函数，时区常量参数化） |
| `lib/evolve.mjs` | 135 | `evolve(state,toTime)`：闭式回落/累积 + 限幅 + 时钟防护 |
| `lib/inject.mjs` | 115 | `inject(state,event)`：四类事件 + 目标促进/阻碍 → PAD 冲量 |
| `lib/merge.mjs` | 146 | `merge(anchor,events,now)` / `recover`：按 `(at,seq)` 全序串行折叠 |
| `lib/store.mjs` | 292 | 唯一 IO 边界：事件 append-only jsonl + 原子快照 + last-good + WAL + 恢复 |
| `test/run-tests.mjs` | 645 | 20 条单测（含验收 8 项 + 8 条补充） |
| `test/crash-child.mjs` | 24 | 子进程崩溃模拟：append 并 fsync 后直接 exit，不写快照 |
| `scripts/replay-24h.mjs` | 135 | 虚构 24 小时时间戳回放 + 断言 + 每小时曲线摘要 |

> 除了新建 `packages/xiaocong-state/`，`_lab/persona-v2` 下没有修改/删除任何既有文件；现有 572 条测试用例一条未改。

---

## 2 测试输出

### 2.1 新增包：20 条全绿（S1a 初版记录；打补丁后为 31 条，见 §7）

```text
$ node test/run-tests.mjs
PASS  T1 τ回落：无事件 288 次 tick（72h），P/A/D 单调趋近基线且不越界
PASS  T1b τ回落（睡眠段）：睡着 8 小时 fatigue 单调降、energy 单调升且不越界
PASS  T2 限幅：任意单 tick（≤30 分钟）单维变化 ≤0.15，极端初值也一样
PASS  T3 边界：P 夹在 [-1,1]、其余夹在 [0,1]（超量注入/长演化/脏输入都不越界）
PASS  T4 不可交换性：先吵架后睡觉 ≠ 先睡觉后吵架（同一 now，末态显著不同）
PASS  T5 崩溃恢复：快照落后 3 条事件，恢复结果与一路连续算下来完全一致
PASS  T5b 先落盘后合并：事件先写日志、快照没跟上，重启重放后与连续一致
PASS  T5c 子进程真崩溃：append 后直接 exit，快照没写，重启仍算回正确的她
PASS  T6 重启接续：停机 12 小时，一次对齐 == 逐 tick 算 12 小时（无跳变、不越界）
PASS  T6b 合并器等价性：merge 的折叠 == 手工逐 tick（事件中点注入）
PASS  T7 时钟倒流：lastTickAt > now 不产生负演化，记一条告警
      （静态检查：纯内核 5 个文件、lib 共 6 个文件，0 处 Date.now/读文件/网络/随机）
PASS  T8 纯函数性：两次调用结果相同、不改输入、纯内核无 Date.now/IO/网络
PASS  E1 事件语义：四类事件 PAD 冲量方向正确，goalEffect 促进/阻碍可区分
PASS  E2 全序折叠：事件乱序输入结果一致；同一时刻按 seq 定序
PASS  E3 未来事件不提前合并（deferred），已合并序号不越过它们
PASS  E4 早于游标的事件：告警且不倒退（顺序近似，但不丢事件）
PASS  E5 快照损坏：回退 last-good；都坏则冷启动（不抛错，空/坏可区分）
PASS  E6 commit 顺序：事件先落盘，再合并写快照；序号连续
PASS  E7 24h 回放示例：每小时曲线可通过全部断言
PASS  E8 处境原样保留；纯函数不擅自改 place/doing

TOTAL 20  PASS 20  FAIL 0
```

### 2.2 现有测试基线：13 个套件 572 条，仍全绿

```text
test/run-tests.mjs                               TOTAL 48  PASS 48  FAIL 0
memory/test-memory-v2.mjs                        TOTAL 46  PASS 46  FAIL 0
memory/test-episodes-ingest.mjs                  TOTAL 75  PASS 75  FAIL 0
lib/test-encoding.mjs                            TOTAL 43  PASS 43  FAIL 0
lib/test-impact.mjs                              TOTAL 27  PASS 27  FAIL 0
lib/test-inject-fastlane.mjs                     TOTAL 18  PASS 18  FAIL 0
lib/test-relation.mjs                            TOTAL 19  PASS 19  FAIL 0
lib/test-selfedit-tool.mjs                       TOTAL 22  PASS 22  FAIL 0
packages/xiaocong-mind/test/run-tests.mjs        TOTAL 90  PASS 90  FAIL 0
packages/xiaocong-guard/test/run-tests.mjs       TOTAL 29  PASS 29  FAIL 0
packages/xiaocong-bridge/test/run-tests.mjs      TOTAL 110 PASS 110 FAIL 0
packages/xiaocong-bridge/test/test-focus.mjs     TOTAL 35  PASS 35  FAIL 0
packages/xiaocong-bridge/test/test-quota.mjs     TOTAL 10  PASS 10  FAIL 0
--------------------------------------------------------------
合计 48+46+75+43+27+18+19+22+90+29+110+35+10 = 572，FAIL 0
```

---

## 3 验收 8 项 → 用例名

| # | 验收项 | 用例名 |
|---|---|---|
| 1 | τ 回落（长时间无事件，单调趋近基线、不越界） | `T1 τ回落：无事件 288 次 tick（72h），P/A/D 单调趋近基线且不越界`；`T1b τ回落（睡眠段）：睡着 8 小时 fatigue 单调降、energy 单调升且不越界` |
| 2 | 限幅（任意单 tick 变化 ≤0.15） | `T2 限幅：任意单 tick（≤30 分钟）单维变化 ≤0.15，极端初值也一样` |
| 3 | 边界（P ∈ [-1,1]，其余 ∈ [0,1]） | `T3 边界：P 夹在 [-1,1]、其余夹在 [0,1]（超量注入/长演化/脏输入都不越界）` |
| 4 | 不可交换性（先吵架后睡觉 ≠ 先睡觉后吵架） | `T4 不可交换性：先吵架后睡觉 ≠ 先睡觉后吵架（同一 now，末态显著不同）` |
| 5 | 崩溃恢复（快照落后若干事件，恢复 == 连续） | `T5 崩溃恢复：快照落后 3 条事件，恢复结果与一路连续算下来完全一致`；`T5b 先落盘后合并：事件先写日志、快照没跟上，重启重放后与连续一致`；`T5c 子进程真崩溃：append 后直接 exit，快照没写，重启仍算回正确的她` |
| 6 | 重启接续（停机 12h 一次对齐 == 逐 tick） | `T6 重启接续：停机 12 小时，一次对齐 == 逐 tick 算 12 小时（无跳变、不越界）`；`T6b 合并器等价性：merge 的折叠 == 手工逐 tick（事件中点注入）` |
| 7 | 时钟倒流（不产生负演化、记告警） | `T7 时钟倒流：lastTickAt > now 不产生负演化，记一条告警` |
| 8 | 纯函数性 + 无 Date.now/读文件/网络 | `T8 纯函数性：两次调用结果相同、不改输入、纯内核无 Date.now/IO/网络` |

---

## 4 最小回放示例（24h 虚构时间戳）

命令：`node scripts/replay-24h.mjs`（脚本内含断言，失败会 exit 1）

```text
=== xiaocong-state · 24h 回放（虚构时间戳，纯内核，无 IO）===
起始锚点：2026-11-29T16:00:00.000Z（本地 00:00，UTC+8）
事件 7 条；末态 mergedSeq=7

时刻    P       A       D       疲劳    精力    睡着  处境
00:00  -0.050  0.200   0.450   0.550   0.450   是    服务器 / 睡觉
01:00  -0.030  0.249   0.466   0.365   0.606   是    服务器 / 睡觉
02:00  -0.018  0.274   0.478   0.253   0.718   是    服务器 / 睡觉
03:00  -0.011  0.286   0.485   0.185   0.798   是    服务器 / 睡觉
04:00  -0.007  0.293   0.490   0.144   0.855   是    服务器 / 睡觉
05:00  -0.004  0.296   0.493   0.119   0.896   是    服务器 / 睡觉
06:00  -0.002  0.298   0.495   0.103   0.926   是    服务器 / 睡觉
07:00   0.018  0.379   0.517   0.094   0.947   否    服务器 / 刚醒
08:00   0.011  0.341   0.511   0.110   0.936   否    服务器 / 刚醒
09:00   0.083  0.367   0.531   0.135   0.921   否    服务器 / 刚醒
10:00   0.050  0.334   0.520   0.166   0.901   否    服务器 / 刚醒
11:00   0.147  0.356   0.587   0.201   0.878   否    书桌 / 写代码
12:00   0.089  0.329   0.559   0.240   0.852   否    书桌 / 写代码
13:00   0.054  0.315   0.539   0.281   0.825   否    书桌 / 写代码
14:00  -0.094  0.394   0.447   0.323   0.796   否    书桌 / 写代码
15:00  -0.057  0.348   0.465   0.367   0.766   否    书桌 / 写代码
16:00  -0.035  0.325   0.476   0.412   0.735   否    书桌 / 写代码
17:00  -0.098  0.330   0.429   0.457   0.703   否    书桌 / 修 bug
18:00  -0.059  0.315   0.452   0.503   0.670   否    书桌 / 修 bug
19:00  -0.036  0.308   0.468   0.549   0.637   否    书桌 / 修 bug
20:00   0.062  0.349   0.500   0.595   0.604   否    书桌 / 修 bug
21:00   0.038  0.325   0.500   0.642   0.571   否    书桌 / 修 bug
22:00   0.023  0.313   0.500   0.689   0.537   否    书桌 / 修 bug
23:00   0.014  0.307   0.500   0.735   0.503   否    书桌 / 修 bug
00:00   0.022  0.269   0.500   0.519   0.617   是    服务器 / 睡觉

末态：P=0.022 A=0.269 D=0.500 fatigue=0.519 energy=0.617 asleep=true place=服务器 doing=睡觉

断言：
PASS  bounds
PASS  deterministic
PASS  seqAdvanced
PASS  interruptedDropsP
PASS  sleepRestoresEnergy
PASS  dayWeariness
PASS  noNaN
全部断言 PASS
```

读法（也是给 S1 后续 fake clock 24h 验收的底）：
- 00:00–07:00 睡着：精力 0.45→0.95、疲劳 0.55→0.09，单调且不越界；
- 07:00 醒；08:10 被说话、10:30 行动成功 → P 抬升；
- 13:40 被打断 → 14:00 P 由 0.054 掉到 -0.094（事件注入在正确时刻生效）；
- 16:05 行动失败 → 17:00 P 再降；
- 白天醒着：疲劳 0.11→0.735 单调累积、精力 0.94→0.50 单调消耗；
- 23:10 入睡 → 24:00 疲劳回落、精力回升。

---

## 5 无 IO 证明

纯内核 5 个文件（`model.mjs` / `circadian.mjs` / `evolve.mjs` / `inject.mjs` / `merge.mjs`）零 IO、零时钟、零网络、零随机：

```bash
$ grep -nE "Date\.now|new Date\(\)|performance\.now|Math\.random|node:fs|readFile|writeFile|fetch\(|node:https?|node:net|spawn|process\.env" \
    lib/model.mjs lib/circadian.mjs lib/evolve.mjs lib/inject.mjs lib/merge.mjs
$ echo $?
1        # 1 = 无匹配 = 0 处
```

全 `lib/`（含唯一 IO 边界 `store.mjs`）也没有时钟/网络/随机：

```bash
$ grep -nE "Date\.now|new Date\(\)|Math\.random|fetch\(|node:https?|node:net" lib/*.mjs
$ echo $?
1        # 1 = 无匹配 = 0 处
```

文件 IO 只发生在 `lib/store.mjs`（这是 D10「事件先落盘」的硬要求，不是纯函数的一部分）：

```text
15: import fs from 'node:fs'
50/52/53/57:  openSync → writeFileSync → fsyncSync → renameSync（原子替换）
61/63/64:     openSync('a') → writeFileSync → fsyncSync（事件/WAL 追加并落盘）
72/127:       readFileSync（读快照 / 读事件日志）
```

`materialize(dir, now)` / `commit(dir, {now})` 的时刻全部由调用方传入，store 内部没有任何"取当前时间"的调用。T8 用断言把这条固化了：同输入两次调用 `deepEqual`，且冻结输入后调用不报错、不被改写。

---

## 6 本次未做（边界声明）

- 未部署、未上传、未重启任何服务或计划任务；未改 `C:\xiaocong\`；未碰 `memory.db` / `cordis.patch.yml` / `AGENTS.md`。
- 不实现心跳进程、IPC、渲染成人话、行动判定、念头/惦记（S1b 及后续模块）。
- 未改动现有 572 条测试用例；新增包只追加目录，不参与既有套件的收集。

---

## 7 S1a 补丁（M1–M4 / L1 / L2，task-8）

> 依据：S1a 独立验证报告 §⑥。补丁只动本包内文件。

### 7.1 补丁后测试输出

```text
$ node test/run-tests.mjs
...
TOTAL 31  PASS 31  FAIL 0
```

13 个既有套件仍为 572 条 `FAIL 0`（补丁前后条数逐项相同）。

### 7.2 行为变化

| 项 | 改前 | 改后 |
|---|---|---|
| 限幅（M2） | 每次 `evolve` 调用单维 ≤0.15（心跳 5–30 分钟可变 → 30 分钟档自然衰减 0.2212 被截，慢爬） | 速率上限 0.6/小时：单次上限 = `min(1.0, 0.6 × 时长h)`（`maxStepFor` / `MAX_STEP_PER_HOUR`） |
| 长 gap 未对齐（M3） | 只给 `LONG_GAP_LIMITED` 告警，然后按 tick 限幅慢爬 | `elapsedMs > MAX_TICK_MS` 且未 `align` → 抛 `RangeError`（`code='LONG_GAP_REQUIRES_ALIGN'`，带 `elapsedMs`/`maxTickMs`）；`align` 通路保留 `LONG_GAP_LIMITED`（表示"这次跳过限幅"） |
| seq 晚到（M1） | `seq <= 锚点序号` 直接过滤，无告警 | `merge`/`readEvents` 对"seq 落后但时间戳在锚点之后"的事件记 `EVENT_SEQ_BEHIND` 并计数（`merge.seqBehind` / `readEvents.behind` / `materialize.seqBehind`，随 warnings 落 `warnings.jsonl`） |
| append 重复序号（M1） | 显式重复 seq 也照写 | 显式重复 → 抛 `EVENT_SEQ_DUPLICATE`；显式回退 → 抛 `EVENT_SEQ_REGRESSION`；不传 seq 仍自动 `lastSeq+1` |
| 日志半行（M4） | 三分支 0 测试覆盖 | `M4a` 半行（`EVENT_LOG_CORRUPT_LINE`）、`M4b` 坏记录（`EVENT_LOG_BAD_RECORD`）、`M4c` 不可读（`EVENT_LOG_UNREADABLE`）各有用例 |
| 长时回落（L1） | 指数永不达 target，93 天后 P=1.976e-323（次正规数） | `decayToward` 在 `\|x-target\| < 1e-9` 时直接归位到 target |
| 回放显示（L2） | 同一行 ISO=UTC 却标"本地 00:00" | 同一行同时给"本地 2026-11-30 00:00（UTC+8）"与 UTC，并注明表格时刻为本地时间 |

### 7.3 因补丁而改动的既有断言（逐条）

1. **`T2`**（原「任意单 tick 单维变化 ≤0.15」）：
   - 断言 `delta <= MAX_STEP` → `delta <= maxStepFor(dt)`（限幅口径改成时间归一化）；
   - 断言 `dt>30min 时必须带 LONG_GAP_LIMITED` → 删除（M3 后该路径直接抛错，另由 `M3a/M3b` 覆盖）；
   - 断言 `sawClamp`（集成层观察截断）→ 删除，改为 `clamped.length===0`（归一化后自然衰减永远到不了限幅，集成层观察不到截断）+ 直接对 `limitChange` 下测证明限幅器仍会截断；
   - 用例名改为「按时间归一化」。
2. **`T6`**：对照项 `evolve(initial, +12h)`（原期望"crawling 与 oneShot 差 >0.05"）→ 改为 `assert.throws(... code==='LONG_GAP_REQUIRES_ALIGN')`（M3），并用 `clampP(initial.P - MAX_STEP)` 作为"每次截 0.15 的爬行代理"继续断言与对齐结果差 >0.05。
3. **`T8`**：`evolve(state, +2h)` → `evolve(state, +2h, {align:true})`（M3：2h > 30 分钟必须显式对齐）。
4. **`E8`**：`evolve(moved, +1h)` → `evolve(moved, +1h, {align:true})`（同上）。

其余 16 条既有用例断言一条未改。

### 7.4 未部署、未重启、未碰服务器

本补丁纯本机：未部署、未上传、未重启任何服务或计划任务；未写 `C:\xiaocong\`；未改包外任何文件。
