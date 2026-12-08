# xiaocong-guard（DSH 工具隔离插件包）

给她在群里跑的那个会话做**工具隔离**：让模型**只能看见**白名单里的少数工具，
**只能调用**白名单里的少数工具。不能 `pwsh` / 读文件 / 装插件 / 排定时任务 / 发消息。

两层结构（缺一不可）：

| 层 | API | 作用期 | 效果 |
|---|---|---|---|
| `restrict` | `ctx.tools.restrict({ allow, deny })` | 注册期 | 把**继承来的全局工具**从工具清单里摘掉 → 模型看不见，省 schema，也不诱导它去调 |
| `guard` | `ctx.tools.guard(fn)` | 执行期 | 任何不在白名单的调用一律拒绝（单调，装了之后没人能翻回允许）→ **真正的边界** |

为什么必须两层：`restrict` 只能遮蔽**继承层**的工具，本作用域（她的 preset / agent）自己注册的工具它管不到；
而 `guard` 只能拒绝**执行**，工具名仍会出现在模型的 schema 里。所以两者互补。

## 形状

```
package.json        {"name":"xiaocong-guard","type":"module","main":"index.js"}，零依赖
index.js            插件：name / inject=['tools'] / apply(ctx, config)
test/run-tests.mjs  假 ctx 单测（29 条，不依赖真 DSH）
README.md           本文件
```

## 配置

```yaml
config:
  allow: [memory_write, memory_search]   # 唯一白名单来源（必填，默认 [] = 什么都不允许）
  denyExtras: []                         # 可选黑名单，优先级**高于** allow
  mode: both                             # both（默认）| restrict | guard
  logDenied: true                        # 拒绝时写一行 DENY 日志（默认 true）
  scopeGuard: agent                      # 见下方「挂错层」；扩展键，默认 agent
```

`allow` 条目两种写法：

- **精确名**：`memory_write` —— 启动时逐个用 `ctx.tools.view(scope)` / `ctx.tools.executable(name)` 探测，
  只保留真实存在的；不存在的名字**只告警、不抛错**（D25）。
- **前缀规则**：`mcp__anchor__qq_get_*`（以 `*` 结尾）—— 前缀不进存在性探测，只参与匹配。

## 启动日志（部署后先看这几行）

```
[xiaocong-guard] allow(实际生效 8/10)= memory_write,... | 丢弃(不存在)= foo,bar | 探测源= scope-view
[xiaocong-guard] restrict=on（保留全局工具：memory_write,...）
[xiaocong-guard] guard=on（执行期拒绝非白名单工具，拒绝码 TOOL_NOT_ALLOWED）
[xiaocong-guard] mode=both restrict=ok guard=ok scope=agent 可见性=先隐藏后兜底
```

- `实际生效 N/M`：M 是你配的个数，N 是探测到的个数；`丢弃(不存在)=` 就是没认出来的名字。
- `探测源`：`scope-view`（有 agent 作用域，可信）/ `global-view`（只有全局视图，缺的名字按"未证实"保留）/ `blind`。
- `restrict=no_scope` + `NO_AGENT_SCOPE`：**挂错层了**（见下）。
- `restrict=unavailable`：这个 DSH 版本没有 `ctx.tools.restrict`，只剩 guard 兜底。
- `guard=register_fallback`：没有 `ctx.tools.guard`，退化到接管 `tools.register` 包装（弱）。

## 部署

### 方案 A（推荐）：挂进**她的 agent/preset 组合**

`restrict` 必须在 **agent 作用域**才可用（未加作用域的 ctx 调它会抛
`requires a scoped context (agent.ctx)`）。她的会话是桥用 `session/create(agentPreset)`
拉起来的，所以正确位置是那个 preset 的 `agent.cordis.yml`：

```yaml
# 她那个 preset 的 agent.cordis.yml —— 加一行
- id: xiaocong-guard
  name: xiaocong-guard
  config:
    allow:
      - memory_write
      - memory_search
      - memory_get
      - memory_stats
      - state_get
      - state_set
      - persona_get
      - mind_impact
      - mind_relation
      - mind_phrase
    mode: both
```

包名要在 profile 目录下可解析（参考 `qq-tool-restrict` 的做法）：把本包路径以 `link:`
登记进 profile 的 `package.json`，例如

```json
"dependencies": { "xiaocong-guard": "link:C:/xiaocong/plugins/xiaocong-guard" }
```

（`dsh/agent-presets/<preset>/` 里的 `./x.mjs` 相对名在 0.1.7+ 会按 **profile 目录**解析，
所以别用 `./xiaocong-guard/index.js`，要么 `link:` + 裸包名，要么绝对路径。）

### 方案 B：塞进 profile 的 `cordis.patch.yml`

```yaml
- insert:
    - id: xiaocong-guard
      name: xiaocong-guard
      config:
        allow: [memory_write, memory_search]
```

⚠️ 这是**部署/ profile 作用域**。此时：

- `restrict` 必然报 `requires a scoped context` → 日志给 `NO_AGENT_SCOPE`；
- `guard` **默认不装**（`scopeGuard: agent`），因为部署级 guard 会拒绝**这个 profile 里所有 agent**
  的工具调用（包括主 Web 会话）。日志会给 `guard_skipped_no_agent_scope`。这是故意 fail-visible，
  而不是悄悄把所有人一起锁死。

