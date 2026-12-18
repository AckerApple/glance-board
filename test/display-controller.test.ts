import assert from "node:assert/strict";
import test from "node:test";
import { DotMatrixController, DotMatrixDisplayHardware } from "../src/server/display.js";
import { PixelMatrix } from "../src/matrix/core16x96.js";
import { NormalizedDisplayCard, NormalizedGameScore } from "../src/rotation/types.js";

class FakeDisplay implements DotMatrixDisplayHardware {
  intensity = 1;
  connected = false;
  connectCalls = 0;
  disconnectCalls = 0;
  onDisconnect: (() => void) | undefined;
  sendMatrixImpl: () => Promise<void> = async () => undefined;
  frames: PixelMatrix[] = [];
  animationCalls = 0;

  async connect(): Promise<void> {
    this.connectCalls += 1;
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls += 1;
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async sendMatrix(_matrix: PixelMatrix, _label?: string): Promise<void> {
    this.frames.push(_matrix);
    await this.sendMatrixImpl();
  }

  async sendMatrixQuick(_matrix: PixelMatrix, _label?: string): Promise<void> {}

  async sendMatrices(_matrices: PixelMatrix[], _label?: string, _frameDelayMs?: number | number[]): Promise<void> { this.animationCalls++; }

  async sendMatrixSequence(_matrices: PixelMatrix[], _label?: string, _frameDelayMs?: number): Promise<void> { this.animationCalls++; }

  async confirmMatrix(_matrix: PixelMatrix, _label?: string, _delayMs?: number): Promise<void> {}

  triggerUnexpectedDisconnect(): void {
    this.connected = false;
    this.onDisconnect?.();
  }
}

test("sending state is treated as connected for reconnect suppression", async () => {
  const fake = new FakeDisplay();
  let releaseSend: (() => void) | undefined;
  fake.sendMatrixImpl = () => new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  const controller = createController(fake);

  await controller.connect();
  const sendPromise = controller.sendGame(testGame());
  await Promise.resolve();

  assert.equal(controller.snapshot().status, "sending");
  assert.equal(controller.isConnectedOrSending(), true);

  releaseSend?.();
  const status = await sendPromise;
  assert.equal(status.status, "connected");
});

test("unexpected disconnect clears connected-or-sending state and allows reconnect", async () => {
  const fake = new FakeDisplay();
  const controller = createController(fake);

  await controller.connect();
  fake.triggerUnexpectedDisconnect();

  assert.equal(controller.snapshot().status, "error");
  assert.equal(controller.isConnectedOrSending(), false);

  const status = await controller.connect();
  assert.equal(status.status, "connected");
  assert.equal(fake.connectCalls, 2);
});

test("physical disconnect during send clears connected-or-sending state", async () => {
  const fake = new FakeDisplay();
  let releaseSend: (() => void) | undefined;
  fake.sendMatrixImpl = () => new Promise<void>((resolve) => {
    releaseSend = resolve;
  });
  const controller = createController(fake);

  await controller.connect();
  const sendPromise = controller.sendGame(testGame());
  await Promise.resolve();

  assert.equal(controller.snapshot().status, "sending");
  fake.connected = false;
  assert.equal(controller.isConnectedOrSending(), false);
  assert.equal(controller.snapshot().status, "error");

  releaseSend?.();
  const status = await sendPromise;
  assert.equal(status.status, "error");
});

test("failed send disconnects display and leaves reconnect eligible", async () => {
  const fake = new FakeDisplay();
  fake.sendMatrixImpl = async () => {
    throw new Error("write failed");
  };
  const controller = createController(fake);

  await controller.connect();
  const status = await controller.sendGame(testGame());

  assert.equal(status.status, "error");
  assert.equal(fake.disconnectCalls, 1);
  assert.equal(controller.isConnectedOrSending(), false);
});

test("scheduled sleep blanks after an in-flight send, suppresses queued sends, and reblanks reconnects", async () => {
  const fake = new FakeDisplay();
  const controller = createController(fake);
  await controller.connect();
  controller.setAutoSend(true);
  controller.setIntensity(0.6);
  let release = () => {};
  fake.sendMatrixImpl = () => new Promise<void>(resolve => { release = resolve; });
  const inFlight = controller.sendGame(testGame());
  await Promise.resolve();
  const queued = controller.sendGame(testGame());
  const sleeping = controller.setSleeping(true);
  fake.sendMatrixImpl = async () => {};
  release();
  await Promise.all([inFlight, queued, sleeping]);

  assert.equal(fake.frames.length, 2);
  assert.ok(fake.frames[0].flat().some(pixel => pixel !== "off"));
  assert.ok(fake.frames[1].flat().every(pixel => pixel === "off"));
  assert.equal(controller.snapshot().sleeping, true);
  fake.triggerUnexpectedDisconnect();
  await controller.connect();
  assert.equal(fake.frames.length, 3);
  assert.ok(fake.frames[2].flat().every(pixel => pixel === "off"));
  await controller.setSleeping(true);
  assert.equal(fake.frames.length, 3);

  await controller.setSleeping(false);
  await controller.sendGame(testGame());
  assert.ok(fake.frames[3].flat().some(pixel => pixel !== "off"));
  assert.equal(controller.snapshot().intensity, 0.6);
  assert.equal(controller.snapshot().autoSend, true);
});

function createController(fake: FakeDisplay): DotMatrixController {
  return new DotMatrixController(
    { deviceName: "FakeDisplay" },
    (options) => {
      fake.onDisconnect = options.onDisconnect;
      return fake;
    }
  );
}

function testGame(): NormalizedGameScore {
  return {
    status: "live",
    league: "NBA",
    awayTeam: { name: "Away", abbreviation: "AWY", score: 1 },
    homeTeam: { name: "Home", abbreviation: "HME", score: 2 },
    displayLines: ["AWY 1", "HME 2"]
  };
}

test("cancelled send fails its caller without changing the status of the recovered link", async () => {
  const fake = new FakeDisplay();
  const controller = createController(fake);
  await controller.connect();

  let rejectOld!: (error: Error) => void;
  fake.sendMatrixImpl = () => new Promise((_resolve, reject) => { rejectOld = reject; });
  const oldSend = controller.sendGame(testGame());
  await Promise.resolve();
  const oldQueued = controller.sendGame(testGame());

  fake.triggerUnexpectedDisconnect();
  assert.equal((await controller.connect()).status, "connected");
  fake.sendMatrixImpl = async () => {};
  rejectOld(new Error("old write failed after reconnect"));
  assert.equal((await oldSend).status, "error");
  assert.equal((await oldQueued).status, "error");
  assert.equal(fake.frames.length, 1);
  assert.equal(controller.snapshot().status, "connected");
  assert.equal(fake.disconnectCalls, 0);
});

test("first post-reconnect rotation paints a static card before resuming transitions", async () => {
  const fake = new FakeDisplay();
  const controller = createController(fake);
  await controller.connect();
  await controller.sendCard(testCard("before"));

  fake.triggerUnexpectedDisconnect();
  await controller.connect();
  assert.equal((await controller.sendCardTransition(testCard("before"), testCard("redraw"))).status, "connected");
  assert.equal(fake.frames.length, 2);
  assert.equal(fake.animationCalls, 0);
  assert.ok(fake.frames[1].flat().some(pixel => pixel !== "off"));

  assert.equal((await controller.sendCardTransition(testCard("redraw"), testCard("next"))).status, "connected");
  assert.equal(fake.animationCalls, 1);
});

function testCard(id: string): NormalizedDisplayCard {
  return {
    id, type: "date-time", enabled: true, title: id, status: "no_game",
    readableLines: [id], matrixLines: [id]
  };
}
