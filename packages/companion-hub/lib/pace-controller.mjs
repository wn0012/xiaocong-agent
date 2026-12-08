export class PaceController {
  constructor({
    cooldownMs = 45_000,
    minChangeScore = 0.25,
    maxFrameAgeMs = 15_000,
    autoCommentEnabled = true,
    clock = Date.now,
  } = {}) {
    this.cooldownMs = cooldownMs
    this.minChangeScore = minChangeScore
    this.maxFrameAgeMs = maxFrameAgeMs
    this.autoCommentEnabled = autoCommentEnabled
    this.clock = clock
    this.paused = false
    this.masked = false
    this.mode = 'plan_a'
    this.latestFrame = null
    this.lastAutoCommentAt = 0
  }

  setMode({ mode, paused } = {}) {
    if (mode === 'plan_a' || mode === 'plan_b') this.mode = mode
    if (typeof paused === 'boolean') this.paused = paused
    return this.snapshot()
  }

  setConfig({ autoCommentEnabled, cooldownMs, minChangeScore } = {}) {
    if (typeof autoCommentEnabled === 'boolean') this.autoCommentEnabled = autoCommentEnabled
    if (Number.isFinite(Number(cooldownMs))) {
      this.cooldownMs = Math.min(180_000, Math.max(15_000, Number(cooldownMs)))
    }
    if (Number.isFinite(Number(minChangeScore))) {
      this.minChangeScore = Math.min(1, Math.max(0.05, Number(minChangeScore)))
    }
    return this.snapshot()
  }

  ingestFrame(frame = {}) {
    if (frame.masked === true) {
      this.masked = true
      this.latestFrame = null
      return { accepted: false, triggerAutoComment: false, reason: 'masked' }
    }
    const data = String(frame.data ?? '')
    if (!data) {
      return { accepted: false, triggerAutoComment: false, reason: 'empty_frame' }
    }
    this.masked = false
    const now = this.clock()
    const changeScore = Number(frame.changeScore ?? 0)
    this.latestFrame = {
      data,
      mediaType: String(frame.mediaType || 'image/jpeg'),
      width: Number(frame.width) || null,
      height: Number(frame.height) || null,
      appTitle: String(frame.appTitle ?? ''),
      changeScore: Number.isFinite(changeScore) ? changeScore : 0,
      receivedAt: now,
    }
    if (this.paused) {
      return { accepted: true, triggerAutoComment: false, reason: 'paused' }
    }
    if (!this.autoCommentEnabled) {
      return { accepted: true, triggerAutoComment: false, reason: 'auto_comment_disabled' }
    }
    const cooled = now - this.lastAutoCommentAt >= this.cooldownMs
    const bigChange = this.latestFrame.changeScore >= this.minChangeScore
    const triggerAutoComment = Boolean(frame.allowAutoComment !== false && cooled && bigChange)
    return {
      accepted: true,
      triggerAutoComment,
      reason: triggerAutoComment ? 'auto_comment' : bigChange ? 'cooldown' : 'cached_only',
    }
  }

  getAttachableFrame() {
    if (this.paused || this.masked || !this.latestFrame) return null
    if (this.clock() - this.latestFrame.receivedAt > this.maxFrameAgeMs) return null
    return { ...this.latestFrame }
  }

  canAcceptUtterance() {
    if (this.paused) return { ok: false, reason: 'paused' }
    return { ok: true }
  }

  markAutoComment(now = this.clock()) {
    this.lastAutoCommentAt = now
  }

  snapshot() {
    return {
      mode: this.mode,
      paused: this.paused,
      masked: this.masked,
      autoCommentEnabled: this.autoCommentEnabled,
      cooldownMs: this.cooldownMs,
      minChangeScore: this.minChangeScore,
      hasLatestFrame: Boolean(this.latestFrame),
      latestFrameAgeMs: this.latestFrame ? Math.max(0, this.clock() - this.latestFrame.receivedAt) : null,
      lastAutoCommentAt: this.lastAutoCommentAt || null,
    }
  }
}
