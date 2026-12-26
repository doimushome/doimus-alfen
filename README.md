# doimus-alfen

Doimus plugin for **Alfen Eve NG9xx** charging stations over local **Modbus TCP** — load-balancing control and live metering with no cloud account.

## Setup

1. On the Alfen charger, enable **Modbus TCP** (Alfen Service Installer app): requires the **Active Load Balancing** licence, set **Data Source** to "Energy Management System", and firmware 4.2.0+ (6.4.0+ recommended for NG9xx).
2. Find the charger's LAN IP address in your router's device list.
3. Install the plugin in Doimus, open its settings, enter the IP address (Modbus port defaults to 502). Save and run the connection test.
4. Each socket appears as an **EV Charger** (`car_charger`) device.

## Config

| Field | Required | Description |
|---|---|---|
| Charging station IP address | no | LAN address of the Alfen charger (manual entry — no discovery). |
| Modbus TCP port | no | Advanced. Default `502`. |
| Poll interval (seconds) | no | How often to read the Modbus registers (default 10, range 2–300). |

## Devices

One `car_charger` device per socket (single-socket Eve, or two for Eve Double):

| Capability / state | Description |
|---|---|
| `on` (toggle) | **Charging** switch: on writes the station's active max current to the setpoint (register 1210), off writes 0 A. |
| `max_current` (stepper) | Load-balancing current setpoint (0 or 6–32 A, capped at `max_current_limit`, step 0.1 A). |
| `phase_mode` (segment) | Charging phases: 1 phase or 3 phases (register 1215). |
| `connector_status` | Mapped IEC 61851 Mode 3 state: `idle` (A), `waiting_for_ev` (B/C1/D1), `charging` (C2/D2), `error` (E/F), `offline`, `unknown`. |
| `charging` / `outlet_in_use` | Mode 3 state flags. |
| `power` / `current` / `voltage` | Real power sum (W), L1 current (A) and L1-N voltage (V). |
| `lifetime_energy_kwh` | Delivered energy total (`real_energy_delivered_sum`, Wh → kWh). |
| `max_current` / `min_current` / `max_current_limit` | Setpoint, 6 A floor and the station's active max current. |
| `board_temperature` | Station board temperature (°C). |
| `firmware_version` | Station firmware version. |

## Notes and limitations

- **Local Modbus TCP only:** a small zero-dependency Modbus TCP client opens one connection per register request (the station supports a single Modbus connection at a time).
- **Setpoint validity:** Alfen load-balancing setpoints expire after the valid-time window. The plugin remembers the setpoint it wrote and renews it before it lapses; a setpoint written by another Modbus client is detected and the hold is dropped.
- **Charging toggle:** off writes 0 A; on restores the station's active max current (`activeMaxCurrent`). Do not drive both the toggle and the current stepper from automations at the same time.
- **No auto-renew config for other clients:** only setpoints written by this plugin are renewed.
- **PM/energy caveat:** chargers with a Reallin meter (post-2021) may expose fewer measurement registers; missing values stay empty.
- **AHP series** also speaks Modbus TCP with firmware 2.6.0+; the register layout is the same, but only Eve NG9xx is validated here.
- **Not affiliated with Alfen.** This is an independent Doimus plugin.

## References

Protocol references consulted (independent implementation, no upstream code included):

- [Alfen Modbus Home Assistant integration](https://github.com/ThaStealth/alfen_modbus)
- [alfen-modbus](https://github.com/darkrain-nl/alfen-modbus)

## Tests

```bash
npm test
```

## License

MIT — see [LICENSE.md](./LICENSE.md). Protocol references are credited in [NOTICE](./NOTICE).
