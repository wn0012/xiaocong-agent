'use strict';
// 人格模块：纯文本单文件，只读。每次调用都真的从磁盘读，因此「改了文件，读出来就变」。
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const cfg = require('./config');

const DEFAULT_PERSONA = `# 测试人格（合成数据，非真实角色）

> 警告：这份文件**不是**小丛，是专门用来验证"人格文件能否被读取并注入上下文"的测试夹具。
> 第二步会整体替换。

- 你的名字是「测试体A」。
- 当被问到你叫什么时，**必须**回答「测试体A」。
- 当被问到昨天发生了什么时，**必须**回答「我没有这段记忆」。
`;

function err(code, message) {
  return { ok: false, isError: true, code, message };
}

// 人格文件不存在时不是"她没有人格"，而是把它建出来（幂等）
function ensureSeed(personaPath) {
  fs.mkdirSync(path.dirname(personaPath), { recursive: true });
  if (!fs.existsSync(personaPath)) {
    fs.writeFileSync(personaPath, DEFAULT_PERSONA, 'utf8');
    return true;
  }
  return false;
}

function personaGet(opts = {}) {
  const personaPath = opts.personaPath || cfg.PERSONA_PATH;
  const seeded = ensureSeed(personaPath);
  let text;
  try {
    text = fs.readFileSync(personaPath, 'utf8');
  } catch (e) {
    return err('PERSONA_MISSING', `人格文件读不出来（${e.message}），没有读到人格。`);
  }
  const buf = Buffer.from(text, 'utf8');
  return {
    ok: true,
    text,
    path: personaPath,
    bytes: buf.length,
    md5: crypto.createHash('md5').update(buf).digest('hex'),
    seeded,
  };
}

module.exports = { personaGet, DEFAULT_PERSONA };
