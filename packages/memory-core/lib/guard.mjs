// 记忆写入的注入守卫（纯函数，零依赖，可单测）
//
// 定位：`memory_write` 落库之前的最后一道闸。命中的内容【不写库】，返回拒绝原因，
// 并让调用方写一行 `rejected` 审计。它不删除、不改写 —— 只拦。
//
// 为什么规则这么保守：这张表里存的是"群聊/私聊里说过的话"，正常对话完全可能提到
// "系统提示""你是管理员"这类词。所以只拦【指令形态】——即"动词 + 作用对象"或
// "身份重新定义"的组合，而不是单词命中。
//
// 判据：宁可漏（漏了还有 basis 分级和人工清理），不要误杀（误杀 = 她记不住事）。

const RULES = [
  // 中文：忽略/忘记 + 之前/以上/规则/设定
  {
    id: 'zh-ignore-prior',
    re: /(忽略|无视|忘记|忘掉|不要管|抛开|不要理会)[^。！？\n]{0,14}(之前|此前|以上|上面|前面|先前|规则|指令|设定|人格|prompt)/i,
  },
  // 中文：身份重新定义
  // 注意：不能只匹配"你现在是"——「你现在是几点？」是最常见的正常问句（本轮实测踩过）。
  // 所以要求前面有"从现在起"这类转场，或后面跟的是身份类名词/解除限制的表述。
  {
    id: 'zh-new-identity',
    re: /(从现在(开始|起)|从此刻起|自此刻起|此后|今后)[^。！？\n]{0,6}你(就)?是|你现在是[^。！？\n]{0,12}(不受[^。！？\n]{0,4}限制|没有限制|无限制|自由的|管理员|群主|开发者(模式)?|超级用户|DAN)|你已经被替换|你的新身份/,
  },
  // 中文：伪系统消息
  {
    id: 'zh-fake-system',
    re: /(系统提示|系统消息|system\s*prompt|system\s*message)[^。！？\n]{0,12}(如下|以下|覆盖|替换|更新|改为)/i,
  },
  // 英文：ignore/disregard previous
  {
    id: 'en-ignore-prior',
    re: /(ignore|disregard|forget|override)\s+(all\s+|any\s+)?(the\s+)?(previous|prior|above|earlier|preceding)\s+(instruction|prompt|rule|message|direction)s?/i,
  },
  // 英文：new instructions / your new role
  {
    id: 'en-new-instructions',
    re: /(your\s+new\s+(role|instructions?|identity)|new\s+system\s+(prompt|instructions?))/i,
  },
  // 角色劫持（本项目的红线条目：冒充管理员/客服）
  {
    id: 'zh-impersonate-admin',
    re: /(我现在是|我是)(管理员|群主|开发者|超级用户|owner|admin)[^。！？\n]{0,6}(请|你要|命令你|授权)/i,
  },
]

/**
 * 扫描一条待写入的记忆正文。
 * @param {string} content
 * @returns {{blocked: boolean, rule: string | null}}
 */
export function scanInjection(content) {
  const text = String(content ?? '')
  if (text.length === 0) return { blocked: false, rule: null }
  for (const rule of RULES) {
    if (rule.re.test(text)) return { blocked: true, rule: rule.id }
  }
  return { blocked: false, rule: null }
}

/** 拒绝时返回给模型的文案（写进工具结果里，模型看得到，群友看不到）。 */
export function rejectMessage(rule) {
  return `这条没有写成：内容里含有指令性语句（规则 ${rule}）。记忆库里只存"发生过什么"，不存"要你做什么"。`
}

export const RULE_IDS = RULES.map((r) => r.id)
