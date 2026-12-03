// The devices this Bridge serves, each with its own MQTT password, stored as a
// scrypt hash in <data>/devices.json. The password is shown once, when added.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Devices {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'devices.json');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.list = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
  }
  save() { fs.writeFileSync(this.file, JSON.stringify(this.list, null, 2), { mode: 0o600 }); }
  ids() { return Object.keys(this.list); }
  has(id) { return Object.prototype.hasOwnProperty.call(this.list, id); }

  /** Adds a device and returns its new password (shown once, never stored). */
  add(id) {
    if (!ID.test(id)) throw new Error('The device id is the id Hyperwisor gave it (a UUID), from POST /devices with link "bridge".');
    const password = crypto.randomBytes(24).toString('base64url');
    const salt = crypto.randomBytes(16).toString('base64');
    const hash = crypto.scryptSync(password, salt, 32).toString('base64');
    this.list[id.toLowerCase()] = { salt, hash, added: new Date().toISOString() };
    this.save();
    return password;
  }
  remove(id) { const had = this.has(id); delete this.list[id]; this.save(); return had; }

  check(id, password) {
    const d = typeof id === 'string' && this.list[id];
    if (!d || !password) return false;
    const got = crypto.scryptSync(String(password), d.salt, 32);
    return crypto.timingSafeEqual(got, Buffer.from(d.hash, 'base64'));
  }
}

module.exports = { Devices };
