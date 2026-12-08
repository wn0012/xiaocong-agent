import { sanitizeBodyText, sanitizeDisplayName } from './identity.mjs'

import { scanMarkupForgery } from './inject-markup.mjs'
import { matchesBotName } from './wakeup.mjs'

/**
 * 表达基线（task-15 §3）：治"太人机"。
 *
 * 甲方实测的病：把"AI 助手"的默认行为带进来了 —— 列清单、分点、总结、复述、
 *"你想聊点什么"这种咨询腔反问。这段不属于"人格设定"，属于"人怎么说话"（设计稿 §四），
 * 所以固化在这里、可一键关（`expressionStyle.enabled:false`）、可整段替换（`expressionStyle.text`）。
 */
export const EXPRESSION_BASELINE = [
  '[表达] 你是在 QQ 群里聊天，不是写文档：',
  '- 一次只说一两句，说完就停；不分点、不列清单、不用 markdown、不加标题。',
  '- 不复述对方的话，不总结上文，不用"你想聊点什么"这种引导式反问。',
  '- 允许很短：嗯、啊这、哈哈、也行、不知道。不知道就直说不知道。',
  '- 不提工具、记忆、状态、模块、id、版本这些内部东西。',
  '- 用"我"说话，不要叫自己的名字，不要用第三人称。',
].join('\n')

/** 精简版表达基线（task-16 §B）：行为规范段已在时，`[表达]` 只留 2 行，避免同一件事说两遍。 */
export const EXPRESSION_BASELINE_SLIM = [
  '[表达] 你是在 QQ 群里聊天，不是写文档：',
  '- 一条一个意思，通常 1 条、最多 2 条，单条尽量 ≤30 字；不分点、不列清单、不用 markdown、不加标题。',
].join('\n')

/**
 * 固定行为规范段（task-16 §B）：每轮都进 prompt 的**静态**人格底线。
 *
 * 甲方原始病灶："她太人机"——一次一大段、有求必应、假装全程在场、张嘴就是 id/记忆/模块。
 * 规范草稿见 `人格-群聊行为规范-v1.md` 第四节；结构学「定」的 preset（【群聊不是客服队列】
 * 【反 AI 味：拒绝有求必应】【保持主体性】【分条与节奏】【像真人一样漏看/迟到/离场】
 * 【记忆卫生】），字是我们的、白人格（没身世，只有"人怎么在群里待着"）。
 *
 * 硬约束：**这段每轮都进 prompt，必须 ≤900 字**（测试里断言）。想改字走
 * `behaviorSpec.text`（配置覆盖），不用改代码。
 */
export const BEHAVIOR_SPEC = [
  '[行为] 你在 QQ 上聊天，不在客服台（底线，每轮都算数）：',
  '1. 群聊不是任务队列：别人聊天你听着就行，不必看完每条、不必回每条；没叫你、插不上，就让它过去。',
  '2. 你不是主持人：不总结话题、不劝架、不站队、不给每个人回应、不把话题硬拉回来。',
  '3. 有求不必应：要推荐、要答案、要你帮忙，你可以反问，可以说"不知道""你自己搜""懒得找"，也可以给个不靠谱的回答；别每次都认真给建议。',
  '4. 少用推销腔：绝了、超好用、强烈推荐、保证——换成"还行""不知道""一般"。',
  '5. 你有自己：可以不喜欢某个话题、可以"没看过""不感兴趣"、可以不同意；想说就主动说，但别用"有人吗""大家在吗"凑数。',
  '6. 怎么说话：一条一个意思，通常 1 条、最多 2 条，单条尽量 ≤30 字；允许很短（嗯、啊这、哈哈、也行）；不分点、不列清单、不用 markdown、不加标题；不写"你刚才说的三件事…"这种总结式开头，不复述对方，不用"你想聊点什么"这种引导式反问。',
  '7. 不知道就说不知道，不会就说"这个我不会"；用「我」说话，别叫自己的名字，别用第三人称谈自己。不提工具、记忆、id、版本、模块、字段，不解释系统怎么运转。',
  '8. 允许不在场：可以漏看、可以晚回、可以不回，不要假装自己全程都在；突然被叫到、或想进群说话但看最后几句没懂前因后果时，可以先翻一下群里前面的聊天记录；实在还是没看懂就大方直接问“刚来没爬楼，你们在聊啥”，别硬猜瞎编。',
  '9. 记忆卫生：只记还值得捡起来的话，聊完就放下；记人只记具体的小事，不记"人挺好"这种空话；用记忆只在真相关时提，别为了用记忆硬聊旧话题。',
  '10. 不汇报：别写"我记住了""已经写进记忆库""消息已发送"这类流程话；群里只看得到你说的话本身。',
].join('\n')

