import fs from 'node:fs'
import path from 'node:path'

export const GROUP_ID_RE = /^\d{3,20}$/

const KNOWN_KEYS = new Set([
  'allowGroups',
  'observeGroups',
  'interestTopicGroups',
  'proactiveEnabled',
])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneSnapshot(snap) {
  return {
    allowGroups: snap.allowGroups === null ? null : [...snap.allowGroups],
    observeGroups: [...(snap.observeGroups ?? [])],
    interestTopicGroups: [...(snap.interestTopicGroups ?? [])],
    proactiveEnabled: Boolean(snap.proactiveEnabled),
  }
}

export function normalizeGroupList(input) {
  if (!Array.isArray(input)) {
    return { valid: false, list: [], dropped: 0 }
  }
  const seen = new Set()
  const list = []
  let dropped = 0
  for (const item of input) {
    const text = String(item ?? '').trim()
    if (!GROUP_ID_RE.test(text)) {
      dropped += 1
      continue
    }
    if (!seen.has(text)) {
      seen.add(text)
      list.push(text)
    }
  }
  return { valid: true, list, dropped }
}

export function normalizeAllowGroupsField(input) {
  if (input === null) {
    return { valid: true, value: null, dropped: 0 }
  }
  const res = normalizeGroupList(input)
  return { valid: res.valid, value: res.list, dropped: res.dropped }
}

function normalizeBaseline(baseline = {}) {
  const allowRes = baseline.allowGroups === undefined || baseline.allowGroups === null
    ? { valid: true, value: null }
    : normalizeAllowGroupsField(baseline.allowGroups)
  const obsRes = normalizeGroupList(Array.isArray(baseline.observeGroups) ? baseline.observeGroups : [])
  const intRes = normalizeGroupList(Array.isArray(baseline.interestTopicGroups) ? baseline.interestTopicGroups : [])
  return {
    allowGroups: allowRes.valid ? allowRes.value : null,
    observeGroups: obsRes.list,
    interestTopicGroups: intRes.list,
    proactiveEnabled: Boolean(baseline.proactiveEnabled),
  }
}

export function validateRuntimePatch(raw, baseline, fallback) {
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      error: 'runtime-config.json 顶层必须是 JSON 对象',
      value: null,
      warnings: [],
    }
  }
  const base = normalizeBaseline(baseline)
  const current = fallback ? cloneSnapshot(fallback) : base
  const warnings = []
  const next = cloneSnapshot(base)

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      warnings.push(`忽略未知配置项: ${key}`)
    }
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'allowGroups')) {
    const res = normalizeAllowGroupsField(raw.allowGroups)
    if (!res.valid) {
      warnings.push('allowGroups 必须是 null 或群号数组，已保留旧值')
      next.allowGroups = current.allowGroups === null ? null : [...current.allowGroups]
    } else {
      if (res.dropped > 0) warnings.push(`allowGroups 忽略了 ${res.dropped} 个非法群号`)
      next.allowGroups = res.value === null ? null : [...res.value]
    }
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'observeGroups')) {
    const res = normalizeGroupList(raw.observeGroups)
    if (!res.valid) {
      warnings.push('observeGroups 必须是群号数组，已保留旧值')
      next.observeGroups = [...current.observeGroups]
    } else {
      if (res.dropped > 0) warnings.push(`observeGroups 忽略了 ${res.dropped} 个非法群号`)
      next.observeGroups = [...res.list]
    }
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'interestTopicGroups')) {
    const res = normalizeGroupList(raw.interestTopicGroups)
    if (!res.valid) {
      warnings.push('interestTopicGroups 必须是群号数组，已保留旧值')
      next.interestTopicGroups = [...current.interestTopicGroups]
    } else {
      if (res.dropped > 0) warnings.push(`interestTopicGroups 忽略了 ${res.dropped} 个非法群号`)
      next.interestTopicGroups = [...res.list]
    }
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'proactiveEnabled')) {
    if (typeof raw.proactiveEnabled !== 'boolean') {
      warnings.push('proactiveEnabled 必须是布尔值，已保留旧值')
      next.proactiveEnabled = Boolean(current.proactiveEnabled)
    } else {
      next.proactiveEnabled = raw.proactiveEnabled
    }
  }

  return { ok: true, error: null, value: next, warnings }
}

