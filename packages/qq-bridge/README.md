# xiaocong-bridge（DSH 插件包）

E11 外挂 QQ 桥（`_lab/E11-QQ桥`）的插件化版本：**少一个进程、随 DSH 起停、日志走 DSH**。
本包只承诺"能与模拟环境跑通"，**不连真 QQ、不连服务器**。

## 形状

```
index.js            插件入口：name/inject=['tools']/apply(ctx, config) + 消息处理链
lib/identity.mjs    身份：sender_uin 只取 event.user_id（原样搬）
lib/wakeup.mjs      唤醒门 + 旁听环形缓冲 + 去重 + 回复她（原样搬）
lib/speak.mjs       发言闸：去思考块 / [SILENT] / 滑动配额 / 切段（原样搬）
lib/session-map.mjs qq:g<群号> / qq:u<uin> → 稳定 sessionId（原样搬）
lib/onebot.mjs      OneBot 11 WS 客户端（原样搬；重连间隔改由插件配置）
lib/audit.mjs       audit.jsonl / decisions.jsonl 的 JSONL 落盘（原样搬）
lib/dsh-turn.mjs    DSH 三连 RPC：session/create → prompt → 轮询 page 等 turn/end（改造：去 CLI、可注入 cookie）
lib/fast-lane.mjs   快车道纯函数（从 persona-v2 原样搬，零改动）
lib/fastlane.mjs    薄壳：配置化 + 冷却/群上限状态 + 短语安全兜底
lib/inject-markup.mjs 注入声明与转义（原样搬；桥用它做 markup 伪造审计）
test/run-tests.mjs  24 条端到端测试（假 OneBot WS 服务端 + 假 DSH HTTP 服务端）
```

## 消息链（与 E11 语义一致）

```
OneBot 事件
 1 identity  sender_uin = String(event.user_id)；昵称/正文里的自称一律不可信
 2 wakeup    @她 / 名字整词 / 回复她 / 私聊 → 唤醒；否则只进 ring buffer（1000/会话）
 3 快车道    classify() 判 fast → pickPhrase() 本地回一句（不调 DSH、不烧 token）
 4 LLM 回合  session/create(agentPreset) → session/prompt → 轮询 session/page 等 turn/end
             → 取该轮最后一条 assistant/message 的 type:'text'（reasoning 不拼进去）
 5 发言闸    去思考块 → 非空 → 非 quietMarker → 配额 → send_group_msg（message 是段数组）
 6 留痕      audit.jsonl（flagged）/ decisions.jsonl（lane、reason、verdict）
```

两个工具：`qq_bridge_status`（只读）、`qq_say`（仅运维测试用，`{group_id, text}`）。

## 配置（都有默认值；缺项只告警、不抛错）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `onebotWsUrl` | `ws://127.0.0.1:3001` | OneBot 11 反向 WS（LLBot 那一侧） |
| `onebotAccessToken` | `''` | 走 `?access_token=` |
| `selfId` | `''` | 她的小号 QQ |
| `ownerUins` | `[]` | 主人白名单（只认 user_id） |
| `botNames` | `[]` | 唤醒用的整词别名 |
| `dshBaseUrl` | `http://127.0.0.1:3080` | DSH Web API（typert RPC） |
| `agentPreset` | `''` | 投到 session/create 的 agentPreset |
| `dshCwd` | `''` | 空 → `process.cwd()` |
| `quietMarker` | `[SILENT]` | 出现即不发言（宁可不发） |
| `fastLane` | `{enabled:true, maxRestChars:6, perPersonCooldownMin:5, perGroupHourCap:2}` | 快车道 |
| `rateLimit` | `{perMinute:3, perHour:20}` | 发言配额（E11 原样） |
| `dataDir` | `$DSH_HOME/xiaocong-bridge` | 落盘根 |
| `reconnectIntervalMs` | `5000` | 连不上 OneBot 的重连间隔 |

## 跑测试

```bash
"C:\Users\YOUR_USER\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" test/run-tests.mjs
# TOTAL 24 PASS 24 FAIL 0
```

测试自己起服务、自己收尾：端口用临时端口、数据落 `os.tmpdir()`、结束时全部关闭并删除；
凭证用临时文件 + `DSH_CRED_FILE`，**绝不读 `~/.dsh` 的真实 secret**。

## 还没做（见交接报告"已知未覆盖项"）

- 没接真 QQ / 真群（本任务明确不做）；没在真 DSH 里装过这个包（只保证插件契约与工具 schema 对齐）。
- 快答的 `relationship` 只区分 owner/群友，`moodBand` 固定 calm（等 mood 模块接进来）。
- 旁听缓冲只进不出（E10 的"打包注入"没接）。
