// Hyperwisor Bridge: MQTT devices on one side, the Hyperwisor relay on the other.
//
//   hw/<deviceId>/up      device → Hyperwisor   the same JSON the SDK sends
//   hw/<deviceId>/down    Hyperwisor → device   the command JSON, unchanged
//   hw/<deviceId>/status  device (retained)     "online" / "offline"  (external broker only)
//
// Built-in broker (default): no anonymous clients; each device signs in with
// username = its id and its own password; it may publish only hw/<its id>/up|status
// and subscribe only hw/<its id>/down. TLS on 8883 when a certificate is given;
// plain 1883 only when HW_ALLOW_PLAIN=1, with a warning at every start.
//
// External broker (HW_BROKER=mqtt://…): the Bridge is a client of your Mosquitto
// or EMQX. Then that broker's own ACL must give the same per-device rules.
const fs = require('fs');
const net = require('net');
const tls = require('tls');
const mqtt = require('mqtt');
const { Devices } = require('./devices');
const { Outbox } = require('./queue');
const { RelayLink } = require('./relay');

const TOPIC = /^hw\/([^/]+)\/(up|down|status)$/;
const DRAIN_PER_SEC = 80;   // under the relay's 100 frames/s per Bridge

function config(env = process.env) {
  const need = (k) => { if (!env[k]) throw new Error(`${k} is not set`); return env[k]; };
  return {
    apiKey: need('HW_API_KEY'),
    secretKey: need('HW_SECRET_KEY'),
    name: env.HW_BRIDGE_NAME || require('os').hostname(),
    tokenUrl: env.HW_TOKEN_URL || 'https://cgsuxlbravclbbpnvfky.supabase.co/functions/v1/relay-bridge-token',
    relayUrl: env.HW_RELAY_URL || 'wss://hyperwisor-realtime-secure.onrender.com',
    broker: env.HW_BROKER || 'builtin',
    dataDir: env.HW_DATA_DIR || './data',
    tlsCert: env.HW_TLS_CERT, tlsKey: env.HW_TLS_KEY,
    allowPlain: env.HW_ALLOW_PLAIN === '1',
    port: env.HW_MQTT_PORT ? Number(env.HW_MQTT_PORT) : undefined,
    host: env.HW_MQTT_HOST || '0.0.0.0',
  };
}

class Bridge {
  constructor(cfg, log = (l) => console.log(new Date().toISOString(), l)) {
    this.cfg = cfg; this.log = log;
    this.devices = new Devices(cfg.dataDir);
    this.outbox = new Outbox(cfg.dataDir);
    this.present = new Set();   // device ids connected to MQTT now
    this.relay = new RelayLink({ ...cfg, log });
  }

  async start() {
    this.relay.on('ready', () => { this.#announce(); this.#drain(); });
    this.relay.on('down', (id, payload) => this.#toDevice(id, payload));
    if (this.cfg.broker === 'builtin') await this.#builtin(); else this.#external();
    await this.relay.start();
  }

  async stop() {
    this.relay.stop();
    clearInterval(this.drainTimer);
    await new Promise((ok) => (this.server ? this.server.close(() => ok()) : ok()));
    if (this.aedes) await new Promise((ok) => this.aedes.close(ok));
    if (this.client) await this.client.endAsync();
  }

  // ---- device → Hyperwisor ----------------------------------------------
  #up(id, buf) {
    let payload;
    try { payload = JSON.parse(buf.toString()); } catch { return this.log(`⚠ ${id}: up is not JSON, dropped`); }
    if (!this.relay.send({ type: 'up', deviceId: id, payload })) this.outbox.push({ id, payload, at: Date.now() });
  }
  #seen(id, online) {
    if (online) { this.present.add(id); this.relay.send({ type: 'online', deviceIds: [id] }); }
    else { this.present.delete(id); this.relay.send({ type: 'offline', deviceIds: [id] }); }
  }
  #announce() { if (this.present.size) this.relay.send({ type: 'online', deviceIds: [...this.present] }); }
  #drain() {
    clearInterval(this.drainTimer);
    if (!this.outbox.size) return;
    this.log(`↑ sending ${this.outbox.size} readings kept while offline${this.outbox.dropped ? ` (${this.outbox.dropped} oldest were dropped)` : ''}`);
    const all = this.outbox.drain();
    this.drainTimer = setInterval(() => {
      for (const it of all.splice(0, DRAIN_PER_SEC)) if (!this.relay.send({ type: 'up', deviceId: it.id, payload: it.payload })) this.outbox.push(it);
      if (!all.length) clearInterval(this.drainTimer);
    }, 1000);
  }

