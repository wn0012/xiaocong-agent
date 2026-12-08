// LifeRunner 常驻宿主：单实例 PID 锁 + 串行写队列 + 连续心跳调度 + 127.0.0.1 HTTP IPC。

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import {
  assertTime,
  commit,
  materialize,
  readSnapshot,
} from '../../xiaocong-state/index.js'
import { formatLocalTime } from './clock-text.mjs'
import {
  appendEmotionTrace,
  deriveMoodView,
  evaluateInteraction,
  filterActiveTraces,
  readEmotionTraces,
  relationWeightFor,
} from './emotion-trace.mjs'
import { appendSampleLog, rotateEventsIfNeeded } from './logger.mjs'
import { renderStateSummary } from './projection.mjs'
import { BASE_INTERVAL_MS, computeChangeRatePerHour, nextIntervalMs } from './scheduler.mjs'
import {
  AutonomyEngine,
  DEFAULT_DECISION_MAX_MS,
  DEFAULT_DECISION_MIN_MS,
  DEFAULT_EXTERNAL_COOLDOWN_MS,
  pruneExpiredBackground,
  readActivity,
  readInterests,
  readRecentActions,
} from './autonomy.mjs'
import { describeThought, isThoughtVisibleInScope, normalizeVisibility, readThoughts } from './thoughts.mjs'
import { buildTopicSignals, normalizeScope } from './topic-signals.mjs'
import { createMemoryBridge } from './memory-bridge.mjs'
import {
  consolidateSelfNotes,
  readSelfNotes,
  runMemoryMaintenance,
  selectSelfBroadcast,
} from './memory-lifecycle.mjs'
import {
  allowOwnerPrivilegeFor,
  findPersonByIdentity,
  listPeopleSummary,
  privacyScopeFor,
  readSocialRelations,
  recordPersonInteraction,
  renderPersonContext,
  upsertPerson,
  writeSocialRelations,
} from './social-relations.mjs'

const MAX_EVENT_BODY_BYTES = 64 * 1024
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const ALLOWED_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    if (err && err.code === 'EPERM') return true
    return false
  }
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  })
  res.end(body)
}

function ensureAllowedRemote(req, res) {
  const remoteAddr = req.socket?.remoteAddress
  if (remoteAddr && !ALLOWED_REMOTE_ADDRS.has(remoteAddr)) {
    sendJson(res, 403, { ok: false, error: 'forbidden' })
    return false
  }
  return true
}

function readJsonBody(req, maxBytes = MAX_EVENT_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error(`Payload exceeds ${maxBytes} bytes`)
      err.statusCode = 413
      req.resume()
      reject(err)
      return
    }

    const chunks = []
    let total = 0
    let done = false

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        done = true
        const err = new Error(`Payload exceeds ${maxBytes} bytes`)
        err.statusCode = 413
        req.destroy()
        reject(err)
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        const err = new Error('Empty JSON body')
        err.statusCode = 400
        reject(err)
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        const err = new Error('Invalid JSON body')
        err.statusCode = 400
        reject(err)
      }
    })

    req.on('error', (err) => {
      if (done) return
      done = true
      reject(err)
    })
  })
}

