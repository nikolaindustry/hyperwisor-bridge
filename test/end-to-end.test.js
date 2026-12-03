// End to end on this machine: a real relay (from ../hyperwisor-realtime-secure),
// a stand-in for the relay-bridge-token function, this Bridge with its built-in
// broker, an MQTT device and a dashboard. Nothing here touches the live platform.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const mqtt = require('mqtt');
const { Bridge } = require('../src/bridge');
const { Devices } = require('../src/devices');

const RELAY_DIR = process.env.RELAY_DIR || path.join(__dirname, '../../hyperwisor-realtime-secure');
const hsc = require(path.join(RELAY_DIR, 'utils/hsc'));
const platformPem = fs.readFileSync(path.join(RELAY_DIR, 'keys/platform.key.pem'), 'utf8');
const platformPub = JSON.parse(fs.readFileSync(path.join(RELAY_DIR, 'credentials.local.json'), 'utf8')).platformPublicKey;

const DEV = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const RELAY_PORT = 4100 + Math.floor(Math.random() * 50);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hwb-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const log = [];

let relay, tokenServer, bridge, password, tokensMinted = 0, tokenOk = true;

function startRelay() {
  relay = spawn(process.execPath, ['server.js'], { cwd: RELAY_DIR, env: { ...process.env, PORT: String(RELAY_PORT), CRED_FILE: path.join(tmp, 'creds.json'), CRED_PROVIDER: 'file' }, stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((ok) => relay.stdout.on('data', (d) => /Secured relay running/.test(d) && ok()));
}

before(async () => {
  fs.writeFileSync(path.join(tmp, 'creds.json'), JSON.stringify({ platformPublicKey: platformPub, devices: {
    [DEV]: { link: 'bridge', owner: 'user-alice', product: 'P1', manufacturer: 'M1' },
    [OTHER]: { link: 'bridge', owner: 'user-alice', product: 'P1', manufacturer: 'M1' },
  } }));
  await startRelay();
  // Stand-in for relay-bridge-token: same checks on the key, same token.
  tokenServer = http.createServer((req, res) => {
    const good = req.headers['x-api-key'] === 'mk_test' && req.headers['x-secret-key'] === 'msk_test';
    if (!good || !tokenOk) { res.writeHead(401); return res.end(JSON.stringify({ error: 'Invalid API credentials' })); }
    tokensMinted++;
    const exp = Date.now() + 15 * 60e3;
    const token = hsc.signBridgeToken(platformPem, { sub: 'bridge:k1', bridge: { manufacturer: 'M1', products: ['P1'], name: 'test' }, iat: Date.now(), exp, nonce: hsc.makeNonce() });
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ token, exp, products: ['P1'] }));
  });
  await new Promise((ok) => tokenServer.listen(0, '127.0.0.1', ok));

  password = new Devices(path.join(tmp, 'data')).add(DEV);
  bridge = new Bridge({
    apiKey: 'mk_test', secretKey: 'msk_test', name: 'test bridge',
    tokenUrl: `http://127.0.0.1:${tokenServer.address().port}/`, relayUrl: `ws://127.0.0.1:${RELAY_PORT}/`,
    broker: 'builtin', dataDir: path.join(tmp, 'data'), allowPlain: true, port: 0, host: '127.0.0.1',
  }, (l) => log.push(l));
  await bridge.start();
  await wait(500);
});

after(async () => { await bridge?.stop(); tokenServer?.close(); relay?.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

const mqttUrl = () => `mqtt://127.0.0.1:${bridge.port}`;
function device(id = DEV, pw = password) {
  return new Promise((ok) => {
    const c = mqtt.connect(mqttUrl(), { clientId: id, username: id, password: pw, reconnectPeriod: 0, connectTimeout: 3000 });
    c.got = [];
    c.on('message', (t, b) => c.got.push({ t, m: JSON.parse(b.toString()) }));
    c.on('connect', () => ok(c));
    c.on('error', (e) => { c.err = e; ok(c); });
    c.on('close', () => ok(c));
  });
}
function dashboard() {
  return new Promise((ok) => {
    const ws = new WebSocket(`ws://127.0.0.1:${RELAY_PORT}/`);
    ws.frames = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'challenge') return ws.send(JSON.stringify({ hsc: '1', type: 'session', token: hsc.signSessionToken(platformPem, { sub: 'user-alice', grants: [{ id: DEV, perms: ['read', 'write'] }, { id: OTHER, perms: ['read'] }], iat: Date.now(), exp: Date.now() + 6e5, nonce: hsc.makeNonce() }) }));
      ws.frames.push(m);
      if (m.type === 'auth_ok') ok(ws);
    });
    ws.json = (o) => ws.send(JSON.stringify(o));
  });
}

