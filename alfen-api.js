"use strict";

const net = require("node:net");

const REQUEST_TIMEOUT_MS = 5000;
const EXCEPTIONS = {
  1: "illegal function",
  2: "illegal data address",
  3: "illegal data value",
  4: "server device failure",
  5: "acknowledge",
  6: "server device busy",
};

function normalizeHost(host) {
  return String(host || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
}

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function regsBuffer(regs) {
  const buf = Buffer.alloc(regs.length * 2);
  for (let i = 0; i < regs.length; i++) buf.writeUInt16BE(regs[i] & 0xffff, i * 2);
  return buf;
}

function decodeString(regs, offset, count) {
  return regsBuffer(regs.slice(offset, offset + count)).toString("utf8").split("\u0000")[0].trim();
}

function decodeFloat32(regs, offset) {
  if (regs[offset] === undefined || regs[offset + 1] === undefined) return null;
  if (regs[offset] === 0xffff && regs[offset + 1] === 0xffff) return null;
  const value = regsBuffer(regs.slice(offset, offset + 2)).readFloatBE(0);
  return Number.isFinite(value) ? value : null;
}

function decodeFloat64(regs, offset) {
  if (regs[offset] === undefined || regs[offset + 3] === undefined) return null;
  if (regs.slice(offset, offset + 4).every((r) => r === 0xffff)) return null;
  const value = regsBuffer(regs.slice(offset, offset + 4)).readDoubleBE(0);
  return Number.isFinite(value) ? value : null;
}

function decodeUint16(regs, offset) {
  if (regs[offset] === undefined || regs[offset] === 0xffff) return null;
  return regs[offset];
}

function decodeUint32(regs, offset) {
  if (regs[offset] === undefined || regs[offset + 1] === undefined) return null;
  if (regs[offset] === 0xffff && regs[offset + 1] === 0xffff) return null;
  return regs[offset] * 65536 + regs[offset + 1];
}

function encodeFloat32(value) {
  const buf = Buffer.alloc(4);
  buf.writeFloatBE(value, 0);
  return [buf.readUInt16BE(0), buf.readUInt16BE(2)];
}

class ModbusTcpClient {
  constructor(host, options = {}) {
    this.host = normalizeHost(host);
    if (!this.host) throw new Error("Set the charger IP address first.");
    this.port = Number(options.port) || 502;
    this._timeout = Number(options.timeoutMs) || REQUEST_TIMEOUT_MS;
    this._tx = 0;
    this._queue = Promise.resolve();
  }

  // Serialize transactions: the charger allows one Modbus connection at a time.
  _serial(run) {
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  _request(unit, pdu) {
    return this._serial(
      () =>
        new Promise((resolve, reject) => {
          const tx = (this._tx = (this._tx + 1) & 0xffff);
          const socket = net.createConnection({ host: this.host, port: this.port });
          let buffer = Buffer.alloc(0);
          let finished = false;
          const finish = (err, value) => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            socket.destroy();
            if (err) reject(err);
            else resolve(value);
          };
          const timer = setTimeout(
            () => finish(new Error("Modbus request timed out")),
            this._timeout,
          );

          socket.on("connect", () => {
            const header = Buffer.alloc(7);
            header.writeUInt16BE(tx, 0);
            header.writeUInt16BE(0, 2);
            header.writeUInt16BE(pdu.length + 1, 4);
            header.writeUInt8(unit, 6);
            socket.write(Buffer.concat([header, pdu]));
          });
          socket.on("data", (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length < 7) return;
            const length = buffer.readUInt16BE(4);
            if (buffer.length < 6 + length) return;
            const respTx = buffer.readUInt16BE(0);
            const protocol = buffer.readUInt16BE(2);
            const respUnit = buffer.readUInt8(6);
            if (protocol !== 0 || respTx !== tx || respUnit !== unit) {
              finish(new Error("Unexpected Modbus response"));
              return;
            }
            const respPdu = buffer.subarray(7, 6 + length);
            if (respPdu[0] & 0x80) {
              const code = respPdu[1] & 0x7f;
              finish(new Error(`Modbus exception: ${EXCEPTIONS[code] || `code ${code}`}`));
              return;
            }
            finish(null, respPdu);
          });
          socket.on("error", (err) =>
            finish(new Error(`Modbus connection failed: ${err.message || err}`)),
          );
          socket.on("close", () => finish(new Error("Modbus connection closed")));
        }),
    );
  }

  async readHolding(unit, address, count) {
    const pdu = Buffer.alloc(5);
    pdu[0] = 0x03;
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(count, 3);
    const resp = await this._request(unit, pdu);
    if (resp[0] !== 0x03) throw new Error(`Unexpected Modbus function ${resp[0]}`);
    const byteCount = resp[1];
    const regs = [];
    for (let i = 0; i < byteCount / 2; i++) regs.push(resp.readUInt16BE(2 + i * 2));
    return regs;
  }

  async writeRegisters(unit, address, values) {
    const pdu = Buffer.alloc(6 + values.length * 2);
    pdu[0] = 0x10;
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(values.length, 3);
    pdu[5] = values.length * 2;
    for (let i = 0; i < values.length; i++) pdu.writeUInt16BE(values[i] & 0xffff, 6 + i * 2);
    const resp = await this._request(unit, pdu);
    if (resp[0] !== 0x10) throw new Error(`Unexpected Modbus function ${resp[0]}`);
  }
}

