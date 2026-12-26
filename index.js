"use strict";

const { AlfenApi, mapAlfenData } = require("./alfen-api");

// doimus-alfen — local integration for Alfen Eve NG9xx charging stations over
// Modbus TCP (station unit 200, socket units 1 and 2). No account or cloud.

const MIN_POLL_MS = 2000;
const MAX_POLL_CONFIG_MS = 300000;
const DEFAULT_POLL_MS = 10000;
const RENEW_LEAD_S = 10;

const CAPABILITIES = [
  "on", "online", "outlet_in_use", "connector_status", "charging", "error",
  "power", "current", "voltage", "lifetime_energy_kwh", "max_current",
  "min_current", "max_current_limit", "phase_mode", "board_temperature",
  "firmware_version",
];

const UI_DESCRIPTOR = {
  sections: [
    {
      title: "EV Charger",
      rows: [
        { type: "toggle", key: "on", label: "Charging" },
        {
          type: "stepper",
          key: "max_current",
          label: "Max current",
          min_key: "min_current",
          max_key: "max_current_limit",
          step: 0.1,
          unit: "A",
        },
        {
          type: "segment",
          key: "phase_mode",
          label: "Phase mode",
          options: [
            { value: 1, label: "1 phase" },
            { value: 3, label: "3 phases" },
          ],
        },
        { type: "value", key: "connector_status", label: "Status" },
        { type: "value", key: "power", label: "Power", unit: "W" },
        { type: "value", key: "current", label: "Current", unit: "A" },
        { type: "value", key: "voltage", label: "Voltage", unit: "V" },
        { type: "value", key: "lifetime_energy_kwh", label: "Lifetime energy", unit: "kWh" },
        { type: "value", key: "board_temperature", label: "Board temperature", unit: "°C" },
        { type: "value", key: "firmware_version", label: "Firmware" },
      ],
    },
  ],
};

let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let log = (level, message) => {};

const defaultClientFactory = (cfg) => new AlfenApi(cfg.ip, { port: cfg.port });
let makeClient = defaultClientFactory;

// deviceId -> { socket, name, maxCurrentLimit, heldSetpoint, offlineLogged }
const devices = new Map();

function safeId(value) {
  return String(value == null ? "" : value).trim().replace(/[^A-Za-z0-9_-]/g, "-") || "charger";
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const configuredSeconds = Number(cfg.pollInterval);
  const pollMs =
    Number.isFinite(configuredSeconds) && configuredSeconds > 0
      ? Math.max(MIN_POLL_MS, Math.min(MAX_POLL_CONFIG_MS, configuredSeconds * 1000))
      : DEFAULT_POLL_MS;
  return {
    ip: String(cfg.ip || "").trim(),
    port: Number(cfg.port) || 502,
    pollMs,
  };
}

function deviceName(identity, socketCount, socket) {
  const base =
    (identity && identity.name && identity.name.trim()) ||
    (identity && identity.serial ? `Alfen ${identity.serial}` : "Alfen Charger");
  return socketCount > 1 ? `${base} S${socket}` : base;
}

function failDevice(current, deviceId, meta, err) {
  const message = err && err.message ? err.message : String(err);
  if (!meta.offlineLogged) {
    log("warn", `Read failed for ${meta.name}: ${message}`);
    meta.offlineLogged = true;
  } else {
    log("debug", `Read failed for ${meta.name}: ${message}`);
  }
  try {
    current.api.updateDeviceState(deviceId, {
      online: false,
      connector_status: "offline",
    });
  } catch (_) {}
}

async function registerDevices(current, api) {
  const client = current.client;
  const identity = await client.readIdentity();
  const station = await client.readStation();
  current.identity = identity;
  const socketCount = station.socketCount === 2 ? 2 : 1;

  for (let socket = 1; socket <= socketCount; socket++) {
    const socketData = await client.readSocket(socket);
    const state = mapAlfenData(identity, station, socketData);
    const deviceId = `alfen-${safeId(identity.serial || current.cfg.ip)}-s${socket}`;
    const name = deviceName(identity, socketCount, socket);
    devices.set(deviceId, {
      socket,
      name,
      maxCurrentLimit: state.max_current_limit,
      heldSetpoint: null,
      offlineLogged: false,
    });
    api.registerDevice({
      id: deviceId,
      name,
      type: "car_charger",
      capabilities: CAPABILITIES,
      state,
      metadata: { icon: "car_charger", ui: UI_DESCRIPTOR },
    });
    log("info", `Registered charger ${name} (${identity.serial || current.cfg.ip}, socket ${socket})`);
  }
}

async function renewHeldSetpoint(current, meta, socketData) {
  if (meta.heldSetpoint === null) return;
  const read = socketData.maxCurrent;
  const valid = socketData.validTime;
  if (
    valid !== null &&
    valid > 0 &&
    read !== null &&
    Math.abs(read - meta.heldSetpoint) > 0.05
  ) {
    meta.heldSetpoint = null; // another client wrote a new setpoint
    return;
  }
  const lead = Math.ceil(current.pollMs / 1000) + RENEW_LEAD_S;
  if (valid === null || valid <= lead) {
    try {
      await current.client.writeMaxCurrent(meta.socket, meta.heldSetpoint);
      log("debug", `Renewed max current setpoint ${meta.heldSetpoint} A for ${meta.name}`);
    } catch (err) {
      log("debug", `Setpoint renew failed for ${meta.name}: ${err.message || err}`);
    }
  }
}