test('telemetry goes up, a command comes down, and presence follows the device', async () => {
  const d = await dashboard();
  const dev = await device();
  await new Promise((ok) => dev.subscribe(`hw/${DEV}/down`, ok));
  await wait(300);
  d.json({ type: 'getConnectedDevices' });
  dev.publish(`hw/${DEV}/up`, JSON.stringify({ widgetId: 'temp', value: 22.5 }));
  d.json({ targetId: DEV, payload: { commands: [{ command: 'ON', actions: [] }] } });
  await wait(500);
  assert.deepEqual(d.frames.find((f) => f.type === 'connectedDevices').devices, [DEV]);
  assert.deepEqual(d.frames.find((f) => f.from === DEV).payload, { widgetId: 'temp', value: 22.5 });
  assert.deepEqual(dev.got[0], { t: `hw/${DEV}/down`, m: { commands: [{ command: 'ON', actions: [] }] } });

  dev.end(); await wait(400);
  d.json({ type: 'getConnectedDevices' }); await wait(200);
  assert.deepEqual(d.frames.filter((f) => f.type === 'connectedDevices').at(-1).devices, []);
  d.close();
});

test('MQTT: wrong password, unknown device, and a name that is not its own are refused', async () => {
  assert.ok((await device(DEV, 'wrong')).err);
  assert.ok((await device(OTHER, 'anything')).err);
  const sneaky = await new Promise((ok) => {
    const c = mqtt.connect(mqttUrl(), { clientId: OTHER, username: DEV, password, reconnectPeriod: 0 });
    c.on('connect', () => ok(c)); c.on('error', (e) => { c.err = e; ok(c); });
  });
  assert.ok(sneaky.err, 'username must equal the client id');
  sneaky.end?.();
});

test('a device cannot publish or listen for another device', async () => {
  const d = await dashboard();
  const listener = await device();
  // mqtt.js turns a refused subscription (SUBACK 128) into an error.
  const other = await new Promise((ok) => listener.subscribe(`hw/${OTHER}/down`, (e) => ok(e)));
  const wild = await new Promise((ok) => listener.subscribe('hw/#', (e) => ok(e)));
  const mine = await new Promise((ok) => listener.subscribe(`hw/${DEV}/down`, (e) => ok(e)));
  assert.ok(other, 'subscription to another device refused');
  assert.ok(wild, 'wildcard subscription refused');
  assert.equal(mine, null, 'its own down topic is allowed');
  listener.end();

  const talker = await device();
  let closed = false; talker.on('close', () => { closed = true; });
  talker.publish(`hw/${OTHER}/up`, JSON.stringify({ fake: true }));
  await wait(500);
  assert.equal(d.frames.filter((f) => f.payload && f.payload.fake).length, 0, 'nothing reached Hyperwisor');
  assert.ok(closed, 'the broker disconnects a device that publishes as another');
  talker.end(true); d.close();
});

test('readings made while Hyperwisor is unreachable are sent once it is back', async () => {
  const dev = await device();
  await wait(200);
  relay.kill(); await wait(300);
  for (let i = 0; i < 5; i++) dev.publish(`hw/${DEV}/up`, JSON.stringify({ widgetId: 'n', value: i }));
  await wait(300);
  assert.equal(bridge.outbox.size, 5);
  await startRelay();
  const d = await dashboard();
  await wait(4000);   // the Bridge reconnects with backoff, re-announces the device, then drains
  const vals = d.frames.filter((f) => f.from === DEV).map((f) => f.payload.value);
  assert.deepEqual(vals, [0, 1, 2, 3, 4]);
  assert.equal(bridge.outbox.size, 0);
  dev.end(); d.close();
});
