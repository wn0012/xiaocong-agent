# 小丛 (Xiaocong Agent) — 长期活着的数字生命与双端伴侣架构参考

> **她是一个长期活着的角色，不是聊天机器人。**  
> 没人说话时她也在活：状态按真实时钟演化、在外部社区有自己的生活、记忆在不断沉淀；QQ 与伴侣端只是她与世界沟通的出口和手脚。

本仓库整理自真实在线运行的个人 AI 伴侣工程（**已完整脱敏并剔除所有个人隐私、真实账号与凭据**），旨在为同样在探索「长期自主 Agent / 拟人社交伴侣 / 记忆与语音工程化」的个人开发者提供一套**经过生产踩坑检验的架构范本与核心源码参考**。

---

## 核心设计理念：一根主线 + 四块积木

经历过早期过度设计（曾尝试过四层复杂意识拆账、12 种精细情绪与隐性参数微调）并果断推翻后，系统最终收敛为极简、稳健的架构：

1. **一根贯穿始终的主线**：
   `真实时间 + 外部/内部事件 → 推动身体/心情状态变化 → 状态与记忆共同决定「做什么 / 开口 / 发呆」 → 结果沉淀为新经历推动下一轮`
2. **四块互不纠缠的积木**：
   - **身体与状态（0 模型成本）**：由真实外部时钟与事件流驱动 PAD 情绪、困意与精力演化，心跳仅作采样器。
   - **记忆与惦记（SQLite + FTS5）**：经历流水（`episodes`）+ 话题切片（`digests`）+ 蒸馏记忆（`memories`）+ 主体关系 + 未闭合的“惦记”，配合跨场景实时联动与 180 天滚动冷归档。
   - **自主决策与双轨调度**：空闲 60–120 分钟自主醒神（允许“什么都不做”作为一等合法选择），支持 `backgroundActivity`（带租约后台挂机）与 `foregroundActivity`（单一前景注意）。
   - **出口与手脚（可插拔）**：QQ 桥（防抖/衰减/三层爬楼/主动发言）、分场景安全守卫、声音本体化与双端实时陪看。

---

## 系统总架构图

```mermaid
flowchart TB
    subgraph Clients["双端独立伴侣 & 社交出口"]
        QQ["QQ 群 / 私聊 / 空间<br/>(OneBot v11)"]
        PC["PC 伴侣 (WebView2 C#)<br/>屏幕共享 / 热键 / 托盘"]
        AND["安卓伴侣 (Java APK)<br/>MediaProjection 共享"]
    end

    subgraph Network["安全接入层 (Tailscale 443)"]
        TS["Tailscale Serve HTTPS/WSS<br/>(所有后端仅监听 127.0.0.1)"]
    end

    subgraph Services["核心自研服务群"]
        HUB["companion-hub (3098)<br/>陪看网关 / Fish 真声 / VAD+ASR 连麦"]
        BRIDGE["qq-bridge<br/>表达层 / 爬楼 / 主动发言 / 3A-3D 手脚"]
        GUARD["tool-guard<br/>分场景白名单 / SSRF / 沙盒隔离"]
        LIFE["life-runner (3090)<br/>真实时钟心跳 / 状态演化 / 惦记 / 双轨"]
        WHALE["whale-runner (3095)<br/>外部社区生活保活"]
    end

    subgraph Brain["记忆与人格底座"]
        MEM["memory-core (memory.db)<br/>episodes + digests + memories + FTS5 + 冷归档"]
        PER["persona-loader<br/>四层只读人格"]
        LLM["主模型网关 (DSH)<br/>单模型全链直跑 + 32K 会话轮换"]
    end

    QQ <--> BRIDGE
    PC <--> TS
    AND <--> TS
    TS <--> HUB
    BRIDGE <--> GUARD
    BRIDGE <--> LLM
    HUB <--> LLM
    LIFE <--> LLM
    WHALE <--> LIFE
    BRIDGE <--> MEM
    HUB <--> MEM
    LIFE <--> MEM
    PER --> LLM
```

---

## 仓库目录导览

| 目录 | 说明 | 核心亮点 |
|---|---|---|
| [`docs/`](docs/) | **5 篇深度架构与避坑文档** | 从哲学取舍、记忆召回、群聊隐私到声音陪看与一线踩坑 |
| [`packages/life-runner/`](packages/life-runner/) | **生命内核服务** | 真实时钟对齐、PAD 情绪耦合、行为双轨、惦记演化 |
| [`packages/memory-core/`](packages/memory-core/) | **记忆与召回引擎** | 四层表、`digests`、`episodes_fts`、跨场景实时联动、分年冷归档 |
| [`packages/qq-bridge/`](packages/qq-bridge/) | **QQ 出口与手脚插件** | 防抖合批、话题衰减、自由分条、三层爬楼 `qq_read_history`、主动发言 `qq_speak_group`、防投递幻觉 |
| [`packages/tool-guard/`](packages/tool-guard/) | **分场景安全守卫** | 群聊/独处工具白名单、SSRF 内网拦截、沙盒目录限制 |
| [`packages/mind-engine/`](packages/mind-engine/) | **心智与关系计算** | 情绪评价侧通道、关系亲近度涨落与衰减 |
| [`packages/persona-loader/`](packages/persona-loader/) | **四层人格加载器** | 承重墙/自我/关系/行为底线四层热加载 |
| [`packages/whale-runner/`](packages/whale-runner/) | **外部生活世界客户端** | 长轮询保活与大模型决策冷却解耦（12 分钟） |
| [`packages/companion-hub/`](packages/companion-hub/) | **双端陪看与声音中枢** | Fish `s3-pro` 真声、跨引擎标签转译、端侧 VAD + ASR 连麦、4 源反向看她 |
| [`clients/pc-windows/`](clients/pc-windows/) | **Windows PC 伴侣源码** | C# WebView2 单文件外壳、全局热键、隐私黑屏、悬浮条 |
| [`clients/android/`](clients/android/) | **Android 伴侣源码** | 纯 Framework 无第三方重依赖、`MediaProjection` 前台屏幕共享 |
| [`templates/`](templates/) | **脱敏配置与人格模板** | 四层人格结构模板与全套 `*.example.*` 配置示例 |