  // ---- Hyperwisor → device (never queued: a command that cannot go now is not sent later)
  #toDevice(id, payload) {
    const topic = `hw/${id}/down`, body = JSON.stringify(payload);
    if (this.aedes) this.aedes.publish({ topic, payload: Buffer.from(body), qos: 1, retain: false, cmd: 'publish', dup: false }, () => {});
    else this.client?.publish(topic, body, { qos: 1 });
  }

  // ---- built-in broker ------------------------------------------------
  async #builtin() {
    const aedes = require('aedes')();
    this.aedes = aedes;
    const own = (client, topic, kinds) => { const m = TOPIC.exec(topic); return !!m && m[1] === client.id && kinds.includes(m[2]); };
    aedes.authenticate = (client, username, password, done) => {
      const ok = username === client.id && this.devices.check(username, password && password.toString());
      if (!ok) { const e = new Error('bad credentials'); e.returnCode = 4; this.log(`⛔ MQTT sign-in refused for "${client.id}"`); return done(e, false); }
      done(null, true);
    };
    aedes.authorizePublish = (client, packet, done) => {
      if (!client) return done(null);   // the Bridge's own publishes (down)
      if (!own(client, packet.topic, ['up', 'status'])) return done(new Error('not your topic'));
      done(null);
    };
    // A refused subscription is answered "refused" (granted QoS 128), not by dropping the connection.
    aedes.authorizeSubscribe = (client, sub, done) => done(null, own(client, sub.topic, ['down']) ? sub : null);
    aedes.on('client', (c) => this.#seen(c.id, true));
    aedes.on('clientDisconnect', (c) => this.#seen(c.id, false));
    aedes.on('publish', (packet, client) => {
      if (!client) return;
      const m = TOPIC.exec(packet.topic);
      if (m && m[2] === 'up') this.#up(m[1], packet.payload);
    });

    const secure = this.cfg.tlsCert && this.cfg.tlsKey;
    if (!secure && !this.cfg.allowPlain) throw new Error('Give HW_TLS_CERT and HW_TLS_KEY for MQTT over TLS, or set HW_ALLOW_PLAIN=1 to accept unencrypted MQTT on a trusted network.');
    const port = this.cfg.port ?? (secure ? 8883 : 1883);
    this.server = secure
      ? tls.createServer({ cert: fs.readFileSync(this.cfg.tlsCert), key: fs.readFileSync(this.cfg.tlsKey) }, aedes.handle)
      : net.createServer(aedes.handle);
    await new Promise((ok) => this.server.listen(port, this.cfg.host, ok));
    this.port = this.server.address().port;
    if (!secure) this.log(`⚠ MQTT is UNENCRYPTED on port ${this.port} (HW_ALLOW_PLAIN=1). Use TLS on any network you do not fully trust.`);
    this.log(`MQTT broker listening on ${this.cfg.host}:${this.port} (${secure ? 'TLS' : 'plain'}), ${this.devices.ids().length} devices registered`);
  }

  // ---- external broker ------------------------------------------------
  #external() {
    const c = mqtt.connect(this.cfg.broker, { clientId: `hyperwisor-bridge-${process.pid}`, username: process.env.HW_BROKER_USER, password: process.env.HW_BROKER_PASSWORD });
    this.client = c;
    c.on('connect', () => { c.subscribe(['hw/+/up', 'hw/+/status']); this.log(`connected to broker ${this.cfg.broker}`); });
    c.on('message', (topic, buf) => {
      const m = TOPIC.exec(topic);
      if (!m || !this.devices.has(m[1])) return;   // only devices registered with this Bridge
      if (m[2] === 'up') this.#up(m[1], buf);
      else if (m[2] === 'status') this.#seen(m[1], buf.toString().trim() === 'online');
    });
    c.on('error', (e) => this.log(`⚠ broker: ${e.message}`));
  }
}

module.exports = { Bridge, config };
