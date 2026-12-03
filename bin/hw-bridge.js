#!/usr/bin/env node
// hw-bridge start                 run the Bridge (settings from the environment)
// hw-bridge add-device <id>       register a device; prints its MQTT password once
// hw-bridge remove-device <id>
// hw-bridge list
const { Bridge, config } = require('../src/bridge');
const { Devices } = require('../src/devices');

const [cmd, arg] = process.argv.slice(2);
const dataDir = process.env.HW_DATA_DIR || './data';

(async () => {
  if (cmd === 'add-device') {
    const pw = new Devices(dataDir).add(String(arg || ''));
    console.log(`Added ${arg}.\nMQTT username: ${arg}\nMQTT password: ${pw}\nThis password is shown only now. Put it on the device; the Bridge keeps only a hash.`);
  } else if (cmd === 'remove-device') {
    console.log(new Devices(dataDir).remove(String(arg || '')) ? `Removed ${arg}.` : `${arg} was not registered.`);
  } else if (cmd === 'list') {
    for (const id of new Devices(dataDir).ids()) console.log(id);
  } else if (cmd === 'start') {
    const b = new Bridge(config());
    await b.start();
    const quit = async () => { await b.stop(); process.exit(0); };
    process.on('SIGINT', quit); process.on('SIGTERM', quit);
  } else {
    console.log('usage: hw-bridge start | add-device <id> | remove-device <id> | list');
    process.exit(cmd ? 1 : 0);
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
