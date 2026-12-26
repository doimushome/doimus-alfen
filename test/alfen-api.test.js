"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");

const { AlfenApi, mapAlfenData } = require("../alfen-api");

const IDENTITY = {
  name: "Eve Single",
  firmwareVersion: "6.4.0",
  serial: "SN12345",
};

const STATION = {
  activeMaxCurrent: 32,
  boardTemperature: 35.5,
  socketCount: 1,
};

const SOCKET_DATA = {
  voltage: 230.1,
  current: 16,
  power: 3700.25,
  powerL1: 3680.5,
  mode3State: "C2",
  validTime: 60,
  maxCurrent: 16,
  phases: 3,
  energyDeliveredWh: 5424260,
};

test("mapAlfenData maps a charging socket", () => {
  const state = mapAlfenData(IDENTITY, STATION, SOCKET_DATA);
  assert.equal(state.online, true);
  assert.equal(state.connector_status, "charging");
  assert.equal(state.charging, true);
  assert.equal(state.outlet_in_use, true);
  assert.equal(state.on, true);
  assert.equal(state.error, false);
  assert.equal(state.power, 3700.3);
  assert.equal(state.current, 16);
  assert.equal(state.voltage, 230.1);
  assert.equal(state.lifetime_energy_kwh, 5424.26);
  assert.equal(state.max_current, 16);
  assert.equal(state.min_current, 6);
  assert.equal(state.max_current_limit, 32);
  assert.equal(state.phase_mode, 3);
  assert.equal(state.board_temperature, 35.5);
  assert.equal(state.firmware_version, "6.4.0");
});

test("mapAlfenData maps mode 3 states", () => {
  const waiting = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, mode3State: "B1" });
  assert.equal(waiting.connector_status, "waiting_for_ev");
  assert.equal(waiting.charging, false);
  assert.equal(waiting.outlet_in_use, true);

  const idle = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, mode3State: "A" });
  assert.equal(idle.connector_status, "idle");
  assert.equal(idle.outlet_in_use, false);

  const error = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, mode3State: "E" });
  assert.equal(error.connector_status, "error");
  assert.equal(error.error, true);
  assert.equal(error.outlet_in_use, false);

  const unavailable = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, mode3State: "F" });
  assert.equal(unavailable.connector_status, "error");
  assert.equal(unavailable.error, true);

  const unknown = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, mode3State: "" });
  assert.equal(unknown.connector_status, "unknown");
});

test("mapAlfenData handles setpoint, fallbacks and sparse data", () => {
  const off = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, maxCurrent: 0 });
  assert.equal(off.on, false);
  assert.equal(off.max_current, 0);

  const fallback = mapAlfenData(IDENTITY, STATION, { ...SOCKET_DATA, power: null });
  assert.equal(fallback.power, 3680.5);

  const lowLimit = mapAlfenData(IDENTITY, { ...STATION, activeMaxCurrent: 16 }, SOCKET_DATA);
  assert.equal(lowLimit.max_current_limit, 16);

  const sparse = mapAlfenData({}, {}, {});
  assert.equal(sparse.connector_status, "unknown");
  assert.equal(sparse.on, false);
  assert.equal(sparse.power, undefined);
  assert.equal(sparse.max_current_limit, 32);
});

function float32(value) {
  const b = Buffer.alloc(4);
  b.writeFloatBE(value, 0);
  return [b.readUInt16BE(0), b.readUInt16BE(2)];
}

function float64(value) {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value, 0);
  return [0, 1, 2, 3].map((i) => b.readUInt16BE(i * 2));
}

function putString(regs, offset, count, text) {
  const b = Buffer.alloc(count * 2);
  b.write(text, 0, "utf8");
  for (let i = 0; i < count; i++) regs[offset + i] = b.readUInt16BE(i * 2);
}

function readResponse(regs) {
  const pdu = Buffer.alloc(2 + regs.length * 2);
  pdu[0] = 0x03;
  pdu[1] = regs.length * 2;
  regs.forEach((r, i) => pdu.writeUInt16BE(r & 0xffff, 2 + i * 2));
  return pdu;
}