---

## 核心技术亮点

1. **「把缓存交给储存」大幅控本**：每轮先在本地 SQLite 零模型成本完成 48h 短期记忆、话题切片、北京时间窗口与 FTS5 原话召回，配合 32K 上下文自动轮换与暖衔接，不靠无限堆叠历史烧 Token。
2. **跨场景实时短期记忆联动 + 严格隐私边界**：QQ 私聊、QQ 群聊与伴侣端共享同一颗 `memory.db`；主人私聊/伴侣端可看近 60 分钟别处对话，而**私聊回流群聊严格锁死“已验证主人 + 直接寻址”双重门禁**，非主人群友发言 0 注入。
3. **三层渐进式群聊爬楼**：日常仅带 5 条轻量背景防碎嘴；突然久未发言被 `@` 且结尾为水话时自动扩窗至 12 条；需要时由她主动调用只读工具 `qq_read_history` 结合本地缓存与 OneBot `get_group_msg_history` 翻看前文。
4. **声音本体化与低成本连续连麦**：主力方案 A（Fish `s3-pro` TTS + 端侧 RMS VAD + Fish `transcribe-2-pro` ASR）支持开口 200ms 自动打断与静音切句，全套连麦陪看综合成本约 **1.2–2.5 元/小时**，同时预留 Gemini Live 方案 B 熔断开关。
5. **零公网端口暴露**：所有本地服务一律监听 `127.0.0.1`，通过 `tailscale serve` 走内网加密 HTTPS/WSS 443。

---

## 推荐阅读路线

- **想先看架构取舍与防走弯路** → [`docs/01-design-philosophy.md`](docs/01-design-philosophy.md) 与 [`docs/05-lessons-learned.md`](docs/05-lessons-learned.md)
- **想借鉴记忆库、跨场景联动与归档** → [`docs/02-memory-and-recall.md`](docs/02-memory-and-recall.md) & [`packages/memory-core/`](packages/memory-core/)
- **想做真正像“群友”而非客服的群聊 Bot** → [`docs/03-group-chat-and-guard.md`](docs/03-group-chat-and-guard.md) & [`packages/qq-bridge/`](packages/qq-bridge/)
- **想做实时陪看、语音连麦与双端伴侣** → [`docs/04-voice-and-companion.md`](docs/04-voice-and-companion.md) & [`packages/companion-hub/`](packages/companion-hub/)

> **关于运行底座的说明**：本仓库展示的是 100% 自研的生命、记忆、桥接、守卫与伴侣端源码；运行时依赖外部 Agent Harness（如兼容 OpenAI/DSH 会话的工具调度底座）、OneBot v11 协议端（如 NapCat/Anchor）以及 Tailscale 内网组网，仓库中不包含任何第三方运行时二进制或私人凭据。

---

## 致敬与参考项目 (Acknowledgements)

本项目的架构演进与工程落地，站在了许多优秀开源项目与学术研究的肩膀上，特此致敬并列出主要参考来源：

### 开源项目与社区生态
- **[AstrBot](https://github.com/Soulter/AstrBot)**：项目最早期的原型运行平台，本项目的「话题自然衰减概率模型」与早期的情绪/主动对话目录结构均受其启发并在此基础上完成独立重构。
- **[LangBot](https://github.com/RockChinQ/LangBot)**：对照参考了其多平台消息上下文注入与群聊隔离设计思路。
- **[MaiBot](https://github.com/MaiM-with-u/MaiBot)**：深入借鉴了其「把群当作真实社交场、拟人群友而非有求必应客服」的核心表达理念。
- **[SillyTavern](https://github.com/SillyTavern/SillyTavern)**：参考了角色人格分层组织与风格约束提示词的工程实践。
- **[MemGPT / Letta](https://github.com/letta-ai/letta)**：借鉴了「受保护核心身份区（承重墙）与可演进工作记忆分层」的设计思想。
- **[DroidRun Portal](https://github.com/droidrun/droidrun)**：为后续规划中的独立设备无障碍控制架构提供了重要思路参考。
- **DeepSeek Harness (DSH) / Cordis & `dsh-soul`**：提供了插件化工具调度底座与早期的拟人化状态注入参照。
- **OneBot v11 协议生态 / Tailscale / Fish Audio / MiniMax**：支撑了标准化的即时通讯接入、零公网暴露内网组网与高表现力实时语音合成/识别。

### 学术论文与理论模型
- **Generative Agents (Park et al., 2023)**：借鉴了「原始经历流水（Episodes）与低频后台蒸馏反思（Memories）」的记忆分层思想。
- **Global Workspace Theory (GWT) / LIDA**：借鉴了「窄带宽广播」思路，避免每轮将全量自我设定与历史塞进上下文导致人格割裂。
- **Reflexion (Shinn et al., 2023)**：启发了行动失败后记录原因并影响后续情绪与策略的反思机制。
- **PAD 情绪模型与 ALMA / FAtiMA / GAMYGDALA**：采用愉悦度（P）/ 唤醒度（A）/ 支配度（D）三维连续状态与“基于事件评价而非硬编码加减”的情绪演化模型。

---

## License

[MIT](LICENSE)
