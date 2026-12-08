import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DotMatrixDisplayHardware } from "../src/server/display.js";
import type { PixelMatrix } from "../src/matrix/core16x96.js";

test("sleep HTTP routes, transient countdown on fake BLE, persisted restart, pause and wake", async () => {
  const cwd = process.cwd();
  const dir = await mkdtemp(path.join(tmpdir(), "glance-sleep-"));
  const originalFetch = globalThis.fetch;
  const realFetch = globalThis.fetch.bind(globalThis);
  let close: (() => Promise<void>) | undefined;
  try {
    process.chdir(dir);
    await mkdir("config");
    await writeFile("config/browser-form-settings.json", JSON.stringify({ autoSendRotation: false, displayIntensity: 0.6 }));
    await writeFile("config/display-items.json", JSON.stringify({
      rotationSeconds: 30, items: [{ id: "clock", type: "date-time", enabled: true }]
    }));
    globalThis.fetch = async (input, init) => {
      if (String(input).startsWith("http://localhost:")) return realFetch(input, init);
      throw new Error("External network disabled for test");
    };
    const { startRotatingDisplayServer } = await import("../src/server/server.js");
    const { DotMatrixController } = await import("../src/server/display.js");
    let clock = new Date(2026, 11, 8, 21, 54);
    let base = "";
    let frames: PixelMatrix[] = [];

    async function start() {
      frames = [];
      let connected = false;
      const fake: DotMatrixDisplayHardware = {
        intensity: 1,
        async connect() { connected = true; },
        async disconnect() { connected = false; },
        isConnected: () => connected,
        async sendMatrix(matrix) { frames.push(matrix); },
        async sendMatrixQuick(matrix) { frames.push(matrix); },
        async sendMatrices(matrices) { frames.push(...matrices); },
        async sendMatrixSequence(matrices) { frames.push(...matrices); },
        async confirmMatrix(matrix) { frames.push(matrix); }
      };
      const display = new DotMatrixController({ deviceName: "Fake sleep test" }, () => fake);
      // Real queue and static writes, without waiting for appliance boot animations.
      display.sendCardTransition = (_current, next) => display.sendCard(next);
      const server = await startRotatingDisplayServer(0, { display, now: () => clock });
      base = server.url;
      close = server.close;
    }

    const post = (pathname: string, body: unknown) => fetch(base + pathname, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const status = async () => (await fetch(base + "/api/display/status")).json();
    const settings = async () => (await fetch(base + "/api/sleep-schedule")).json();
    const rotation = async () => (await (await fetch(base + "/api/rotation")).json()).rotation;
    const countdown = async () => {
      const snapshot = await rotation();
      return snapshot.cards.find((card: { type: string }) => card.type === "sleep-countdown");
    };
    const allDark = (matrix: PixelMatrix) => matrix.every(row => row.every(pixel => pixel === "off"));
    const until = async (ready: () => boolean | Promise<boolean>) => {
      for (let i = 0; i < 140; i++) {
        if (await ready()) return;
        await delay(40);
      }
      assert.fail("Timed out waiting for a board state change");
    };

    await start();
    assert.equal((await settings()).enabled, false);
    const schedule = { enabled: true, sleepTime: "22:00", wakeTime: "07:00" };
    const saved = await post("/api/sleep-schedule", schedule);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).sleeping, false);
    assert.equal((await post("/api/sleep-schedule", { ...schedule, wakeTime: "22:00" })).status, 400);
    assert.deepEqual(JSON.parse(await readFile("config/sleep-schedule.json", "utf8")), schedule);
    await until(async () => (await status()).status === "connected");

    assert.equal(await countdown(), undefined);
    clock = new Date(2026, 11, 8, 21, 55);
    assert.deepEqual((await countdown()).matrixLines, ["SLEEP IN", "5:00"]);
    assert.equal((await rotation()).items.some((item: { type: string }) => item.type === "sleep-countdown"), false);

    clock = new Date(2026, 11, 8, 21, 58, 42);
    assert.deepEqual((await countdown()).matrixLines, ["SLEEP IN", "1:18"]);
    assert.equal((await post("/api/sleep-schedule", { ...schedule, enabled: false })).status, 200);
    assert.equal(await countdown(), undefined);
    assert.equal((await post("/api/sleep-schedule", schedule)).status, 200);
    assert.equal((await post("/api/display/auto-send", { enabled: true })).status, 200);
    await until(() => frames.length > 0);
    assert.ok(frames[0].slice(0, 8).flat().includes("orange"));
    assert.ok(frames[0].slice(8).flat().includes("yellow"));
    assert.equal((await rotation()).activeCard.type, "sleep-countdown");
    // On the next turn a normal card still plays. The countdown is not a takeover.
    await until(() => frames.length > 1);
    assert.equal((await rotation()).activeCard.id, "clock");

    clock = new Date(2026, 11, 8, 22, 0);
    await until(() => allDark(frames.at(-1)!));
    assert.equal((await status()).sleeping, true);
    assert.equal(await countdown(), undefined);
    assert.equal((await post("/api/display/send-current", {})).status, 409);

    await close?.();
    close = undefined;
    await start();
    assert.equal((await settings()).sleeping, true);
    await until(() => frames.length > 0);
    assert.equal(frames.length, 1);
    assert.equal(allDark(frames[0]), true);
    assert.equal((await post("/api/rotation/pause", { paused: true })).status, 200);
    assert.equal((await post("/api/display/auto-send", { enabled: true })).status, 200);
    clock = new Date(2026, 11, 9, 7, 0);
    await until(async () => !(await status()).sleeping);
    assert.equal(frames.length, 1, "wake must not override manual pause");
    const resumed = await post("/api/rotation/pause", { paused: false });
    assert.equal(resumed.status, 200);
    await until(() => frames.some(frame => !allDark(frame)));
    assert.equal((await status()).intensity, 0.6);
    clock = new Date(2026, 11, 9, 22, 0);
    await until(() => frames.length >= 3 && allDark(frames.at(-1)!));
    const sleepingFrameCount = frames.length;
    clock = new Date(2026, 11, 10, 7, 0);
    await until(() => frames.length > sleepingFrameCount && !allDark(frames.at(-1)!));
    assert.equal((await status()).sleeping, false);
  } finally {
    await close?.();
    globalThis.fetch = originalFetch;
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  }
});