function startMockStation() {
  const records = { setpoints: [], phases: [] };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 7) {
        const length = buffer.readUInt16BE(4);
        if (buffer.length < 6 + length) return;
        const tx = buffer.readUInt16BE(0);
        const unit = buffer.readUInt8(6);
        const pdu = buffer.subarray(7, 6 + length);
        buffer = buffer.subarray(6 + length);

        let response;
        const fc = pdu[0];
        const address = pdu.readUInt16BE(1);
        const count = pdu.readUInt16BE(3);
        if (fc === 0x03) {
          if (unit === 200 && address === 100 && count === 68) {
            const regs = new Array(68).fill(0);
            putString(regs, 0, 17, IDENTITY.name);
            putString(regs, 23, 17, IDENTITY.firmwareVersion);
            putString(regs, 57, 11, IDENTITY.serial);
            response = readResponse(regs);
          } else if (unit === 200 && address === 1100 && count === 6) {
            const regs = new Array(6).fill(0);
            float32(STATION.activeMaxCurrent).forEach((r, i) => (regs[i] = r));
            float32(STATION.boardTemperature).forEach((r, i) => (regs[2 + i] = r));
            regs[4] = 1;
            regs[5] = STATION.socketCount;
            response = readResponse(regs);
          } else if (unit === 1 && address === 300 && count === 46) {
            const regs = new Array(46).fill(0);
            float32(SOCKET_DATA.voltage).forEach((r, i) => (regs[6 + i] = r));
            float32(SOCKET_DATA.current).forEach((r, i) => (regs[20 + i] = r));
            float32(SOCKET_DATA.powerL1).forEach((r, i) => (regs[38 + i] = r));
            float32(SOCKET_DATA.power).forEach((r, i) => (regs[44 + i] = r));
            response = readResponse(regs);
          } else if (unit === 1 && address === 1200 && count === 16) {
            const regs = new Array(16).fill(0);
            putString(regs, 1, 5, SOCKET_DATA.mode3State);
            float32(32).forEach((r, i) => (regs[6 + i] = r));
            regs[8] = 0;
            regs[9] = SOCKET_DATA.validTime;
            float32(SOCKET_DATA.maxCurrent).forEach((r, i) => (regs[10 + i] = r));
            float32(6).forEach((r, i) => (regs[12 + i] = r));
            regs[14] = 1;
            regs[15] = SOCKET_DATA.phases;
            response = readResponse(regs);
          } else if (unit === 1 && address === 374 && count === 4) {
            const regs = float64(SOCKET_DATA.energyDeliveredWh);
            response = readResponse(regs);
          } else {
            response = Buffer.from([0x83, 0x02]);
          }
        } else if (fc === 0x10) {
          const first = pdu.readUInt16BE(6);
          if (unit === 1 && address === 1210) {
            const value = Buffer.alloc(4);
            value.writeUInt16BE(first, 0);
            value.writeUInt16BE(pdu.readUInt16BE(8), 2);
            records.setpoints.push(value.readFloatBE(0));
            response = Buffer.from([0x10, 0x04, 0xba, 0x00, 0x02]);
          } else if (unit === 1 && address === 1215) {
            records.phases.push(first);
            response = Buffer.from([0x10, 0x04, 0xbf, 0x00, 0x01]);
          } else {
            response = Buffer.from([0x90, 0x02]);
          }
        }
        if (!response) continue;
        const header = Buffer.alloc(7);
        header.writeUInt16BE(tx, 0);
        header.writeUInt16BE(0, 2);
        header.writeUInt16BE(response.length + 1, 4);
        header.writeUInt8(unit, 6);
        socket.write(Buffer.concat([header, response]));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, records, port: server.address().port });
    });
  });
}

test("AlfenApi talks Modbus TCP with a mock station", async () => {
  const mock = await startMockStation();
  const api = new AlfenApi("127.0.0.1", { port: mock.port, timeoutMs: 2000 });
  try {
    const identity = await api.readIdentity();
    assert.equal(identity.name, "Eve Single");
    assert.equal(identity.firmwareVersion, "6.4.0");
    assert.equal(identity.serial, "SN12345");

    const station = await api.readStation();
    assert.equal(station.activeMaxCurrent, 32);
    assert.equal(station.boardTemperature, 35.5);
    assert.equal(station.socketCount, 1);

    const socket = await api.readSocket(1);
    assert.equal(socket.mode3State, "C2");
    assert.ok(Math.abs(socket.voltage - 230.1) < 0.01);
    assert.equal(socket.current, 16);
    assert.ok(Math.abs(socket.power - 3700.25) < 0.01);
    assert.equal(socket.maxCurrent, 16);
    assert.equal(socket.validTime, 60);
    assert.equal(socket.phases, 3);
    assert.equal(socket.energyDeliveredWh, 5424260);

    await api.writeMaxCurrent(1, 16.5);
    await api.writePhaseMode(1, 3);
    assert.deepEqual(mock.records.setpoints, [16.5]);
    assert.deepEqual(mock.records.phases, [3]);

    await assert.rejects(() => api.writeMaxCurrent(1, 3), /0 or between 6 and 32/);
    await assert.rejects(() => api.writePhaseMode(1, 2), /1 or 3/);
    await assert.rejects(() => api.client.readHolding(1, 999, 1), /illegal data address/);
  } finally {
    mock.server.close();
  }
});

test("AlfenApi requires a host", () => {
  assert.throws(() => new AlfenApi(""), /IP address first/);
});