class AlfenApi {
  constructor(host, options = {}) {
    this.client = new ModbusTcpClient(host, options);
  }

  async readIdentity() {
    const regs = await this.client.readHolding(200, 100, 68);
    return {
      name: decodeString(regs, 0, 17),
      firmwareVersion: decodeString(regs, 23, 17),
      serial: decodeString(regs, 57, 11),
    };
  }

  async readStation() {
    const regs = await this.client.readHolding(200, 1100, 6);
    return {
      activeMaxCurrent: decodeFloat32(regs, 0),
      boardTemperature: decodeFloat32(regs, 2),
      socketCount: decodeUint16(regs, 5),
    };
  }

  async readSocket(socket) {
    const meter = await this.client.readHolding(socket, 300, 46);
    const status = await this.client.readHolding(socket, 1200, 16);
    const energy = await this.client.readHolding(socket, 374, 4);
    return {
      voltage: decodeFloat32(meter, 6),
      current: decodeFloat32(meter, 20),
      power: decodeFloat32(meter, 44),
      powerL1: decodeFloat32(meter, 38),
      mode3State: decodeString(status, 1, 5).toUpperCase(),
      validTime: decodeUint32(status, 8),
      maxCurrent: decodeFloat32(status, 10),
      phases: decodeUint16(status, 15),
      energyDeliveredWh: decodeFloat64(energy, 0),
    };
  }

  async writeMaxCurrent(socket, amps) {
    const value = Number(amps);
    if (!Number.isFinite(value) || (value !== 0 && (value < 6 || value > 32))) {
      throw new Error("Current must be 0 or between 6 and 32 A");
    }
    await this.client.writeRegisters(socket, 1210, encodeFloat32(value));
  }

  async writePhaseMode(socket, mode) {
    const value = Number(mode);
    if (value !== 1 && value !== 3) throw new Error("Phase mode must be 1 or 3");
    await this.client.writeRegisters(socket, 1215, [value]);
  }
}

function mapAlfenData(identity, station, socketData) {
  const info = identity && typeof identity === "object" ? identity : {};
  const st = station && typeof station === "object" ? station : {};
  const s = socketData && typeof socketData === "object" ? socketData : {};
  const mode3 = String(s.mode3State || "").toUpperCase();
  const error = mode3.startsWith("E") || mode3.startsWith("F");
  let status = "unknown";
  if (error) status = "error";
  else if (/^[CD].*2$/.test(mode3)) status = "charging";
  else if (/^[BCD]/.test(mode3)) status = "waiting_for_ev";
  else if (mode3.startsWith("A")) status = "idle";
  const charging = status === "charging";

  const limitRaw =
    typeof st.activeMaxCurrent === "number" && st.activeMaxCurrent > 0
      ? st.activeMaxCurrent
      : 32;
  const maxCurrentLimit = Math.max(6, Math.min(32, round(limitRaw, 1)));
  const maxCurrent =
    typeof s.maxCurrent === "number" ? round(Math.max(0, s.maxCurrent), 1) : null;

  const state = {
    on: maxCurrent !== null && maxCurrent > 0,
    online: true,
    connector_status: status,
    charging,
    error,
    outlet_in_use: status === "charging" || status === "waiting_for_ev",
    min_current: 6,
    max_current_limit: maxCurrentLimit,
  };
  if (maxCurrent !== null) state.max_current = maxCurrent;
  if (s.phases === 1 || s.phases === 3) state.phase_mode = s.phases;
  const power = typeof s.power === "number" ? s.power : s.powerL1;
  if (typeof power === "number") state.power = round(Math.max(0, power), 1);
  if (typeof s.voltage === "number") state.voltage = round(Math.max(0, s.voltage), 1);
  if (typeof s.current === "number") state.current = round(Math.max(0, s.current), 1);
  if (typeof s.energyDeliveredWh === "number") {
    state.lifetime_energy_kwh = round(Math.max(0, s.energyDeliveredWh) / 1000, 2);
  }
  if (typeof st.boardTemperature === "number") {
    state.board_temperature = round(st.boardTemperature, 1);
  }
  if (typeof info.firmwareVersion === "string" && info.firmwareVersion.trim()) {
    state.firmware_version = info.firmwareVersion.trim();
  }
  return state;
}

module.exports = {
  AlfenApi,
  mapAlfenData,
};
