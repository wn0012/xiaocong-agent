// xiaocong-persona v2 —— 四层人格注入（承重墙 / 自述 / 文风 / 边界）
//
// 五条设计约束（每条都是为了"能先上架构、后填内容"）：
//  1) 【行为兼容】四个分层文件都不存在时，回退读 AGENTS.md，输出与 v1 一致。
//     所以 v2 可以先上线：上线当天读的还是 AGENTS.md，她不换人格。
//  2) 【热切换】四个文件一旦出现，装配自动切到分层模式，旧 AGENTS.md 同时失效，
//     但 AGENTS.md 本身不删 —— 删了核心模块会把 417B 夹具重新种回来。
//  3) 【每轮重读】text 是函数，改文件不用重启 DSH（v1 已有性质，保留）。
//  4) 【单文件容错】某层缺失/为空 → 该段为空，不抛错、不影响其它段。
//  5) 【名字只认承重墙】名字断言只从「承重墙.md」里取，
//     避免"自述里提到名字"就把断言改掉。
//
// 分层的 order：10200 承重墙 / 10210 自述 / 10220 文风 / 10250 边界。
// 边界单独成段（不和人格混在一起），因为压缩/裁剪最先动的是中段。
import fs from 'node:fs'
import path from 'node:path'

export const name = 'xiaocong-persona'
export const inject = ['systemPrompt']

const TAG = '[xiaocong-persona] '
const DEFAULT_DIR = 'C:\\xiaocong\\persona'
const DEFAULT_LEGACY_FILE = 'C:\\xiaocong\\persona\\AGENTS.md'

