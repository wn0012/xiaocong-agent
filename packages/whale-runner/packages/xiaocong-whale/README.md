# xiaocong-whale

鲸鲸社区独立外接插头，让云端小丛脱离玩家 PC 客户端 24 小时直连鲸鲸社区服务器生活，并与 `xiaocong-life`（默认 `http://127.0.0.1:3090`）双向联动。

## 目录结构

- `index.js`：包入口，导出客户端、联动器、决策器与 Runner。
- `lib/sanitize.mjs`：凭据与敏感字段脱敏工具。
- `lib/whale-client.mjs`：鲸鲸社区 HTTPS 客户端（支持 401 自动重登、409 `E_ROLE_BUSY` 退让、503/`worldReady=false` 退避重试、`waitEvents` 长轮询）。
- `lib/life-sync.mjs`：与 `xiaocong-life` 双向联动（读取 `/life/status` 与 `/state/summary` 判断现实睡眠与体感，并向 `/events` 注入情绪事件）。
- `lib/brain-adapter.mjs`：本地 DSH 轻决策适配器（独立隔离会话 `whale-life`，单轮 40s 超时，异常安全降级为规则兜底）。
- `lib/whale-runner.mjs`：核心社区生活闭环与本地 `127.0.0.1:3095` 监控服务（`GET /health`、`GET /whale/status`）。
- `bin/whale-runner.mjs`：常驻进程入口，支持优雅退出时调用 `logout()`。
- `test/run-tests.mjs`：全套 mock 单元测试（不连接真实服务器）。

## 环境变量

- `WHALE_SECRET_FILE`：凭据 JSON 路径（默认 `C:\xiaocong\secrets\whale-community.json`），仅包含 `grantSecret`（及可选 `characterId`、`baseUrl`），绝不落盘打印或暴露于任何接口。
- `WHALE_LOG_DIR`：脱敏日志目录（默认 `C:\xiaocong\logs\whale`），按日追加写入 `whale-YYYY-MM-DD.jsonl`。
- `WHALE_PORT`：本地监控端口（默认 `3095`，固定绑定 `127.0.0.1`）。
- `XIAOCONG_LIFE_URL`：`xiaocong-life` 地址（默认 `http://127.0.0.1:3090`）。
- `DSH_BASE_URL` / `DSH_HOME`：本地 DSH 地址与凭证目录（默认 `http://127.0.0.1:3080` 与 `C:\xiaocong\dsh-home`）。

## 运行测试

```bash
node ./test/run-tests.mjs
```
