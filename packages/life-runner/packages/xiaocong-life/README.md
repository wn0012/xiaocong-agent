# xiaocong-life (S1b)

小丛生活进程与连续心跳调度层，基于 `../xiaocong-state/index.js` 纯内核构建。

## 目录结构

- `index.js`：公共 API 导出
- `lib/clock-text.mjs`：纯函数本地时间/星期几/时段格式化（`formatLocalTime`）
- `lib/scheduler.mjs`：连续单调有界心跳曲线（5–30 分钟、速率归一化防共振、平滑限幅）
- `lib/projection.mjs`：纯自然中文体感投影（`renderStateSummary`，零 PAD/数值泄露）
- `lib/logger.mjs`：采样日志追加写（`samples-YYYY-MM-DD.jsonl`）与事件日志安全归档（只归档已合并事件）
- `lib/runner.mjs`：`LifeRunner` 常驻宿主（单实例 PID 锁、串行单写者、连续调度、`127.0.0.1` 本地 HTTP IPC）
- `bin/life-runner.mjs`：常驻进程入口
- `scripts/replay-24h.mjs`：24 小时 fake clock 回放验证
- `test/run-tests.mjs`：单元测试套件

## 本地运行

```bash
node test/run-tests.mjs
node scripts/replay-24h.mjs
```

## 环境变量

- `XIAOCONG_STATE_DIR`：状态目录（默认 `C:\xiaocong\state-v2`）
- `XIAOCONG_LOG_DIR`：日志目录（默认 `C:\xiaocong\logs\life`）
- `XIAOCONG_LIFE_PORT`：本地 IPC 端口（默认 `3090`，固定绑定 `127.0.0.1`）

## HTTP IPC

- `GET /health`：进程健康状态、当前心跳间隔与锚点时间
- `GET /state`：只读当前快照状态
- `GET /state/summary`：纯自然中文体感投影（零数值）
- `POST /events`：校验 payload ≤ 64KB 后走串行单写者通道落盘并合并
