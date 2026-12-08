/** 极简 JSONL 记录器：audit.jsonl / decisions.jsonl。失败只告警，不阻断消息流。 */

import fs from 'node:fs/promises';
import path from 'node:path';

export class JsonlSink {
  constructor(filePath, { logger = () => {} } = {}) {
    this.filePath = path.resolve(filePath);
    this.logger = logger;
    this.chain = Promise.resolve();
  }

  append(record) {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`;
    this.chain = this.chain
      .then(async () => {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        await fs.appendFile(this.filePath, line, 'utf8');
      })
      .catch((error) => {
        this.logger(`[audit] 写入失败 ${this.filePath}: ${error.message}`);
      });
    return this.chain;
  }

  async flush() {
    await this.chain;
  }
}

export class MemorySink {
  constructor() {
    this.records = [];
  }

  append(record) {
    this.records.push({ at: new Date().toISOString(), ...record });
    return Promise.resolve();
  }

  async flush() {}
}