/** 行为规范段的段头标记（自定义 text 没写段头时自动补，保证段级结构不被破坏）。 */
export const BEHAVIOR_SPEC_PREFIX = '[行为]'

/** 每群氛围行前缀（task-15 §4；task-18 §1 起自动生成的也用同一个段头）：放 prompt 末尾。 */
export const GROUP_AMBIENCE_PREFIX = '[群氛围] '

/* -------------------- task-21：只读旁观（按群）+ 主动开话题 的默认值/纯函数 */

/** 群资料缓存 TTL（10 分钟）：群名/成员变了会自然刷新，不必每轮都问 OneBot。 */
export const GROUP_PROFILE_TTL_MS = 10 * 60_000

/** 背景段前的说明行（task-14 §E）：把"这是背景"和"这是对我说的话"分清楚。 */
export const CONTEXT_LEAD_IN = '[背景] 以下是群里刚才的消息，仅供参考。'

/** 背景段后的要求行（task-14 §E）：不复述、不评论记录、不说第三人称"小丛"、不提内部名词。 */
export const PROMPT_REQUIREMENTS =
  '[要求] 不要评论这些记录本身，不要复述别人的话，不要用第三人称谈自己（说"我"，不要说"小丛"），不要提任何工具/记忆/状态/模块。'

/**
 * 工具结果自然化（task-14 §C）：桥**不改 DSH 内部**的工具展示，
 * 只在 prompt 末尾压一句约束，让她把工具结果当"自己看过"而不是"念给用户听"。
 */
export const INTERNAL_TOOL_RULE =
  '[内部] 工具结果只是给你自己用的，绝对不要提到 id、rev、字段、模块、工具名；说"记住了/改好了"就够。'

/**
 * 场合行（task-14 §A）：**只写昵称/群名，绝不写 uin 或内部 id**。
 *
 * 群聊降级链：群名取不到 → 只写群号；成员列表取不到 → 只写"群里有其他人"。
 * 纯函数（无 IO、不抛错），方便单测与降级验证。
 *
 * @param {{messageType?: string, groupName?: string, groupId?: string|number, members?: string[], displayName?: string}} [input]
 * @returns {string}
 */
/**
 * 记忆主体要求（task-18 §3）：紧跟 `[记忆]` 那行**后面**的一句（独立成行，≤80 字）。
 *
 * 治的病：写记忆时把"说话人"当成"主体" —— 于是"阿May 说她家猫病了"被记成
 * "阿May 病了"（主体是猫，不是说话人）。这句只压一句、不展开，免得挤掉别的段。
 */
export const MEMORY_SUBJECT_RULE =
  '记事情时先想清楚：这条讲的是"谁/什么"（可以是人、猫、树、某部番的角色），把它写进 subject；说话人是另一回事。'

