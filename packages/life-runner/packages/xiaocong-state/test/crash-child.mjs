// 子进程：模拟"事件已落盘、进程在合并前被杀"的崩溃。
// 它只做一件事：appendEvents（内部 fsync），然后直接退出，绝不 materialize、不写快照。
// 父进程（test/run-tests.mjs）负责在事后重启，验证事件没丢、能算回正确的她。

import { appendEvents } from '../lib/store.mjs'
import { pathToFileURL } from 'node:url'

/** 崩溃前产生的事件（时间相对 base，序号固定 1..3）。 */
export function crashEvents(base) {
  return [
    { seq: 1, at: base + 1 * 3600_000, type: 'interrupted', goalEffect: -1, intensity: 1, target: '主人' },
    { seq: 2, at: base + 2 * 3600_000, type: 'spoken_to', goalEffect: 0.8, intensity: 0.9, target: '主人' },
    { seq: 3, at: base + 3 * 3600_000, type: 'action_failure', goalEffect: -0.6, intensity: 0.7, doing: '修 bug' },
  ]
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
if (isMain) {
  const [dir, baseArg] = process.argv.slice(2)
  const base = Number(baseArg)
  appendEvents(dir, crashEvents(base))
  // 关键：不 materialize、不写快照。事件已经在磁盘上，快照还停在旧锚点。
  process.exit(0)
}
