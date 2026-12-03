// The Bridge's one connection to Hyperwisor. It swaps the API key for a
// 15-minute token (the key never goes to the relay), signs in as a Bridge,
// renews the token every 12 minutes on the same socket, and reconnects on its
// own with backoff.
const EventEmitter = require('events');
const WebSocket = require('ws');

const RENEW_MS = 12 * 60 * 1000;

class RelayLink extends EventEmitter {
  constructor({ tokenUrl, relayUrl, apiKey, secretKey, name, log }) {
    super();
    Object.assign(this, { tokenUrl, relayUrl, apiKey, secretKey, name, log });
    this.ready = false;
    this.backoff = 1000;
    this.stopped = false;
  }

  async token() {
    const res = await fetch(this.tokenUrl, {
      method: 'POST',
      headers: { 'x-api-key': this.apiKey, 'x-secret-key': this.secretKey, 'content-type': 'application/json' },
      body: JSON.stringify({ name: this.name }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const e = new Error(`token refused (${res.status}): ${j.error || 'no reason given'}`);
      e.fatal = res.status === 401 || res.status === 403;   // a wrong key will not fix itself
      throw e;
    }
    return j;
  }

  async start() {
    if (this.stopped) return;
    let t;
    try { t = await this.token(); }
    catch (e) {
      this.log(`✖ ${e.message}`);
      return this.#retry(e.fatal ? 60000 : undefined);
    }
    this.products = t.products;
    const ws = new WebSocket(this.relayUrl);
    this.ws = ws;
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === 'challenge') return ws.send(JSON.stringify({ hsc: '1', type: 'bridge', token: t.token }));
      if (m.type === 'auth_ok') {
        this.ready = true; this.backoff = 1000;
        this.log(`✔ signed in to Hyperwisor as ${this.name} (products: ${t.products.length})`);
        this.#renewLater();
        return this.emit('ready');
      }
      if (m.type === 'auth_fail') return this.log(`✖ relay refused the Bridge: ${m.reason}`);
      if (m.type === 'ping') return ws.send(JSON.stringify({ hsc: '1', type: 'pong' }));
      if (m.type === 'down') return this.emit('down', m.deviceId, m.payload);
      if (m.type === 'online_ok') return this.emit('accepted', m.deviceIds);
      if (m.type === 'refused') return this.log(`⚠ ${m.deviceId} refused by Hyperwisor: ${m.why}`), this.emit('refused', m.deviceId, m.why);
      if (m.type === 'renew_ok') return;
      if (m.type === 'error') return this.log(`⚠ relay: ${m.error}${m.why ? ' (' + m.why + ')' : ''}`);
    });
    ws.on('close', (code) => {
      const was = this.ready;
      this.ready = false; clearTimeout(this.renewTimer);
      if (was) this.emit('lost');
      if (!this.stopped) { this.log(`… relay connection closed (${code}), reconnecting`); this.#retry(); }
    });
    ws.on('error', () => {});
  }

  #retry(ms) {
    if (this.stopped) return;
    const wait = ms || this.backoff;
    this.backoff = Math.min(this.backoff * 2, 30000);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.start(), wait);
  }

  #renewLater() {
    clearTimeout(this.renewTimer);
    this.renewTimer = setTimeout(async () => {
      try {
        const t = await this.token();
        this.products = t.products;
        this.send({ type: 'renew', token: t.token });
      } catch (e) { this.log(`⚠ could not renew: ${e.message}`); }
      this.#renewLater();
    }, RENEW_MS);
    this.renewTimer.unref?.();
  }

  send(o) {
    if (!this.ready || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify({ hsc: '1', ...o }));
    return true;
  }

  stop() { this.stopped = true; clearTimeout(this.renewTimer); clearTimeout(this.retryTimer); this.ws?.close(); }
}

module.exports = { RelayLink };
