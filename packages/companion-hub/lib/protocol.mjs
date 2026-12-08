export const PROTOCOL_VERSION = 1

const VALID_TYPES = new Set([
  'hello',
  'ping',
  'screen.frame',
  'voice.utterance',
  'voice.audio',
  'voice.barge_in',
  'watch.subscribe',
  'watch.unsubscribe',
  'mode.switch',
  'pace.config',
  'session.archive',
  'live.start',
  'live.stop',
  'live.audio',
  'live.frame',
])

export function parseClientMessage(raw) {
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '')
    const msg = JSON.parse(text)
    if (!msg || typeof msg !== 'object') return { ok: false, error: 'not_an_object' }
    const type = String(msg.type ?? '').trim()
    if (!VALID_TYPES.has(type)) return { ok: false, error: `unsupported_type:${type}` }
    const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {}
    return {
      ok: true,
      v: Number(msg.v) || PROTOCOL_VERSION,
      id: msg.id ? String(msg.id) : null,
      type,
      ts: Number(msg.ts) || Date.now(),
      payload,
    }
  } catch (err) {
    return { ok: false, error: `invalid_json:${err?.message ?? err}` }
  }
}

export function makeServerMessage(type, payload = {}, extra = {}) {
  return {
    v: PROTOCOL_VERSION,
    type,
    ts: Date.now(),
    ...extra,
    payload,
  }
}