/**
 * 独立 runtime-config.json 热加载与原子持久化存储。
 * 默认轮询间隔 5000ms，解析失败时自动沿用旧配置绝不崩溃。
 */
export class RuntimeConfigStore {
  constructor(options = {}) {
    this.filePath = typeof options.filePath === 'string' ? options.filePath.trim() : ''
    this.baseline = normalizeBaseline(options.baseline)
    this.current = cloneSnapshot(this.baseline)
    this.pollIntervalMs = Number.isFinite(options.pollIntervalMs)
      ? Math.max(0, Math.round(options.pollIntervalMs))
      : 5000
    this.logger = typeof options.logger === 'function' ? options.logger : () => {}
    this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {}
    this.lastMtimeMs = null
    this.lastLoadedAt = null
    this.lastError = null
    this.pollTimer = null
  }

  getCurrent() {
    return cloneSnapshot(this.current)
  }

  loadSync({ force = false, source = 'poll' } = {}) {
    if (!this.filePath) {
      return { ok: true, changed: false, missing: true, current: this.getCurrent() }
    }
    let stat
    try {
      stat = fs.statSync(this.filePath)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return { ok: true, changed: false, missing: true, current: this.getCurrent() }
      }
      const msg = String(error?.message ?? error)
      this.lastError = msg
      this.logger(`[runtime-config] 读取状态失败，继续沿用旧配置: ${msg}`)
      return { ok: false, changed: false, error: msg, current: this.getCurrent() }
    }

    if (!force && this.lastMtimeMs !== null && stat.mtimeMs === this.lastMtimeMs) {
      return { ok: true, changed: false, skipped: true, current: this.getCurrent() }
    }

    let rawText
    try {
      rawText = fs.readFileSync(this.filePath, 'utf8')
      if (rawText.charCodeAt(0) === 0xFEFF) rawText = rawText.slice(1)
    } catch (error) {
      const msg = String(error?.message ?? error)
      this.lastMtimeMs = stat.mtimeMs
      this.lastError = msg
      this.logger(`[runtime-config] 读取文件失败，继续沿用旧配置: ${msg}`)
      return { ok: false, changed: false, error: msg, current: this.getCurrent() }
    }

    let parsed
    try {
      parsed = JSON.parse(rawText)
    } catch (error) {
      const msg = String(error?.message ?? error)
      this.lastMtimeMs = stat.mtimeMs
      this.lastError = msg
      this.logger(`[runtime-config] JSON 解析失败，继续沿用旧配置: ${msg}`)
      return { ok: false, changed: false, error: msg, current: this.getCurrent() }
    }

    const validated = validateRuntimePatch(parsed, this.baseline, this.current)
    if (!validated.ok) {
      this.lastMtimeMs = stat.mtimeMs
      this.lastError = validated.error
      this.logger(`[runtime-config] 配置校验失败，继续沿用旧配置: ${validated.error}`)
      return { ok: false, changed: false, error: validated.error, current: this.getCurrent() }
    }

    for (const w of validated.warnings) {
      this.logger(`[runtime-config] 警告: ${w}`)
    }

    const prev = cloneSnapshot(this.current)
    const next = validated.value
    const changed = JSON.stringify(prev) !== JSON.stringify(next)

    this.lastMtimeMs = stat.mtimeMs
    this.lastLoadedAt = Date.now()
    this.lastError = null
    this.current = cloneSnapshot(next)

    if (changed) {
      this.onChange(cloneSnapshot(next), prev, source)
    }