export class LifeRunner {
  constructor({
    stateDir,
    logDir,
    host = '127.0.0.1',
    port = 3090,
    clock = () => Date.now(),
    disableLock = false,
    loggerOptions = {},
    autonomyEnabled = false,
    decisionIntervalMs = null,
    decisionIntervalMinMs = DEFAULT_DECISION_MIN_MS,
    decisionIntervalMaxMs = DEFAULT_DECISION_MAX_MS,
    externalCooldownMs = DEFAULT_EXTERNAL_COOLDOWN_MS,
    decider = null,
    memoryModulePath = '',
    memoryDbPath = '',
    memoryBridge = null,
    memoryMaintenanceOptions = {},
  } = {}) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) {
      throw new TypeError('stateDir 必须是非空路径字符串')
    }
    if (typeof logDir !== 'string' || !logDir.trim()) {
      throw new TypeError('logDir 必须是非空路径字符串')
    }
    if (!ALLOWED_LOCAL_HOSTS.has(host)) {
      throw new RangeError(`LifeRunner 仅允许绑定本地回环地址，收到 host=${host}`)
    }
    if (typeof clock !== 'function') {
      throw new TypeError('clock 必须是函数')
    }

    this.stateDir = path.resolve(stateDir)
    this.logDir = path.resolve(logDir)
    this.host = host
    this.port = Number(port)
    this.clock = clock
    this.disableLock = Boolean(disableLock)
    this.loggerOptions = loggerOptions

    this.lockPath = path.join(this.stateDir, '.runner.lock')
    this._lockAcquired = false
    this._writeQueue = Promise.resolve()
    this._currentIntervalMs = BASE_INTERVAL_MS
    this._lastTickAt = null
    this._prevState = null
    this._timer = null
    this._server = null
    this._running = false
    this.autonomyEnabled = Boolean(autonomyEnabled)
    this.memoryModulePath = typeof memoryModulePath === 'string' ? memoryModulePath.trim() : ''
    this.memoryDbPath = typeof memoryDbPath === 'string' ? memoryDbPath.trim() : ''
    this.memoryMaintenanceOptions = memoryMaintenanceOptions && typeof memoryMaintenanceOptions === 'object'
      ? { ...memoryMaintenanceOptions }
      : {}
    this._memoryBridge = memoryBridge ?? createMemoryBridge({
      memoryModulePath: this.memoryModulePath,
      memoryDbPath: this.memoryDbPath,
    })
    this._autonomy = new AutonomyEngine({
      stateDir: this.stateDir,
      logDir: this.logDir,
      decisionIntervalMs,
      decisionIntervalMinMs,
      decisionIntervalMaxMs,
      externalCooldownMs,
      decider,
      commitFn: commit,
      memoryBridge: this._memoryBridge,
    })
  }

  _enqueueWrite(fn) {
    const run = this._writeQueue.then(fn, fn)
    this._writeQueue = run.catch(() => {})
    return run
  }

  acquireLock() {
    if (this.disableLock || this._lockAcquired) return
    fs.mkdirSync(this.stateDir, { recursive: true })

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx')
        try {
          const payload = JSON.stringify({
            pid: process.pid,
            startedAt: this.clock(),
          })
          fs.writeFileSync(fd, `${payload}\n`, 'utf8')
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        this._lockAcquired = true
        return
      } catch (err) {
        if (!err || err.code !== 'EEXIST') throw err

        let existingPid = null
        try {
          const raw = fs.readFileSync(this.lockPath, 'utf8')
          const parsed = JSON.parse(raw)
          existingPid = Number(parsed?.pid)
        } catch {
          existingPid = null
        }

        if (isPidAlive(existingPid)) {
          const lockErr = new Error(`LifeRunner 已在运行中 (pid=${existingPid}, lock=${this.lockPath})`)
          lockErr.code = 'RUNNER_ALREADY_RUNNING'
          lockErr.pid = existingPid
          throw lockErr
        }

        // Stale lock：原进程已退出，清理后重试抢锁。
        try {
          fs.unlinkSync(this.lockPath)
        } catch (unlinkErr) {
          if (unlinkErr && unlinkErr.code !== 'ENOENT') throw unlinkErr
        }
      }
    }

    throw new Error(`无法获取单实例锁: ${this.lockPath}`)
  }

  releaseLock() {
    if (this.disableLock || !this._lockAcquired) return
    try {
      const raw = fs.readFileSync(this.lockPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (Number(parsed?.pid) === process.pid) {
        fs.unlinkSync(this.lockPath)
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        // 忽略清理阶段的解析异常，避免掩盖主流程退出。
      }
    } finally {
      this._lockAcquired = false
    }
  }

  /**
   * 执行一次心跳物化：调用 xiaocong-state materialize、计算变化速率与下次间隔、
   * 追加采样日志、按需归档旧事件。若启用 autonomyEnabled，则在末尾执行自主循环 step(now)。
   */
  tick(now = this.clock()) {
    return this._enqueueWrite(async () => {
      const nowMs = assertTime(now, 'now')
      const prevSnap = readSnapshot(this.stateDir)
      const prevState = prevSnap.anchor ? prevSnap.anchor.state : null

      const res = materialize(this.stateDir, nowMs)
      const elapsedMs = prevState ? Math.max(0, nowMs - prevState.lastTickAt) : 0
      const ratePerHour = computeChangeRatePerHour(prevState, res.state, elapsedMs)
      const nextInterval = nextIntervalMs({
        prevState,
        nextState: res.state,
        elapsedMs,
        prevIntervalMs: this._currentIntervalMs,
      })

      this._currentIntervalMs = nextInterval
      this._lastTickAt = res.state.lastTickAt
      if (prevState) {
        this._prevState = { ...prevState }
      }

      const sample = appendSampleLog(this.logDir, {
        at: nowMs,
        localTime: formatLocalTime(nowMs).label,
        state: res.state,
        elapsedMs,
        ratePerHour,
        nextIntervalMs: nextInterval,
        applied: res.applied,
        deferred: res.deferred,
        warningCount: res.warnings.length,
      })

      const rotation = rotateEventsIfNeeded(this.stateDir, {
        ...this.loggerOptions,
        now: nowMs,
      })

      let autonomy = null
      let finalState = res.state
      if (this.autonomyEnabled) {
        autonomy = await this._autonomy.step({
          state: res.state,
          prevState,
          now: nowMs,
        })
        if (autonomy?.state) {
          finalState = autonomy.state
          this._lastTickAt = finalState.lastTickAt
        }
      }

      let maintenance = null
      try {
        maintenance = runMemoryMaintenance({
          memoryDbPath: this.memoryDbPath,
          stateDir: this.stateDir,
          now: nowMs,
          ...this.memoryMaintenanceOptions,
        })
      } catch {
        maintenance = null
      }

      let selfConsolidation = null
      try {
        selfConsolidation = consolidateSelfNotes({
          stateDir: this.stateDir,
          recentActions: readRecentActions(this.logDir, 50),
          interests: readInterests(this.stateDir),
          memoryDbPath: this.memoryDbPath,
          now: nowMs,
          ...(this.memoryMaintenanceOptions.minIntervalMs !== undefined
            ? { minIntervalMs: this.memoryMaintenanceOptions.minIntervalMs }
            : {}),
        })
      } catch {
        selfConsolidation = null
      }

      return {
        ...res,
        state: finalState,
        elapsedMs,
        ratePerHour,
        nextIntervalMs: nextInterval,
        sampleFile: sample.filePath,
        rotation,
        ...(autonomy ? { autonomy } : {}),
        ...(maintenance ? { maintenance } : {}),
        ...(selfConsolidation ? { selfConsolidation } : {}),
      }
    })
  }

  /**
   * 串行事件写入唯一通道：走 xiaocong-state commit（先落盘事件，再合并写快照）。
   */
  ingestEvents(events, now = this.clock()) {
    const list = Array.isArray(events) ? events : [events]
    if (list.length === 0) {
      throw new TypeError('events 不能为空')
    }
    for (let i = 0; i < list.length; i += 1) {
      const ev = list[i]
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
        throw new TypeError(`events[${i}] 必须是对象`)
      }
      if (typeof ev.type !== 'string' || !ev.type.trim()) {
        throw new TypeError(`events[${i}].type 必须是非空字符串`)
      }
    }

    return this._enqueueWrite(() => {
      const nowMs = assertTime(now, 'now')
      const prevSnap = readSnapshot(this.stateDir)
      const prevState = prevSnap.anchor ? prevSnap.anchor.state : null

      const needsSocialLookup = list.some(
        (ev) =>
          ev.relationWeight === undefined &&
          typeof ev.channel === 'string' &&
          ev.channel.trim() &&
          ev.externalId !== undefined &&
          ev.externalId !== null &&
          String(ev.externalId).trim() !== '',
      )
      const socialStore = needsSocialLookup ? readSocialRelations(this.stateDir) : null

      const evaluatedMeta = []
      const normalized = list.map((ev) => {
        const at = ev.at !== undefined ? assertTime(ev.at, 'event.at') : nowMs
        let autoRelationWeight = ev.relationWeight
        if (
          autoRelationWeight === undefined &&
          socialStore &&
          typeof ev.channel === 'string' &&
          ev.channel.trim() &&
          ev.externalId !== undefined &&
          ev.externalId !== null &&
          String(ev.externalId).trim() !== ''
        ) {
          const person = findPersonByIdentity(socialStore, {
            channel: ev.channel,
            externalId: ev.externalId,
          })
          if (person) {
            const isOwner = allowOwnerPrivilegeFor(person, {
              channel: ev.channel,
              trustLevel: ev.trustLevel,
            })
            const tier = person.role === 'owner' && !isOwner ? 'stranger' : person.role
            autoRelationWeight = relationWeightFor({ tier, isOwner, score: person.score })
          } else {
            autoRelationWeight = relationWeightFor({ tier: 'stranger' })
          }
        }

        const hasInteractionEval = (
          ev.goalEffect !== undefined ||
          autoRelationWeight !== undefined ||
          ev.actor !== undefined ||
          ev.reason !== undefined ||
          ev.tone !== undefined ||
          ev.control !== undefined ||
          ev.intensity !== undefined
        )
        if (!hasInteractionEval) {
          return {
            ...ev,
            type: ev.type.trim(),
            at,
          }
        }
        const evaluated = evaluateInteraction({
          ...ev,
          ...(autoRelationWeight !== undefined ? { relationWeight: autoRelationWeight } : {}),
          type: ev.type.trim(),
          at,
        })
        evaluatedMeta.push({ at, meta: evaluated.meta })
        return evaluated
      })

      const res = commit(this.stateDir, { events: normalized, now: nowMs })
      const elapsedMs = prevState ? Math.max(0, nowMs - prevState.lastTickAt) : 0
      const ratePerHour = computeChangeRatePerHour(prevState, res.state, elapsedMs)
      const nextInterval = nextIntervalMs({
        prevState,
        nextState: res.state,
        elapsedMs,
        prevIntervalMs: this._currentIntervalMs,
      })

      const baseP = prevState ? prevState.P : 0
      const baseA = prevState ? prevState.A : 0.3
      const baseD = prevState ? prevState.D : 0.5
      const deltaP = res.state.P - baseP
      const deltaA = res.state.A - baseA
      const deltaD = res.state.D - baseD

      if (evaluatedMeta.length > 0) {
        const primary = evaluatedMeta[evaluatedMeta.length - 1]
        appendEmotionTrace(
          this.stateDir,
          {
            at: primary.at,
            actor: primary.meta.actor,
            reason: primary.meta.reason,
            tone: primary.meta.tone,
            relationWeight: primary.meta.relationWeight,
            deltaP,
            deltaA,
            deltaD,
          },
          nowMs,
        )

        appendSampleLog(this.logDir, {
          kind: 'event',
          at: nowMs,
          localTime: formatLocalTime(nowMs).label,
          state: res.state,
          elapsedMs,
          ratePerHour,
          nextIntervalMs: nextInterval,
          deltaP: Number(deltaP.toFixed(4)),
          deltaA: Number(deltaA.toFixed(4)),
          deltaD: Number(deltaD.toFixed(4)),
          emotionActor: primary.meta.actor,
          emotionReason: primary.meta.reason,
          emotionTone: primary.meta.tone,
          relationWeight: primary.meta.relationWeight,
        })
      }

      this._currentIntervalMs = nextInterval
      this._lastTickAt = res.state.lastTickAt
      if (prevState) {
        this._prevState = { ...prevState }
      }

      if (this.autonomyEnabled) {
        const externalEvents = list.filter((ev) => {
          const t = typeof ev?.type === 'string' ? ev.type.trim() : ''
          return t === 'spoken_to' || t === 'interrupted'
        })
        if (externalEvents.length > 0) {
          const allWhaleCommunity = externalEvents.every(
            (ev) => String(ev?.actor ?? '').trim() === 'whale-community',
          )
          if (allWhaleCommunity) {
            this._autonomy.recordExternalEvent(nowMs)
          } else {
            this._autonomy.suspendForegroundForChat(nowMs, { reason: 'chat_interrupt' })
          }
        }
      }

      return {
        ...res,
        deltaP,
        deltaA,
        deltaD,
        mood: deriveMoodView(res.state),
        ratePerHour,
        nextIntervalMs: nextInterval,
      }
    })
  }

  /**
   * 受控触发一次自主决策（支持 force: true）。
   */
  decideNow({ force = false, now = this.clock() } = {}) {
    return this._enqueueWrite(async () => {
      const nowMs = assertTime(now, 'now')
      const prevSnap = readSnapshot(this.stateDir)
      const prevState = prevSnap.anchor ? prevSnap.anchor.state : null
      const res = materialize(this.stateDir, nowMs)
      const result = await this._autonomy.step({
        state: res.state,
        prevState,
        now: nowMs,
        force: Boolean(force),
      })
      if (result?.state) {
        this._lastTickAt = result.state.lastTickAt
      }
      return result
    })
  }

  _scheduleNextTick() {
    if (!this._running) return
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
    const delay = this._currentIntervalMs
    this._timer = setTimeout(async () => {
      this._timer = null
      if (!this._running) return
      try {
        await this.tick()
      } catch {
        // 调度循环不因单次 tick 异常中断，继续按当前间隔预约下一拍。
      } finally {
        this._scheduleNextTick()
      }
    }, delay)
  }

  async _handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${this.host}`)
    const method = (req.method || 'GET').toUpperCase()

    if (method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        pid: process.pid,
        host: this.host,
        port: this.port,
        intervalMs: this._currentIntervalMs,
        lastTickAt: this._lastTickAt,
        stateDir: this.stateDir,
      })
      return
    }

    if (method === 'GET' && url.pathname === '/state') {
      const snap = readSnapshot(this.stateDir)
      const state = snap.anchor ? snap.anchor.state : null
      const nowMs = this.clock()
      const traces = filterActiveTraces(readEmotionTraces(this.stateDir), nowMs)
      sendJson(res, 200, {
        ok: true,
        source: snap.source,
        state,
        mood: deriveMoodView(state),
        traces,
        warnings: snap.warnings,
      })
      return
    }

    if (method === 'GET' && url.pathname === '/state/summary') {
      const snap = readSnapshot(this.stateDir)
      if (!snap.anchor) {
        sendJson(res, 404, { ok: false, error: 'state not initialized' })
        return
      }
      const nowMs = this.clock()
      const traces = readEmotionTraces(this.stateDir)
      const act = readActivity(this.stateDir)
      pruneExpiredBackground(act, nowMs)
      const summary = renderStateSummary(snap.anchor.state, nowMs, {
        prevState: this._prevState,
        traces,
        backgroundActivity: act.backgroundActivity,
      })
      sendJson(res, 200, { ok: true, summary })
      return
    }

    if (method === 'GET' && url.pathname === '/life/status') {
      const nowMs = this.clock()
      const act = readActivity(this.stateDir)
      pruneExpiredBackground(act, nowMs)
      const activityView = {
        status: act.status,
        actionType: act.actionType,
        title: act.title,
        expectation: act.expectation,
        startedAt: act.startedAt,
        plannedEndAt: act.plannedEndAt,
        wakeAlarmAt: act.wakeAlarmAt,
        lastDecisionAt: act.lastDecisionAt,
        lastExternalEventAt: act.lastExternalEventAt,
      }
      const thoughtStore = readThoughts(this.stateDir)
      const activeThoughts = thoughtStore.active.map((t) => describeThought(t, nowMs))
      const rawActions = readRecentActions(this.logDir, 50)
      const emptyActionCount = rawActions.filter((a) => a.action === 'nothing' || a.kind === 'empty_action').length
      const recentActions = rawActions.slice(-5).map((a) => ({
        at: a.at,
        localTime: a.localTime,
        kind: a.kind,
        action: a.action,
        title: a.title || null,
        reason: a.reason || null,
        expectation: a.expectation || null,
        warning: a.warning || null,
      }))
      const interestsData = readInterests(this.stateDir)
      const interests = Object.entries(interestsData.scores || {}).map(([name, info]) => ({
        name,
        score: info?.score ?? 0.5,
        count: info?.count ?? 0,
      }))
      const socialStore = readSocialRelations(this.stateDir)
      const socialRelationCount = Object.keys(socialStore.people || {}).length

      sendJson(res, 200, {
        ok: true,
        autonomyEnabled: this.autonomyEnabled,
        isSleeping: act.status === 'sleeping',
        activity: activityView,
        foregroundActivity: activityView,
        suspendedForeground: act.suspendedForeground,
        backgroundActivity: act.backgroundActivity,
        activeThoughts,
        closedThoughtCount: thoughtStore.closed.length,
        socialRelationCount,
        recentActions,
        interests,
        emptyActionStats: {
          recentTotal: rawActions.length,
          emptyCount: emptyActionCount,
        },
      })
      return
    }

    if (method === 'GET' && url.pathname === '/life/relations') {
      if (!ensureAllowedRemote(req, res)) return
      const store = readSocialRelations(this.stateDir)
      const people = listPeopleSummary(store)
      sendJson(res, 200, {
        ok: true,
        count: people.length,
        people,
      })
      return
    }

    if (method === 'GET' && url.pathname === '/life/person') {
      if (!ensureAllowedRemote(req, res)) return
      const channel = url.searchParams.get('channel') || ''
      const externalId = url.searchParams.get('externalId') || ''
      const displayName = url.searchParams.get('displayName') || ''
      const chatType = url.searchParams.get('chatType') || ''
      const chatId = url.searchParams.get('chatId') || ''
      const trustLevel = url.searchParams.get('trustLevel') || undefined

      const store = readSocialRelations(this.stateDir)
      const person = findPersonByIdentity(store, { channel, externalId, displayName })
      const effectiveChannel = channel || person?.channel || ''

      sendJson(res, 200, {
        ok: true,
        found: Boolean(person),
        person,
        context: renderPersonContext(person, { channel: effectiveChannel, displayName }),
        privacyScope: privacyScopeFor(person, {
          channel: effectiveChannel,
          chatType,
          chatId,
          trustLevel,
        }),
        allowOwnerPrivilege: allowOwnerPrivilegeFor(person, {
          channel: effectiveChannel,
          trustLevel,
        }),
      })
      return
    }

    if (method === 'POST' && url.pathname === '/life/person/upsert') {
      if (!ensureAllowedRemote(req, res)) return
      let body
      try {
        body = await readJsonBody(req, MAX_EVENT_BODY_BYTES)
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Bad request' })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'Body must be a JSON object' })
        return
      }
      const nowMs = body.now !== undefined ? Number(body.now) : this.clock()
      try {
        const result = await this._enqueueWrite(() => {
          const ts = Number.isFinite(nowMs) ? nowMs : this.clock()
          const store = readSocialRelations(this.stateDir)
          const person = upsertPerson(store, body, ts)
          writeSocialRelations(this.stateDir, store)
          return {
            person,
            context: renderPersonContext(person, {
              channel: person.channel,
              displayName: person.displayName,
            }),
            privacyScope: privacyScopeFor(person, { channel: person.channel }),
            allowOwnerPrivilege: allowOwnerPrivilegeFor(person, { channel: person.channel }),
          }
        })
        sendJson(res, 200, { ok: true, ...result })
      } catch (err) {
        const isValidation = err instanceof TypeError || err instanceof RangeError
        sendJson(res, isValidation ? 400 : 500, {
          ok: false,
          error: err?.message || 'Internal error',
        })
      }
      return
    }

    if (method === 'POST' && url.pathname === '/life/person/interact') {
      if (!ensureAllowedRemote(req, res)) return
      let body
      try {
        body = await readJsonBody(req, MAX_EVENT_BODY_BYTES)
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Bad request' })
        return
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: 'Body must be a JSON object' })
        return
      }
      const nowMs = body.now !== undefined ? Number(body.now) : this.clock()
      try {
        const result = await this._enqueueWrite(() => {
          const ts = Number.isFinite(nowMs) ? nowMs : this.clock()
          const store = readSocialRelations(this.stateDir)
          const person = recordPersonInteraction(store, body, ts)
          writeSocialRelations(this.stateDir, store)
          return {
            person,
            context: renderPersonContext(person, {
              channel: person.channel,
              displayName: person.displayName,
            }),
            privacyScope: privacyScopeFor(person, {
              channel: person.channel,
              chatType: body.chatType,
              chatId: body.chatId,
            }),
            allowOwnerPrivilege: allowOwnerPrivilegeFor(person, { channel: person.channel }),
          }
        })
        sendJson(res, 200, { ok: true, ...result })
      } catch (err) {
        const isValidation = err instanceof TypeError || err instanceof RangeError
        sendJson(res, isValidation ? 400 : 500, {
          ok: false,
          error: err?.message || 'Internal error',
        })
      }
      return
    }

    if (method === 'GET' && url.pathname === '/life/context') {
      const remoteAddr = req.socket?.remoteAddress
      if (remoteAddr && !ALLOWED_REMOTE_ADDRS.has(remoteAddr)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const nowMs = this.clock()
      const topic = url.searchParams.get('topic') || ''
      const rawScope = url.searchParams.get('scope') || ''
      const hasScope = rawScope.trim() !== ''
      const scoped = hasScope ? normalizeScope(rawScope) : ''
      const snap = readSnapshot(this.stateDir)
      const state = snap.anchor ? snap.anchor.state : null
      const moodView = deriveMoodView(state)

      const thoughtStore = readThoughts(this.stateDir)
      const candidateThoughts = hasScope
        ? thoughtStore.active.filter((t) => isThoughtVisibleInScope(t, scoped))
        : thoughtStore.active
      const sortedThoughts = [...candidateThoughts].sort((a, b) => {
        if (Boolean(b.wantsToSpeak) !== Boolean(a.wantsToSpeak)) {
          return Number(Boolean(b.wantsToSpeak)) - Number(Boolean(a.wantsToSpeak))
        }
        if (Number(b.strength ?? 0) !== Number(a.strength ?? 0)) {
          return Number(b.strength ?? 0) - Number(a.strength ?? 0)
        }
        return Number(a.bornAt ?? 0) - Number(b.bornAt ?? 0)
      })
      const thoughts = sortedThoughts.slice(0, 2).map((t) => {
        const rendered = describeThought(t, nowMs)
        const item = {
          id: rendered.id,
          content: rendered.content,
          summary: rendered.summary,
          wantsToSpeak: rendered.wantsToSpeak,
          phase: rendered.phase,
          temporalPhrase: rendered.temporalPhrase,
        }
        if (hasScope) {
          item.visibility = rendered.visibility ?? normalizeVisibility(t.visibility, t.source)
        }
        return item
      })

      const selfNotes = readSelfNotes(this.stateDir)
      const selfHints = selectSelfBroadcast(
        selfNotes,
        { topic, moodBand: moodView?.moodBand || 'calm' },
        3,
      )

      sendJson(res, 200, {
        ok: true,
        thoughts,
        selfHints,
      })
      return
    }

    if (method === 'GET' && url.pathname === '/life/topic-signals') {
      const remoteAddr = req.socket?.remoteAddress
      if (remoteAddr && !ALLOWED_REMOTE_ADDRS.has(remoteAddr)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      const scope = normalizeScope(url.searchParams.get('scope') || '')
      const payload = buildTopicSignals({
        stateDir: this.stateDir,
        memoryDbPath: this.memoryDbPath,
        scope,
        now: this.clock(),
      })
      sendJson(res, 200, payload)
      return
    }

    if (method === 'POST' && url.pathname === '/life/decide') {
      let body = {}
      try {
        body = await readJsonBody(req, MAX_EVENT_BODY_BYTES)
      } catch (err) {
        if (err?.message !== 'Empty JSON body') {
          sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Bad request' })
          return
        }
      }
      const force = Boolean(body?.force)
      const now = body?.now !== undefined ? body.now : this.clock()
      try {
        const result = await this.decideNow({ force, now })
        sendJson(res, 200, {
          ok: true,
          triggered: result.triggered,
          reason: result.reason,
          decision: result.decision || null,
          warning: result.warning || null,
          activity: {
            status: result.activity.status,
            actionType: result.activity.actionType,
            title: result.activity.title,
            startedAt: result.activity.startedAt,
            plannedEndAt: result.activity.plannedEndAt,
            wakeAlarmAt: result.activity.wakeAlarmAt,
          },
        })
      } catch (err) {
        const isValidation = err instanceof TypeError || err instanceof RangeError
        sendJson(res, isValidation ? 400 : 500, {
          ok: false,
          error: err?.message || 'Internal error',
        })
      }
      return
    }

    if (method === 'POST' && url.pathname === '/life/background') {
      const remoteAddr = req.socket?.remoteAddress
      if (remoteAddr && !ALLOWED_REMOTE_ADDRS.has(remoteAddr)) {
        sendJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      let body = null
      try {
        body = await readJsonBody(req, MAX_EVENT_BODY_BYTES)
      } catch (err) {
        if (err?.message !== 'Empty JSON body') {
          sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Bad request' })
          return
        }
      }
      const nowMs = body && typeof body === 'object' && body.now !== undefined ? Number(body.now) : this.clock()
      const result = this._autonomy.setBackgroundActivity(body, Number.isFinite(nowMs) ? nowMs : this.clock())
      sendJson(res, result.ok ? 200 : 409, result)
      return
    }

    if (method === 'POST' && url.pathname === '/events') {
      let body
      try {
        body = await readJsonBody(req, MAX_EVENT_BODY_BYTES)
      } catch (err) {
        sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || 'Bad request' })
        return
      }

      if (!body || typeof body !== 'object') {
        sendJson(res, 400, { ok: false, error: 'Body must be a JSON object' })
        return
      }

      const events = Array.isArray(body) ? body : body.events !== undefined ? body.events : [body]
      const now = !Array.isArray(body) && body.now !== undefined ? body.now : this.clock()

      try {
        const result = await this.ingestEvents(events, now)
        sendJson(res, 200, {
          ok: true,
          appended: result.appended,
          state: result.state,
          nextIntervalMs: result.nextIntervalMs,
        })
      } catch (err) {
        const isValidation = err instanceof TypeError || err instanceof RangeError
        sendJson(res, isValidation ? 400 : 500, {
          ok: false,
          error: err?.message || 'Internal error',
        })
      }
      return
    }

    sendJson(res, 404, { ok: false, error: 'Not found' })
  }

  async start() {
    if (this._running) return { host: this.host, port: this.port }
    this.acquireLock()

    try {
      this._server = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          if (!res.headersSent) {
            sendJson(res, 500, { ok: false, error: err?.message || 'Internal error' })
          }
        })
      })

      await new Promise((resolve, reject) => {
        const onError = (err) => {
          this._server?.off('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          this._server?.off('error', onError)
          resolve()
        }
        this._server.once('error', onError)
        this._server.once('listening', onListening)
        this._server.listen(this.port, this.host)
      })

      const addr = this._server.address()
      if (addr && typeof addr === 'object') {
        this.port = addr.port
      }

      this._running = true
      await this.tick()
      this._scheduleNextTick()
      return { host: this.host, port: this.port }
    } catch (err) {
      this._running = false
      if (this._timer) {
        clearTimeout(this._timer)
        this._timer = null
      }
      if (this._server) {
        await new Promise((resolve) => this._server.close(() => resolve()))
        this._server = null
      }
      this.releaseLock()
      throw err
    }
  }

  async stop() {
    this._running = false
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
    if (this._server) {
      const srv = this._server
      this._server = null
      await new Promise((resolve) => srv.close(() => resolve()))
    }
    await this._writeQueue.catch(() => {})
    this.releaseLock()
  }
}