只有当这个 profile 就是"她一个 agent"时才考虑方案 B 配 `scopeGuard: any`，并明确接受"整部署生效"。

### 还要注意（挂对了也可能漏）

1. **`restrict` 遮不掉 preset 自己挂的工具**。她的 composition 里如果还有
   `tool-web` / `tool-office` / `tool-plugin-manager` / `tool-plugin-market` / `tool-schedule`
   这些行，必须在 composition 里**删掉**（D26），restrict 帮不了你 —— 它只遮蔽继承层。
   guard 只能拒绝执行，工具名仍会出现在 schema 里。
2. **配了第二个 restrict 插件会求交集**。多个 `allow` 掩码是交集关系；如果日志显示"工具全没了"，
   先查是不是还有一个插件也在 restrict。
3. **发送类工具一律不给**。她的回复由桥转发，`qq_send_group_message` / `qq_send_private_message` /
   `mcp__anchor__qq_send_*` 都不要进 allow。前缀写法只用来放行**读**工具：
   `mcp__anchor__qq_get_*`、`mcp__anchor__qq_wait_*`。
4. 崩了不会带走会话：插件内部任何异常都只在日志里记一行（`apply_failed` / `restrict_failed` /
   `guard_unavailable`），`apply()` 永不抛错。

## 推荐 allow 名单

第 1 批（够她"有记忆、有状态、有心智、有只读观察"，但没有执行能力）：

| 名字 | 用途 |
|---|---|
| `memory_write` / `memory_search` / `memory_get` / `memory_stats` | 长期记忆读写查 |
| `state_get` / `state_set` | 心情/去处/在做的事 |
| `persona_get` | 读自己的人格（只读；不给也行） |
| `mind_impact` / `mind_relation` / `mind_phrase` | 心智三件套，纯函数只读 |

**不给**：`pwsh` / `bash` / `read` / `write` / `edit` / `glob` / `grep` / `subagent*` / `workflow` /
`plugin_manager` / `schedule_*` / `cordis_inspect_*` / `load_workspace_dependencies` /
`list_mcp_resources` / `read_mcp_resource` / 任何 `*_send_*`。

如果她的会话确实需要"看群"（快照不覆盖的情况），再加只读前缀
`mcp__anchor__qq_get_*`、`mcp__anchor__qq_wait_*`；**不要**加 `qq_send_*`、`qq_mark_read`
以外的写工具（`qq_mark_read` 属于写，等确认她的收尾流程需要再加）。

## 验证

1. **看启动日志**：`guard=on` + `restrict=on` + `scope=agent`，且 `allow(实际生效 N/M)` 的 N 符合预期。
2. **看她的工具数**：日志里 `restrict=on（保留全局工具：…）` 后面就是"允许保留"的全局工具集合；
   其余全局工具已从模型 schema 里消失。也可在 WebUI 该会话的工具面板里对比数量。
3. **故意调一个非白名单工具**（最硬的验证）：
   - 临时把 `mode` 改成 `guard`（只拒绝、不隐藏，工具仍然可见）；
   - 让她调 `pwsh`（或 `plugin_manager`）；
   - 预期：模型收到 `Error: 这个工具不在允许名单里`，日志出现
     `[xiaocong-guard] DENY pwsh —— 这个工具不在允许名单里`；
   - 结构化的 code 在工具结果里是 `error.info.code = TOOL_NOT_ALLOWED`（管线定义，见下）。
   - 验完把 `mode` 改回 `both`。
4. **验证 allow 探测**：故意写一个不存在的名字（如 `memory_writ`），重启后日志应出现
   `丢弃(不存在)= memory_writ` 且**其它工具照常可用**（这就是 D25：一个坏名字不该让整次隔离失效）。

## 回滚

删掉你加的那**一行** patch（方案 A 的 `- id: xiaocong-guard …` 整段 / 方案 B 的 insert 行），重载 profile。
restrict 与 guard 都是 effect 持有的（`ctx.effect` 的清理里逐个 dispose），卸载即恢复；
不需要手改任何 DSH 全局状态。

## 用到/依赖的 DSH API（本机 0.2.x 已核对，换版本要复核）

| API | 用途 | 失败时的行为 |
|---|---|---|
| `ctx.tools.view(scope?)` → `{visible, restrictableNames}` | allow 存在性探测（作用域视图） | 退回 `executable/get`，再退回"全部保留并标未证实" |
| `ctx.tools.executable(name, scope?, toolSet?)` | 全局存在性探测 | 同上 |
| `ctx.tools.restrict({allow, deny})` → disposer | 注册期隐藏 | `unavailable` 日志 + guard 兜底 |
| `ctx.tools.guard(fn)` → disposer | 执行期拒绝 | `guard_unavailable` + register 包装兜底 |
| `ctx.effect(cb, label)` | 卸载恢复 | `effect_unavailable` 告警（防护仍生效） |
| `Symbol('dsh.scope')`（`@deepseek-ai/dsh-scope` 的作用域标记键） | 鸭子探测 agent 作用域 | 探不到就当 `global-view`，缺失名字按未证实保留 |

`guard` 拒绝的落点（`@deepseek-ai/dsh-tools/lib/pipeline.js`）：

```
content: [{ type: 'text', text: `Error: ${reason}` }]
isError: true
error:   { message: reason, info: { name, code: 'TOOL_NOT_ALLOWED', reason } }
```