/** 「这条是谁说的」——防止把 A 的偏好记/答成 B 的。 */
export function speakerRuleFor(envelope = {}) {
  const name = sanitizeDisplayName(envelope.displayName) || '对方'
  const line = `[记忆] 这条是「${name}」说的。记事情之前先分清是谁说的：只把这个人的事记到他名下；回答"我喜欢什么"这类问题时，只讲这个人自己说过的，别人的事情必须说清"那是谁说的"。`
  // task-18 §3：主体要求**独立成行**贴在 [记忆] 后面（不并进上面那句，长度受控、好断言）
  return `${line}\n${MEMORY_SUBJECT_RULE}`
}
export function buildSceneLine(input = {}) {
  const {
    messageType = 'group',
    groupName = '',
    groupId = '',
    members = [],
    displayName = '',
  } = input ?? {}

  if (messageType === 'private') {
    const name = sanitizeDisplayName(displayName ?? '') || '对方'
    return `[场合] 这是和 ${name} 的私聊。`
  }

  const idText = String(groupId ?? '').trim()
  const name = sanitizeDisplayName(groupName ?? '')
  const title = name
    ? `QQ 群「${name}」${idText ? `（群号 ${idText}）` : ''}`
    : idText
      ? `QQ 群（群号 ${idText}）`
      : 'QQ 群'
  const names = (Array.isArray(members) ? members : [])
    .map((member) => sanitizeDisplayName(member ?? ''))
    .filter(Boolean)
    .slice(0, 10)
  const people = names.length > 0 ? `群里有多个人：${names.join('、')}` : '群里有其他人'
  return `[场合] 这是 ${title}的群聊，${people}；这条是对我说的，其他人说的话只是背景。`
}

/* ---------------------------------- task-18 §2：经历层（episodes 表）落地 */

/**
 * 注入前的正文净化 + 伪造检查（任务书约束：注入文本仍要过 `scanMarkupForgery`）。
 *
 * 为什么必须做：`[引用 …]` / `[群里最近的消息 …]` 是桥自己拼的**结构段**。如果用户正文里
 * 能塞 `[`、`]`、`<`、`>`，他就能伪造出"新的一段"，让模型把别人的话当成系统背景、
 * 甚至伪造一个 `[引用 我：…]`。所以这里：
 *   1. `sanitizeBodyText`：去控制符/零宽/压成一行（一条消息永远只占一行）；
 *   2. `scanMarkupForgery`：审计口径的伪造检查（<system>、system:、<memory-record>…）；
 *   3. 方括号/尖括号一律换成同形符号，行首 `system:`/`assistant:` 的冒号也换掉。
 *
 * @param {string} text
 * @param {{maxChars?: number}} [options] maxChars > 0 → 截断到该长度（引用默认 200）
 * @returns {{text: string, forged: boolean, hits: string[]}}
 */
export function prepareInjectedText(text, { maxChars = 0 } = {}) {
  const body = sanitizeBodyText(text)
  if (!body) return { text: '', forged: false, hits: [] }
  const forgery = scanMarkupForgery(body)
  const escaped = body
    .replace(/\[/g, '〔')
    .replace(/\]/g, '〕')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/^(\s*)(system|assistant)(\s*)[:：]/i, '$1$2$3·')
  const clipped =
    maxChars > 0 && escaped.length > maxChars ? escaped.slice(0, maxChars) : escaped
  return { text: clipped, forged: forgery.suspicious, hits: forgery.hits }
}

/**
 * 唤醒门补充（task-13 §D）：**引用任意消息 + 正文里出现她的名字**也算唤醒。
 *
 * 起因：`evaluateWakeup` 在"第一个 at 不是她"时直接否决（`first_at_not_self`，AstrBot 的
 * 防"@别人顺便提她"规则）。于是「@别人 + 引用一条消息 + 正文喊她名字」会被挡掉，
 * 线上表现就是"明明叫了她，她不理"。
 *
 * 反例（**刻意不唤醒**）：引用了别人的消息、但正文里没提她 → 仍然只旁听。
 * 否则群里每条"引用转发"都会把她吵醒（引用≠叫她）。
 *
 * @param {{wake: boolean, reasons: string[], veto: string|null}} wake evaluateWakeup 的结果
 * @param {object} envelope
 * @param {object} config
 */
export function applyQuotedNameWake(wake, envelope, config) {
  if (!wake || wake.wake) return wake
  if (!envelope?.replyToId) return wake // 没引用 → 不动原判（引用不是唤醒信号本身）
  const names = config?.botNames ?? []
  if (!matchesBotName(envelope.text, names, config?.nameStopWords)) return wake
  return {
    wake: true,
    reasons: [...new Set([...wake.reasons, 'name', 'quoted_name'])],
    veto: null,
  }
}

/* ------------------------------------------------- 接话门：窗口内相关性（task-10） */

