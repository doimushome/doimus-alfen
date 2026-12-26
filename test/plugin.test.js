"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const plugin = require("../index");

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const IDENTITY = {
  name: "Eve Single",
  manufacturer: "Alfen",
  firmwareVersion: "6.4.0",
  platformType: "NG9xx",
  serial: "SN12345",
};

function station(socketCount = 1) {
  return {
    activeMaxCurrent: 32,
    boardTemperature: 35.5,
    backofficeConnected: true,
    socketCount,
  };
}

function socketData(overrides = {}) {
  return {
    voltage: 230.1,
    current: 16,
    power: 3700.25,
    powerL1: 3680.5,
    mode3State: "C2",
    actualMaxCurrent: 32,
    validTime: 60,
    maxCurrent: 16,
    safeCurrent: 6,
    phases: 3,
    energyDeliveredWh: 5424260,
    ...overrides,
  };
}

function makeFakeApi() {
  return {
    registered: [],
    updates: [],
    logs: [],
    config: {},
    log(level, msg) {
      this.logs.push({ level, msg });
    },
    registerDevice(device) {
      this.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      this.updates.push({ deviceId, state });
    },
    getConfig() {
      return this.config;
    },
    onCommand(handler) {
      this.commandHandler = handler;
      return () => {
        if (this.commandHandler === handler) this.commandHandler = null;
      };
    },
    onAction(handler) {
      this.actionHandler = handler;
      return () => {
        if (this.actionHandler === handler) this.actionHandler = null;
      };
    },
  };
}

function makeFakeClient({ socketCount = 1, data = socketData() } = {}) {
  const sockets = {};
  for (let n = 1; n <= socketCount; n++) sockets[n] = clone(data);
  return {
    calls: [],
    identity: clone(IDENTITY),
    station: station(socketCount),
    sockets,
    failStation: null,
    failSocket: null,
    async readIdentity() {
      this.calls.push(["identity"]);
      return clone(this.identity);
    },
    async readStation() {
      this.calls.push(["station"]);
      if (this.failStation) throw new Error(this.failStation);
      return clone(this.station);
    },
    async readSocket(socket) {
      this.calls.push(["socket", socket]);
      if (this.failSocket) throw new Error(this.failSocket);
      return clone(this.sockets[socket]);
    },
    async writeMaxCurrent(socket, amps) {
      this.calls.push(["writeMaxCurrent", socket, amps]);
    },
    async writePhaseMode(socket, mode) {
      this.calls.push(["writePhaseMode", socket, mode]);
    },
  };
}

async function setup(config = { ip: "192.168.1.60", pollInterval: 300, port: 502 }, fake = makeFakeClient()) {
  const api = makeFakeApi();
  api.config = config;
  plugin.__setClientFactory(() => fake);
  await plugin.start(config, api);
  return { api, fake };
}

test.afterEach(() => {
  plugin.stop();
  plugin.__setClientFactory(null);
});

test("registers a single-socket charger with controls and state", async () => {
  const { api } = await setup();

  assert.equal(api.registered.length, 1);
  const device = api.registered[0];
  assert.equal(device.id, "alfen-SN12345-s1");
  assert.equal(device.name, "Eve Single");
  assert.equal(device.type, "car_charger");
  for (const key of ["on", "max_current", "phase_mode", "connector_status", "power", "lifetime_energy_kwh"]) {
    assert.ok(device.capabilities.includes(key), `capability ${key}`);
  }
  assert.equal(device.state.connector_status, "charging");
  assert.equal(device.state.power, 3700.3);

  const rows = device.metadata.ui.sections[0].rows;
  assert.equal(rows.find((row) => row.key === "on").type, "toggle");
  const stepper = rows.find((row) => row.key === "max_current");
  assert.equal(stepper.type, "stepper");
  assert.equal(stepper.min_key, "min_current");
  assert.equal(stepper.max_key, "max_current_limit");
  assert.equal(stepper.step, 0.1);
  const segment = rows.find((row) => row.key === "phase_mode");
  assert.equal(segment.type, "segment");
  assert.deepEqual(segment.options.map((o) => o.value), [1, 3]);
});

test("registers a second socket for Eve Double", async () => {
  const fake = makeFakeClient({ socketCount: 2 });
  const { api } = await setup({ ip: "192.168.1.60", pollInterval: 300 }, fake);
  assert.equal(api.registered.length, 2);
  assert.deepEqual(api.registered.map((d) => d.id), ["alfen-SN12345-s1", "alfen-SN12345-s2"]);
  assert.deepEqual(api.registered.map((d) => d.name), ["Eve Single S1", "Eve Single S2"]);
});

test("maps app commands onto the Modbus registers", async () => {
  const { api, fake } = await setup();
  const deviceId = api.registered[0].id;

  await api.commandHandler(deviceId, "on", true);
  await api.commandHandler(deviceId, "on", false);
  await api.commandHandler(deviceId, "max_current", 50);
  await api.commandHandler(deviceId, "max_current", 2);
  await api.commandHandler(deviceId, "max_current", 10.4);
  await api.commandHandler(deviceId, "phase_mode", 3);
  await api.commandHandler(deviceId, "unknown_key", 1);
  await api.commandHandler("other-device", "on", true);

  assert.deepEqual(fake.calls.filter((c) => c[0].startsWith("write")), [
    ["writeMaxCurrent", 1, 32],
    ["writeMaxCurrent", 1, 0],
    ["writeMaxCurrent", 1, 32],
    ["writeMaxCurrent", 1, 6],
    ["writeMaxCurrent", 1, 10.4],
    ["writePhaseMode", 1, 3],
  ]);
  assert.ok(api.updates.some((entry) => entry.state.max_current === 32));
  assert.ok(api.updates.some((entry) => entry.state.max_current === 10.4));
  await assert.rejects(() => api.commandHandler(deviceId, "phase_mode", 2), /Invalid phase mode/);
});