    return {
      ok: true,
      changed,
      warnings: validated.warnings,
      current: this.getCurrent(),
    }
  }

  updateAndSaveSync(updaterFn, { source = 'command' } = {}) {
    const prev = cloneSnapshot(this.current)
    const draft = cloneSnapshot(this.current)
    const mutated = typeof updaterFn === 'function' ? updaterFn(draft) : draft
    const candidate = mutated && typeof mutated === 'object' ? mutated : draft
    const validated = validateRuntimePatch(candidate, this.baseline, this.current)
    if (!validated.ok) {
      return { ok: false, changed: false, error: validated.error, current: this.getCurrent() }
    }

    const next = validated.value
    const changed = JSON.stringify(prev) !== JSON.stringify(next)
    this.current = cloneSnapshot(next)
    this.lastLoadedAt = Date.now()
    this.lastError = null

    if (this.filePath) {
      const dir = path.dirname(this.filePath)
      const tmpPath = `${this.filePath}.tmp`
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8' })
      fs.renameSync(tmpPath, this.filePath)
      try {
        this.lastMtimeMs = fs.statSync(this.filePath).mtimeMs
      } catch {
        this.lastMtimeMs = null
      }
    }

    if (changed) {
      this.onChange(cloneSnapshot(next), prev, source)
    }

    return { ok: true, changed, current: this.getCurrent() }
  }

  startPolling() {
    if (this.pollTimer || !this.filePath || this.pollIntervalMs <= 0) return false
    this.pollTimer = setInterval(() => {
      try {
        this.loadSync({ force: false, source: 'poll' })
      } catch (error) {
        this.logger(`[runtime-config] 轮询异常（已忽略）: ${error?.message ?? error}`)
      }
    }, this.pollIntervalMs)
    this.pollTimer?.unref?.()
    return true
  }

  stop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  snapshot() {
    return {
      enabled: Boolean(this.filePath),
      filePath: this.filePath || null,
      pollIntervalMs: this.pollIntervalMs,
      lastLoadedAt: this.lastLoadedAt,
      lastError: this.lastError,
      current: this.getCurrent(),
    }
  }
}

function formatGroupList(list) {
  if (list === null) return '不限制 (null)'
  if (!Array.isArray(list) || list.length === 0) return '空 []'
  return list.join(', ')
}

function formatStatusReply(snap) {
  const cur = snap.current
  const lines = [
    `[当前热配置]`,
    `- 白名单群 (allowGroups): ${formatGroupList(cur.allowGroups)}`,
    `- 只观察禁言群 (observeGroups): ${formatGroupList(cur.observeGroups)}`,
    `- 兴趣接话群 (interestTopicGroups): ${formatGroupList(cur.interestTopicGroups)}`,
    `- 主动开话题 (proactiveEnabled): ${cur.proactiveEnabled ? '开' : '关'}`,
    `- 配置文件: ${snap.filePath || '未启用持久化'}`,
  ]
  if (snap.lastError) {
    lines.push(`- 最近加载告警: ${snap.lastError}`)
  }
  return lines.join('\n')
}

function helpReply() {
  return [
    '[主人私聊指令列表]',
    '/群列表 — 查看当前白名单、观察列表、兴趣列表与主动发言状态',
    '/群解禁 ID — 取消只观察（若未在白名单会自动加入）',
    '/群观察 ID — 设为只记不回（同 /群禁言）',
    '/群加入 ID — 加入白名单',
    '/群移除 ID — 移出白名单（同时清理观察/兴趣）',
    '/兴趣开 ID — 开启该群兴趣接话',
    '/兴趣关 ID — 关闭该群兴趣接话',
    '/主动发言 开|关 — 动态启停冷场主动开话题',
    '/重载配置 — 立即重新读取 runtime-config.json',
  ].join('\n')
}

function stripBrackets(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^[<《\[【(（]+|[>》\]】)）]+$/g, '')
    .trim()
}