async function pollOnce(api) {
  const current = active;
  if (!current || current.stopped || current.polling || !api) return;
  if (!current.client || !devices.size) return;
  current.polling = true;
  try {
    let station;
    try {
      station = await current.client.readStation();
    } catch (err) {
      for (const [deviceId, meta] of devices) failDevice(current, deviceId, meta, err);
      return;
    }
    for (const [deviceId, meta] of devices) {
      if (current.stopped) return;
      try {
        const socketData = await current.client.readSocket(meta.socket);
        const state = mapAlfenData(current.identity, station, socketData);
        meta.maxCurrentLimit = state.max_current_limit;
        meta.offlineLogged = false;
        api.updateDeviceState(deviceId, state);
        await renewHeldSetpoint(current, meta, socketData);
      } catch (err) {
        failDevice(current, deviceId, meta, err);
      }
    }
  } finally {
    current.polling = false;
  }
}

function scheduleNext(current) {
  if (!current || current.stopped) return;
  current.timer = setTimeout(async () => {
    current.timer = null;
    if (current.stopped) return;
    await pollOnce(savedApi);
    scheduleNext(current);
  }, current.pollMs);
  current.timer.unref(); // a pending poll must not keep the process alive
}

function pollSoon() {
  setTimeout(() => {
    pollOnce(savedApi).catch(() => {});
  }, 2500).unref();
}

async function testConfig() {
  const cfg = readConfig(savedApi && typeof savedApi.getConfig === "function" ? savedApi.getConfig() : {});
  if (!cfg.ip) return { ok: false, message: "Set the charging station IP address first." };
  try {
    const client = makeClient(cfg);
    const identity = await client.readIdentity();
    const station = await client.readStation();
    const socketCount = station.socketCount === 2 ? 2 : 1;
    const name = (identity.name && identity.name.trim()) || identity.serial || "Alfen charger";
    return { ok: true, message: `Connected — ${name} (${socketCount} socket(s)).` };
  } catch (err) {
    return { ok: false, message: `Could not reach ${cfg.ip}: ${err.message || err}` };
  }
}

async function handleAction(action) {
  if (action === "testConfig") return testConfig();
  throw new Error(`unknown action: ${action}`);
}

async function handleCommand(deviceId, key, value) {
  const current = active;
  if (!current || current.stopped || !current.client) return;
  const meta = devices.get(deviceId);
  if (!meta) return;

  try {
    if (key === "on") {
      const target = value ? meta.maxCurrentLimit || 32 : 0;
      await current.client.writeMaxCurrent(meta.socket, target);
      meta.heldSetpoint = target;
      try {
        current.api.updateDeviceState(deviceId, { on: Boolean(value), max_current: target });
      } catch (_) {}
    } else if (key === "max_current") {
      if (value === null || value === undefined || value === "") {
        throw new Error("Invalid current value");
      }
      const requested = Number(value);
      if (!Number.isFinite(requested)) throw new Error("Invalid current value");
      const max = meta.maxCurrentLimit || 32;
      const capped =
        requested <= 0
          ? 0
          : Math.max(6, Math.min(max, Math.round(requested * 10) / 10));
      await current.client.writeMaxCurrent(meta.socket, capped);
      meta.heldSetpoint = capped;
      try {
        current.api.updateDeviceState(deviceId, { max_current: capped, on: capped > 0 });
      } catch (_) {}
    } else if (key === "phase_mode") {
      const mode = Number(value);
      if (mode !== 1 && mode !== 3) throw new Error("Invalid phase mode");
      await current.client.writePhaseMode(meta.socket, mode);
      try {
        current.api.updateDeviceState(deviceId, { phase_mode: mode });
      } catch (_) {}
    } else {
      return;
    }
    pollSoon();
  } catch (err) {
    log("warn", `${key} failed for ${meta.name}: ${err.message || err}`);
    throw err;
  }
}

async function start(config, api) {
  stop();
  savedApi = api;
  log = (level, message) => api.log(level, `[Alfen] ${message}`);
  disposeAction = api.onAction(handleAction);
  disposeCommand = api.onCommand(handleCommand);

  const cfg = readConfig(config);
  const current = {
    api,
    cfg,
    client: null,
    identity: null,
    pollMs: cfg.pollMs,
    timer: null,
    polling: false,
    stopped: false,
  };
  active = current;

  if (!cfg.ip) {
    log("error", "Set the charging station IP address in the plugin settings.");
    return;
  }

  try {
    current.client = makeClient(cfg);
    await registerDevices(current, api);
  } catch (err) {
    log("error", `Could not load charger: ${err.message || err}`);
    return;
  }
  if (current.stopped) return;

  scheduleNext(current);
  log("info", "Plugin started");
}

async function setConfig(config) {
  const api = savedApi;
  if (!api) return;
  stop();
  await start(config, api);
}

function stop() {
  if (active) {
    active.stopped = true; // a late poll can no longer re-arm a timer or publish
    if (active.timer) clearTimeout(active.timer);
    active = null;
  }
  if (disposeCommand) {
    try {
      disposeCommand();
    } catch (_) {}
    disposeCommand = null;
  }
  if (disposeAction) {
    try {
      disposeAction();
    } catch (_) {}
    disposeAction = null;
  }
  devices.clear();
  savedApi = null;
  log = () => {};
}

// Test seam: swap the transport factory. Never called by the hub.
function __setClientFactory(factory) {
  makeClient = factory || defaultClientFactory;
}

function __pollOnce() {
  return pollOnce(savedApi);
}

module.exports = {
  start,
  setConfig,
  stop,
  __setClientFactory,
  __pollOnce,
};
