// Store-and-forward for telemetry while the internet is down: kept on disk,
// capped, oldest dropped first. Commands are never queued.
const fs = require('fs');
const path = require('path');

class Outbox {
  constructor(dataDir, max = 10000) {
    this.file = path.join(dataDir, 'outbox.jsonl');
    this.max = max;
    this.items = [];
    if (fs.existsSync(this.file)) {
      for (const l of fs.readFileSync(this.file, 'utf8').split('\n')) { try { if (l) this.items.push(JSON.parse(l)); } catch { /* skip */ } }
    }
    this.dropped = 0;
  }
  push(item) {
    this.items.push(item);
    if (this.items.length > this.max) { this.dropped += this.items.length - this.max; this.items.splice(0, this.items.length - this.max); }
    this.#write();
  }
  drain() { const all = this.items; this.items = []; this.#write(); return all; }
  get size() { return this.items.length; }
  #write() { fs.writeFileSync(this.file, this.items.map((i) => JSON.stringify(i)).join('\n') + (this.items.length ? '\n' : ''), { mode: 0o600 }); }
}

module.exports = { Outbox };
