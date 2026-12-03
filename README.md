# Hyperwisor Bridge

Connects **MQTT devices** to Hyperwisor. You run it on your own server, next to
your devices. It signs in with a Hyperwisor API key and only ever **dials out**:
no port on the internet needs to be opened for Hyperwisor.

```
MQTT devices ──▶ Hyperwisor Bridge (your server) ──wss──▶ Hyperwisor relay ──▶ your customers' dashboards
```

Your customers see a bridged device on their dashboard exactly like any other device.

## 1. In Hyperwisor

1. **API Keys → Create** a key with only `bridge:connect`, and tick the products
   it may carry. Copy the secret; it is shown once. This is the Bridge key.
2. For each device, register it for its customer with your app key
   (`devices:write`) and the customer's sign-in token:
   ```bash
   curl -X POST https://cgsuxlbravclbbpnvfky.supabase.co/functions/v1/manufacturer-api/devices \
     -H "x-api-key: $APP_KEY" -H "x-secret-key: $APP_SECRET" \
     -H "Authorization: Bearer $CUSTOMER_TOKEN" -H "Content-Type: application/json" \
     -d '{"product_id":"<product>","device_name":"Pump 7","link":"bridge"}'
   ```
   Keep the `device.id` from the answer.

## 2. On your server (Node 20+)

```bash
npm install
npx hw-bridge add-device <device.id>      # prints that device's MQTT password, once
HW_API_KEY=mk_… HW_SECRET_KEY=msk_… HW_BRIDGE_NAME="Plant 2" \
HW_TLS_CERT=cert.pem HW_TLS_KEY=key.pem npx hw-bridge start
```

Or with Docker: `docker build -t hyperwisor-bridge .` then run it with the same
variables and a volume on `/data`.

## 3. On the device

| | |
|---|---|
| Broker | your server, port **8883** (TLS) |
| Username / client id | the device id |
| Password | from `add-device` |
| Send readings | publish JSON to `hw/<id>/up`, e.g. `{"widgetId":"temp","value":22.5}` |
| Receive commands | subscribe to `hw/<id>/down` |

The device is online in Hyperwisor while it is connected to the Bridge.

## Settings

| Variable | Meaning |
|---|---|
| `HW_API_KEY`, `HW_SECRET_KEY` | the Bridge key (keep them out of shared config) |
| `HW_BRIDGE_NAME` | shown in Hyperwisor's logs |
| `HW_TLS_CERT`, `HW_TLS_KEY` | MQTT over TLS on 8883 |
| `HW_ALLOW_PLAIN=1` | allow unencrypted MQTT on 1883 (trusted networks only; warned at every start) |
| `HW_MQTT_PORT`, `HW_MQTT_HOST` | where the built-in broker listens |
| `HW_BROKER=mqtt://…` | use your own Mosquitto/EMQX instead of the built-in broker (then `hw/<id>/status` with `online`/`offline`, retained with a last will, marks presence, and your broker's ACL must give each device only its own topics) |
| `HW_DATA_DIR` | device passwords (hashed) and the offline outbox; default `./data` |

## What it guarantees

* Each device signs in with its own password; no anonymous clients.
* A device can publish only `hw/<its id>/up|status` and subscribe only
  `hw/<its id>/down`. Publishing as another device disconnects it.
* While the internet is down, readings are kept on disk (up to 10,000, oldest
  dropped first) and sent when it is back. Commands are never queued.
* The API key never reaches the relay: it is swapped every 12 minutes for a
  15-minute token.

See [SECURITY.md](SECURITY.md) for the trust boundary.

## Tests

`npm test` runs a real relay (from `../hyperwisor-realtime-secure`), the Bridge,
an MQTT device and a dashboard on this machine. Nothing touches the live platform.
