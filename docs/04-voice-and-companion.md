# 04 · 声音本体化、VAD 连续连麦与双端陪看架构

## 1. 声音本体化与跨引擎自然标签转译（[`packages/companion-hub/`](../packages/companion-hub/)）

为了让她“在所有端发出同一个真实自己的声音”（PC 伴侣、安卓伴侣、QQ 私聊语音条 `qq_send_voice` 共用同一套声音中枢）：

- **统一发声 API**：`GET /api/voice/profile` + `POST /api/voice/speak`（72h 音频缓存 + 凭据脱敏）。
- **主力音色方案 A**：
  - 使用 MiniMax `voice_design` 捏出基础音色后，直接将 ≥20s 原始样本导入 **Fish Audio `s3-pro`** 克隆波形作为主力真声（保留真实呼吸感与轻沙感），MiniMax `speech-2.8-hd` 作备用。
- **跨引擎自然标签转译（`tts-adapter.mjs`）**：
  - 自动统一全角/半角括号与笑声/耳语标签（如 MiniMax `(chuckle)` ↔ Fish `[chuckle]` / `<whisper>...</whisper>`）；
  - 当 MiniMax 含行内情感标签时自动切换 `emotion: "auto"` 并附带 `language_boost: "Chinese"`，避免硬指定情绪压制标签表现力。

---

## 2. 免按键连续连麦（端侧 VAD + 自动打断 + Fish ASR）

- **前端端侧 VAD（`web-console.mjs`）**：基于 Web Audio RMS 动态底噪跟踪；人声开口持续 200ms 自动触发 `voice.barge_in` 立即打断小丛当前语音播报队列；静音 950ms 自动切句打包上传。
- **云端 ASR（`asr-adapter.mjs`）**：复用 Fish Key 走 `transcribe-2-pro`，仅在真实说话片段计费。
- **方案 B 预留**：`gemini-live.mjs` 预留了 Gemini Live 实时音视频流开关，自带 **15 分钟自动熔断保护**防忘关烧额度。
- **实际运行成本参考**：
  - 主力方案 A（TTS + VAD ASR + 主模型陪看）：纯连麦约 **1.2–1.8 元/小时**，边玩边看屏幕约 **1.5–2.5 元/小时**，反向看她 **0 元**。

---

## 3. 双向屏幕陪看与双端伴侣客户端

- **正向看主人屏幕**：
  - PC 端（[`clients/pc-windows/`](../clients/pc-windows/)）：C# WinForms + WebView2 单文件伴侣，支持系统托盘常驻、紧凑悬浮条、全局热键（`Ctrl+Alt+X` 呼出/隐藏、`Ctrl+Alt+T` 置顶、`Ctrl+Alt+M` 一键隐私黑屏）。
  - 安卓端（[`clients/android/`](../clients/android/)）：纯 Android Framework + `MediaProjection` 前台服务共享手机屏幕，**绝不申请无障碍权限**（仅做伴侣陪看，不越界操作主人主力机）。
  - **画面突变节流（`pace-controller.mjs`）**：仅在画面显著变化时按 30–90s 冷却触发自动插话，静止桌面 0 消耗。
- **4 源反向看她（`reverse-viewer.mjs`）**：支持 `auto` / `desktop`（Console Session 2 按需 1fps GDI 抓帧）/ `edge` / `qr`（帮扫码），无人订阅时 0 定时器 0 消耗。

---

## 4. 安全网络拓扑（零公网端口暴露）

所有自研服务（DSH `3080`、Life `3090`、Whale `3095`、Hub `3098`、DesktopGrabber `3099`）全部仅监听 `127.0.0.1`：
- 仅通过 `tailscale serve --set-path /hub http://127.0.0.1:3098` 经 Tailscale 内网 HTTPS/WSS 443 端口暴露给授权设备；
- 不开任何公网端口、不放行裸 HTTP 到局域网或公网。