test("renews a held max-current setpoint before it lapses", async () => {
  const { api, fake } = await setup({ ip: "192.168.1.60", pollInterval: 5 });
  const deviceId = api.registered[0].id;
  await api.commandHandler(deviceId, "max_current", 10);
  fake.calls.length = 0;

  // Setpoint still valid with time left: no rewrite.
  fake.sockets[1].maxCurrent = 10;
  fake.sockets[1].validTime = 120;
  await plugin.__pollOnce();
  assert.equal(fake.calls.filter((c) => c[0] === "writeMaxCurrent").length, 0);

  // Setpoint due to lapse: renew it.
  fake.sockets[1].validTime = 5;
  await plugin.__pollOnce();
  assert.equal(fake.calls.filter((c) => c[0] === "writeMaxCurrent").length, 1);
  assert.equal(fake.calls.find((c) => c[0] === "writeMaxCurrent")[2], 10);

  // Another client wrote a different setpoint with time left: drop the hold.
  fake.sockets[1].maxCurrent = 20;
  fake.sockets[1].validTime = 120;
  await plugin.__pollOnce();
  fake.calls.length = 0;
  fake.sockets[1].validTime = 5;
  await plugin.__pollOnce();
  assert.equal(fake.calls.filter((c) => c[0] === "writeMaxCurrent").length, 0);
});

test("polls state and marks the device offline on errors", async () => {
  const { api, fake } = await setup();
  const deviceId = api.registered[0].id;

  fake.sockets[1].mode3State = "B1";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.connector_status, "waiting_for_ev");

  fake.failSocket = "timeout";
  await plugin.__pollOnce();
  assert.equal(api.updates.at(-1).state.online, false);
  assert.equal(api.updates.at(-1).state.connector_status, "offline");
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);

  await plugin.__pollOnce();
  assert.equal(api.logs.filter((entry) => entry.level === "warn").length, 1);
  assert.equal(api.logs.filter((entry) => entry.level === "debug").length, 1);
});

test("command failure is logged and rethrown", async () => {
  const fake = makeFakeClient();
  const { api } = await setup(undefined, fake);
  fake.writeMaxCurrent = async () => {
    throw new Error("Modbus exception: illegal data value");
  };

  await assert.rejects(
    () => api.commandHandler(api.registered[0].id, "on", true),
    /illegal data value/,
  );
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /failed/.test(entry.msg)));
});

test("setConfig tears down the old instance and starts with the new config", async () => {
  const first = makeFakeClient();
  const second = makeFakeClient();
  second.identity.serial = "SN99999";
  second.identity.name = "Eve Double";
  const api = makeFakeApi();
  api.config = { ip: "10.0.0.1", pollInterval: 300 };
  plugin.__setClientFactory((cfg) => (cfg.ip === "10.0.0.2" ? second : first));

  await plugin.start(api.config, api);
  await plugin.setConfig({ ip: "10.0.0.2", pollInterval: 300 });

  assert.equal(api.registered.length, 2);
  assert.equal(api.registered[0].id, "alfen-SN12345-s1");
  assert.equal(api.registered[1].id, "alfen-SN99999-s1");
  assert.equal(api.registered[1].name, "Eve Double");
});

test("testConfig reports the station or a readable failure", async () => {
  const api = makeFakeApi();
  api.config = { ip: "192.168.1.60" };
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(api.config, api);

  const ok = await api.actionHandler("testConfig");
  assert.equal(ok.ok, true);
  assert.match(ok.message, /Eve Single \(1 socket/);

  plugin.stop();
  const apiMissing = makeFakeApi();
  apiMissing.config = {};
  plugin.__setClientFactory(() => makeFakeClient());
  await plugin.start(apiMissing.config, apiMissing);
  const missing = await apiMissing.actionHandler("testConfig");
  assert.equal(missing.ok, false);
  assert.match(missing.message, /IP address/);

  plugin.stop();
  const apiFail = makeFakeApi();
  apiFail.config = { ip: "192.168.1.60" };
  const fake = makeFakeClient();
  fake.failStation = "timeout";
  plugin.__setClientFactory(() => fake);
  await plugin.start(apiFail.config, apiFail);
  const failed = await apiFail.actionHandler("testConfig");
  assert.equal(failed.ok, false);
  assert.match(failed.message, /timeout/);

  await assert.rejects(() => apiFail.actionHandler("nope"), /unknown action/);
});

test("start without an IP logs an error and registers nothing", async () => {
  let created = 0;
  plugin.__setClientFactory(() => {
    created += 1;
    return makeFakeClient();
  });
  const api = makeFakeApi();
  await plugin.start({ pollInterval: 300 }, api);
  assert.equal(created, 0);
  assert.equal(api.registered.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "error"));
});

test("stop is idempotent and disposes handlers", async () => {
  plugin.stop();
  const { api } = await setup();
  assert.ok(api.commandHandler);
  assert.ok(api.actionHandler);
  plugin.stop();
  assert.equal(api.commandHandler, null);
  assert.equal(api.actionHandler, null);
  plugin.stop();
});
