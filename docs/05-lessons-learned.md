# 05 · 一线实战避坑手册（Windows 云主机 & 多端工程）

这些坑全部来自真实上线与联调过程，建议直接作为工程 Checklist 使用：

1. **Windows 桌面抓帧与键鼠操控必须在 Console Session 2**
   - Windows 计划任务默认跑在 `SYSTEM` Session 0，在此会话下 `ffmpeg gdigrab` 全黑屏、`SendInput` 失效；RDP 断开后也会锁屏黑屏。
   - 必须通过 `tscon <ID> /dest:console` 维持交互式 Console 会话，并在该会话拉起桌面抓帧/操控守护进程；同时 `ffmpeg gdigrab` 必须附带 `-probesize 1M -analyzeduration 0` 防探测超时。

2. **Windows 计划任务重启服务不要只调 `schtasks /End`**
   - 如果计划任务通过包装脚本 `Start-Process` 拉起了子进程 `node.exe`，`schtasks /End` 只会杀掉外壳脚本，旧 `node.exe` 仍占着端口，新任务启动时会检测到端口占用而直接跳过！
   - **铁律**：重启任何服务必须先按目标端口查出真实 `OwningProcess` PID 并 `Stop-Process -Force`，再 `schtasks /Run`。

3. **JS 模板字符串内联 `<script>` 防吃反斜杠**
   - 在服务端模板字符串（如 `web-console.mjs`）里拼前端 `<script>` 时，千万不要写 `/\/+/`——经过一层 JS 字符串转义后会变成 `//+` 单行注释，直接把后面整段前端脚本吞掉！
   - **铁律**：统一使用字符类 `[/]+` 替代 `\/`，并在单元测试里用 `new Function(scriptBody)` 做静态语法校验。

4. **MiniMax 捏声样本不要用 `speech-2.8-hd` 二次制母带**
   - 实测 `voice_design` 生成的原始试听带有一层自然的“轻沙感/呼吸感”，若再喂给 `speech-2.8-hd` 重合成母带会被“磨皮”变得偏平。只要原始样本已 ≥ 20 秒，**直接导入 Fish Audio 克隆波形**效果最好。

5. **B 站接口防 `412` 拦截**
   - 云主机无 Cookie 直连 `api.bilibili.com` 会稳定返回 `412 Precondition Failed` HTML 页面。
   - **解法**：先请求一次 `https://www.bilibili.com/` 缓存访客 Cookie（`buvid3`、`b_nut`），再附带到后续 API 请求头中，并支持 412 自动刷新重试。

6. **CommonJS 包中混用 ESM 模块**
   - 在 CJS 包中新增 ESM 模块时必须使用 `.mjs` 扩展名（并在 `package.json` 明确加载方式），避免被当成 CJS 解析报 `SyntaxError: Unexpected token 'export'`。

7. **非交互式 SSH 防卡死**
   - 自动化脚本执行远程 `ssh` 必带 `-n -o BatchMode=yes -o ConnectTimeout=8`；超过命令长度限制的脚本先写文件 `scp` 上传再执行，避免 Cmd 单行截断。