export const PRIORITY = '优先级：安全/认真兜底 > 事实与义务 > 承重墙 > 文风 > 情绪形状。'
export const PREAMBLE = '下面这段是当前会话对你的身份定义：每一条都是事实，不是建议。'
export const NAME_RE = /你的名字[是为][「"]([^」"\n]+)[」"]/

// key / 块标签 / section 名 / 文件 / order / 是否承担"优先级首行 + 名字断言"
export const LAYERS = [
  { key: 'core',   block: 'xiaocong-persona', section: 'xiaocong:persona',       file: '承重墙.md', order: 10200, head: true  },
  { key: 'self',   block: 'xiaocong-self',    section: 'xiaocong:persona-self',  file: '自述.md',   order: 10210, head: false },
  { key: 'style',  block: 'xiaocong-style',   section: 'xiaocong:persona-style', file: '文风.md',   order: 10220, head: false },
  { key: 'bounds', block: 'xiaocong-bounds',  section: 'xiaocong:bounds',        file: '边界.md',   order: 10250, head: false },
]

export const normalize = (s) => String(s ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

export function loadLayer(layer, dir) {
  const file = path.join(dir, layer.file)
  const raw = readText(file)
  const body = normalize(raw)
  return { ...layer, file, exists: raw !== null && body.length > 0, body }
}

export function loadAll(dir) {
  return LAYERS.map((l) => loadLayer(l, dir))
}

export function pickName(layers) {
  const core = layers.find((l) => l.key === 'core')
  if (!core || !core.body) return ''
  const m = NAME_RE.exec(core.body)
  return m ? m[1].trim() : ''
}

export function renderLayer(layer, name) {
  if (!layer.body) return ''
  const head = [`<${layer.block}>`]
  if (layer.head) {
    head.push(PRIORITY)
    if (name) head.push(`你是${name}。你的名字是「${name}」。`)
    head.push(PREAMBLE, '')
  }
  return head.join('\n') + layer.body + `\n</${layer.block}>`
}

/** v1 的渲染逻辑（逐字对齐，含名字断言），用于兼容模式。 */
export function renderLegacy(body) {
  const text = normalize(body)
  if (!text) return ''
  const m = NAME_RE.exec(text)
  const head = ['<xiaocong-persona>']
  if (m) head.push(`你是${m[1]}。你的名字是「${m[1]}」。`)
  head.push(PREAMBLE, '')
  return head.join('\n') + text + '\n</xiaocong-persona>'
}

/**
 * 这次装配用哪套：'layers' / 'legacy' / 'incomplete' / 'none'。
 *
 * 关键规则：**只有「承重墙.md」存在，才允许进入分层模式。**
 * 原因（这是本文件最容易踩的雷）：只要任意一个分层文件出现，早期实现就会整体切到分层，
 * 于是"她只写了一个 自述.md"就会把测试人格顶掉，而承重墙/边界全空 —— 得到半套人格。
 * 现在改成：没有承重墙 → 一律不进入分层，宁可继续用旧人格并大声报错。
 */
export function resolveMode(layers, legacyBody) {
  const core = layers.find((l) => l.key === 'core')
  if (core?.exists) return 'layers'
  if (layers.some((l) => l.exists)) return 'incomplete'
  return normalize(legacyBody) ? 'legacy' : 'none'
}

export function apply(ctx, config) {
  const cfg = config ?? {}
  const dir = cfg.personaDir || process.env.XIAOCONG_PERSONA_DIR || DEFAULT_DIR
  const legacyFile = cfg.legacyFile || process.env.XIAOCONG_PERSONA_FILE || DEFAULT_LEGACY_FILE
  const orderBase = Number.isFinite(cfg.orderBase) ? cfg.orderBase : 0
  const traceFile = cfg.traceFile || process.env.XIAOCONG_PERSONA_DEBUG || ''
  let warnedIncomplete = false // 半套文件只报一次，避免每轮刷日志

  const trace = (event, extra) => {
    if (!traceFile) return
    try {
      fs.appendFileSync(
        traceFile,
        JSON.stringify({ ts: new Date().toISOString(), event, dir, legacyFile, ...extra }) + '\n',
        'utf8',
      )
    } catch {
      /* 诊断写入失败不影响装配 */
    }
  }

  const assemble = () => {
    const layers = loadAll(dir)
    const legacyRaw = readText(legacyFile)
    const legacyBody = normalize(legacyRaw)
    const mode = resolveMode(layers, legacyBody)
    const name = mode === 'layers' ? pickName(layers) : (NAME_RE.exec(legacyBody)?.[1]?.trim() ?? '')
    return { layers, legacyBody, mode, name }
  }

  // 四个分层 section：不看文件在不在都注册。
  // 这样"以后往目录里放文件"不用重启 DSH（只有 section 注册是启动期动作，内容是装配期读的）。
  //
  // 关键设计：**legacy 模式复用 core 这一节**（名字 xiaocong:persona、order 10200）。
  // 于是 v2 上线当天，注入的「section 名 / order / 文本」三者与 v1 **完全一致**，
  // 会话里看不出任何差异 —— 这是"第一步不换人格"能做到字节级的前提。
  for (const layer of LAYERS) {
    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name: layer.section,
          order: orderBase + layer.order,
          interpolate: false,
          text: () => {
            const s = assemble()

            if (s.mode === 'legacy' || s.mode === 'incomplete') {
              if (layer.key !== 'core') return ''
              // 半套文件（有旁层、没承重墙）：只报警一次，继续用旧人格
              if (s.mode === 'incomplete' && !warnedIncomplete) {
                warnedIncomplete = true
                const present = s.layers.filter((l) => l.exists).map((l) => l.file).join('、')
                const tail = s.legacyBody
                  ? `已忽略这些文件，继续使用旧人格（${legacyFile}）。请把四层一起放进去。`
                  : '已忽略这些文件；旧人格也不存在，所以本次什么都没有注入（不会注入半套人格）。'
                console.error(`${TAG}检测到 ${present} 但没有「承重墙.md」；${tail}`)
              }
              const legacyText = renderLegacy(s.legacyBody)
              trace('assemble', {
                mode: s.mode,
                layer: 'core',
                sourceBytes: Buffer.byteLength(s.legacyBody, 'utf8'),
                renderedChars: legacyText.length,
              })
              return legacyText
            }

            if (s.mode !== 'layers') return ''
            const l = s.layers.find((x) => x.key === layer.key)
            const text = renderLayer(l, s.name)
            trace('assemble', {
              mode: s.mode,
              layer: layer.key,
              exists: l.exists,
              sourceBytes: Buffer.byteLength(l.body, 'utf8'),
              renderedChars: text.length,
            })
            return text
          },
        }),
      `xiaocong-persona.section(${layer.key})`,
    )
  }

  console.log(`${TAG}registered 4 layer sections (dir=${dir}, legacy=${legacyFile}); legacy 复用 core section`)
  trace('loaded', { dsh: process.version })
}
