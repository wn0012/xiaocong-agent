'use strict';
// 路径约定（插件版）：三份不可再生数据全部落在 C:\xiaocong 下，
// 与 dsh-home（可重建的运行时资产）分开，便于单独备份。
// 与 three-modules/lib/config.js 的差异仅有「根目录写死 + persona 改名 AGENTS.md」，
// 其余键名与语义完全一致，核心代码无需改动。
const path = require('node:path');

const ROOT = 'C:\\xiaocong';

module.exports = {
  ROOT,
  MEMORY_DIR: path.join(ROOT, 'memory'),
  STATE_DIR: path.join(ROOT, 'state'),
  PERSONA_DIR: path.join(ROOT, 'persona'),
  DB_PATH: path.join(ROOT, 'memory', 'memory.db'),
  STATE_PATH: path.join(ROOT, 'state', 'state.json'),
  STATE_LAST_GOOD: path.join(ROOT, 'state', 'state.last-good.json'),
  STATE_WAL: path.join(ROOT, 'state', 'state.wal.jsonl'),
  PERSONA_PATH: path.join(ROOT, 'persona', 'AGENTS.md'),
};