/**
 * 解析并执行 QQ 主人私聊快捷指令。
 * 调用方须先校验：私聊且 senderUin 在 ownerUins 内。
 * 非已知指令返回 { handled: false }，交由正常对话链路处理。
 */
export function handleOwnerCommand(rawText, store) {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed.startsWith('/')) {
    return { handled: false }
  }
  const parts = trimmed.split(/\s+/)
  const cmd = parts[0].toLowerCase()
  const arg1 = parts[1] ? String(parts[1]).trim() : ''

  if (cmd === '/帮助' || cmd === '/help' || cmd === '/指令') {
    return { handled: true, ok: true, command: 'help', reply: helpReply() }
  }

  if (cmd === '/群列表' || cmd === '/状态') {
    return {
      handled: true,
      ok: true,
      command: 'status',
      reply: formatStatusReply(store.snapshot()),
    }
  }

  if (cmd === '/重载配置' || cmd === '/reload') {
    const res = store.loadSync({ force: true, source: 'manual' })
    if (!res.ok) {
      return {
        handled: true,
        ok: false,
        command: 'reload',
        reply: `重载失败（继续沿用旧配置）：${res.error}`,
      }
    }
    const tip = res.missing
      ? '当前尚未创建 runtime-config.json，继续使用默认配置。'
      : res.changed
        ? '配置已重载并立即生效！'
        : '配置无变化，已重新核验。'
    return {
      handled: true,
      ok: true,
      command: 'reload',
      reply: `${tip}\n${formatStatusReply(store.snapshot())}`,
    }
  }

  if (cmd === '/主动发言') {
    const val = arg1.toLowerCase()
    let target
    if (val === '开' || val === 'on' || val === 'true' || val === '1') {
      target = true
    } else if (val === '关' || val === 'off' || val === 'false' || val === '0') {
      target = false
    } else {
      return {
        handled: true,
        ok: false,
        command: 'proactive',
        reply: '用法：/主动发言 开 或 /主动发言 关',
      }
    }
    const res = store.updateAndSaveSync((draft) => {
      draft.proactiveEnabled = target
      return draft
    }, { source: 'command:proactive' })
    return {
      handled: true,
      ok: res.ok,
      command: 'proactive',
      reply: res.ok
        ? `已将主动开话题设为「${target ? '开' : '关'}」，立即生效并已保存。`
        : `设置失败：${res.error}`,
    }
  }

  const groupCmds = new Set([
    '/群解禁',
    '/解禁',
    '/群观察',
    '/群禁言',
    '/观察',
    '/禁言',
    '/群加入',
    '/加群',
    '/群移除',
    '/删群',
    '/兴趣开',
    '/兴趣关',
  ])
  if (!groupCmds.has(cmd)) {
    return { handled: false }
  }

  const cleanArg1 = stripBrackets(arg1)
  if (!GROUP_ID_RE.test(cleanArg1)) {
    return {
      handled: true,
      ok: false,
      command: cmd,
      reply: `ID 格式不正确（需 3-20 位纯数字，不要带空格），用法：${cmd} 3000000002`,
    }
  }

  const groupId = cleanArg1

  if (cmd === '/群解禁' || cmd === '/解禁') {
    let addedToAllow = false
    const res = store.updateAndSaveSync((draft) => {
      draft.observeGroups = draft.observeGroups.filter((g) => g !== groupId)
      if (Array.isArray(draft.allowGroups) && !draft.allowGroups.includes(groupId)) {
        draft.allowGroups.push(groupId)
        addedToAllow = true
      }
      return draft
    }, { source: 'command:unmute' })
    const note = addedToAllow ? '（已同步加入白名单）' : ''
    return {
      handled: true,
      ok: res.ok,
      command: 'unmute',
      reply: res.ok
        ? `已解禁群 ${groupId}${note}，立即生效并已保存。`
        : `操作失败：${res.error}`,
    }
  }

  if (cmd === '/群观察' || cmd === '/群禁言' || cmd === '/观察' || cmd === '/禁言') {
    let notAllowedWarn = false
    const res = store.updateAndSaveSync((draft) => {
      if (!draft.observeGroups.includes(groupId)) {
        draft.observeGroups.push(groupId)
      }
      if (Array.isArray(draft.allowGroups) && !draft.allowGroups.includes(groupId)) {
        notAllowedWarn = true
      }
      return draft
    }, { source: 'command:observe' })
    const warn = notAllowedWarn ? '\n注意：该群当前不在白名单（allowGroups）内，如需接收旁观记录可发 /群加入 ' + groupId : ''
    return {
      handled: true,
      ok: res.ok,
      command: 'observe',
      reply: res.ok
        ? `已将群 ${groupId} 设为只观察（只记不回），立即生效并已保存。${warn}`
        : `操作失败：${res.error}`,
    }
  }

  if (cmd === '/群加入' || cmd === '/加群') {
    let switchedFromNull = false
    const res = store.updateAndSaveSync((draft) => {
      if (draft.allowGroups === null) {
        switchedFromNull = true
        draft.allowGroups = [groupId]
      } else if (!draft.allowGroups.includes(groupId)) {
        draft.allowGroups.push(groupId)
      }
      return draft
    }, { source: 'command:allow_add' })
    const note = switchedFromNull
      ? '\n提示：原配置未限制白名单（null），已切换为仅允许白名单模式，可用 /群列表 确认。'
      : ''
    return {
      handled: true,
      ok: res.ok,
      command: 'allow_add',
      reply: res.ok
        ? `已将群 ${groupId} 加入白名单，立即生效并已保存。${note}`
        : `操作失败：${res.error}`,
    }
  }

  if (cmd === '/群移除' || cmd === '/删群') {
    const cur = store.getCurrent()
    if (cur.allowGroups === null) {
      return {
        handled: true,
        ok: false,
        command: 'allow_remove',
        reply: '当前未启用群白名单限制（allowGroups=null），无法移除单个群；如需设为仅观察请用 /群观察 ' + groupId,
      }
    }
    const res = store.updateAndSaveSync((draft) => {
      draft.allowGroups = draft.allowGroups.filter((g) => g !== groupId)
      draft.observeGroups = draft.observeGroups.filter((g) => g !== groupId)
      draft.interestTopicGroups = draft.interestTopicGroups.filter((g) => g !== groupId)
      return draft
    }, { source: 'command:allow_remove' })
    return {
      handled: true,
      ok: res.ok,
      command: 'allow_remove',
      reply: res.ok
        ? `已将群 ${groupId} 移出白名单（并清理观察/兴趣列表），立即生效并已保存。`
        : `操作失败：${res.error}`,
    }
  }

  if (cmd === '/兴趣开') {
    const res = store.updateAndSaveSync((draft) => {
      if (!draft.interestTopicGroups.includes(groupId)) {
        draft.interestTopicGroups.push(groupId)
      }
      return draft
    }, { source: 'command:interest_on' })
    return {
      handled: true,
      ok: res.ok,
      command: 'interest_on',
      reply: res.ok
        ? `已为群 ${groupId} 开启兴趣接话，立即生效并已保存。`
        : `操作失败：${res.error}`,
    }
  }

  if (cmd === '/兴趣关') {
    const res = store.updateAndSaveSync((draft) => {
      draft.interestTopicGroups = draft.interestTopicGroups.filter((g) => g !== groupId)
      return draft
    }, { source: 'command:interest_off' })
    return {
      handled: true,
      ok: res.ok,
      command: 'interest_off',
      reply: res.ok
        ? `已关闭群 ${groupId} 的兴趣接话，立即生效并已保存。`
        : `操作失败：${res.error}`,
    }
  }

  return { handled: false }
}
