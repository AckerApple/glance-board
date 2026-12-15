import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Peripheral } from "@abandonware/noble";
import { CoolLedUxDisplay, shouldWriteWithoutResponse } from "../src/hardware/coolleduX/CoolLedUxDisplay.js";

test("prefers acknowledged BLE writes when characteristic supports write", () => {
  assert.equal(shouldWriteWithoutResponse(["write", "writeWithoutResponse"]), false);
});

test("uses without-response BLE writes only when acknowledged write is unavailable", () => {
  assert.equal(shouldWriteWithoutResponse(["writeWithoutResponse"]), true);
});

class FakePeripheral extends EventEmitter {
  id = "test-display";
  advertisement = { localName: "CoolLEDUX" };
  rssi = -52;
  connectCalls = 0;
  discoveryCalls = 0;
  connectError?: string;
  hasWritable = true;
  state: Peripheral["state"] = "disconnected";

  connect(callback: (error?: string) => void) {
    this.connectCalls++;
    if (this.state === "connected") return callback("Peripheral already connected");
    if (this.connectError) return callback(this.connectError);
    this.state = "connected";
    callback();
  }

  discoverServices(_uuids: string[], callback: (error: null, services: unknown[]) => void) {
    this.discoveryCalls++;
    callback(null, [{
      uuid: "fff0",
      discoverCharacteristics: (_uuids: string[], done: (error: null, characteristics: unknown[]) => void) =>
        done(null, this.hasWritable ? [{ uuid: "fff1", properties: ["write"] }] : [])
    }]);
  }

  disconnect() {
    this.state = "disconnected";
    this.emit("disconnect");
  }
}

function makeDisplay(peripheral: FakePeripheral, onDisconnect?: () => void, adapter = new EventEmitter()) {
  return new CoolLedUxDisplay(
    { deviceName: "CoolLEDUX", width: 96, height: 16, onDisconnect },
    async () => peripheral as unknown as Peripheral,
    adapter
  );
}

test("recovers the already-connected link after rediscovery and refreshes GATT", async () => {
  const peripheral = new FakePeripheral();
  const adapter = new EventEmitter();
  let disconnects = 0;
  const display = makeDisplay(peripheral, () => disconnects++, adapter);
  await display.connect();
  assert.equal(peripheral.connectCalls, 1);

  // The adapter goes away, but Noble's cached peripheral still reports connected.
  adapter.emit("stateChange", "poweredOff");
  assert.equal(display.isConnected(), false);
  assert.equal(peripheral.listenerCount("disconnect"), 0);
  assert.equal(disconnects, 1);
  adapter.emit("stateChange", "poweredOn");
  await display.connect();
  assert.equal(display.isConnected(), true);
  assert.equal(peripheral.connectCalls, 1);
  assert.equal(peripheral.discoveryCalls, 1);
  await display.connect();
  assert.equal(peripheral.listenerCount("disconnect"), 1);
  peripheral.disconnect();
  assert.equal(disconnects, 2);
  await display.connect();
  assert.equal(peripheral.connectCalls, 2);
  assert.equal(display.isConnected(), true);
  await display.disconnect();
});

test("drops an unusable inherited link so the next attempt can connect fresh", async () => {
  const peripheral = new FakePeripheral();
  peripheral.state = "connected";
  peripheral.hasWritable = false;
  const display = makeDisplay(peripheral);
  await assert.rejects(display.connect(), /No writable BLE characteristics/);
  assert.equal(display.isConnected(), false);
  assert.equal(peripheral.listenerCount("disconnect"), 0);
  peripheral.hasWritable = true;
  await display.connect();
  assert.equal(peripheral.connectCalls, 1);
  assert.equal(display.isConnected(), true);
  await display.disconnect();
});

test("does not treat unrelated connection errors as success", async () => {
  const peripheral = new FakePeripheral();
  peripheral.connectError = "Connection refused";
  const display = makeDisplay(peripheral);
  await assert.rejects(display.connect(), /Connection refused/);
  assert.equal(display.isConnected(), false);
});
