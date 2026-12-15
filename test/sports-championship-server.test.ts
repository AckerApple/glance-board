import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CHAMPIONSHIP_ITEMS } from "../src/rotation/championships.js";
import type { DisplayItemsConfig, RotationDisplayState } from "../src/rotation/types.js";
import type { DotMatrixDisplayHardware } from "../src/server/display.js";
import type { PixelMatrix } from "../src/matrix/core16x96.js";

test("Sports API persists grouped choices, removes active slides and adds only a Banana Ball next-game slide", async () => {
  const cwd = process.cwd();
  const dir = await mkdtemp(path.join(tmpdir(), "glance-championships-"));
  const realFetch = globalThis.fetch;
  let close: (() => Promise<void>) | undefined;
  const now = new Date(2026, 5, 5, 17);
  try {
    process.chdir(dir);
    await mkdir("config");
    await writeFile("config/sports-settings.json", '{"initialized":true}');
    await writeFile("config/display-items.json", JSON.stringify({ rotationSeconds: 12,
      items: [{ id: "clock", type: "date-time", enabled: true }]
    }));
    await writeFile("config/browser-form-settings.json", JSON.stringify({ autoSendRotation: false, displayIntensity: 0.6 }));

    const nhlGame = (id: string, date: Date, state: string) => ({ id, date: date.toISOString(), name: "Carolina at Vegas",
      competitions: [{ status: { type: { state } }, notes: [{ headline: "Stanley Cup Final" }], competitors: [
        { homeAway: "away", team: { abbreviation: "CAR" }, score: "1" },
        { homeAway: "home", team: { abbreviation: "VGK" }, score: "2" }
      ] }] });
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith("http://localhost:")) return realFetch(input, init);
      if (url === "https://bananaball.com/schedule/") return new Response(
        '<div class="bb-events__group" data-bb-group-month="2027-02"><h3 class="bb-events__date">Friday, February 12</h3>' +
        '<li class="bb-event"><img alt="Loco Beach Coconuts"><img alt="Party Animals">' +
        '<span class="bb-event__city">Tijuana, Mexico</span><div class="bb-event__time">7:00pm PST</div></li></div>'
      );
      if (url.includes("/hockey/nhl/scoreboard")) return Response.json({ events: [
        nhlGame("cup-live", now, "in"),
        nhlGame("cup-next", new Date(now.getTime() + 48 * 3600_000), "pre")
      ] });
      return Response.json({ events: [] });
    };
    const { startRotatingDisplayServer } = await import("../src/server/server.js");
    const { DotMatrixController } = await import("../src/server/display.js");
    const frames: PixelMatrix[] = [];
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
    const display = new DotMatrixController({ deviceName: "Fake championship display" }, () => fake);
    const server = await startRotatingDisplayServer(0, { display, now: () => now });
    close = server.close;
    const request = (url: string, body?: unknown) => realFetch(server.url + url, body === undefined ? {} : {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    });
    const rotation = async (response?: Response): Promise<RotationDisplayState> => {
      const result = response ?? await request("/api/rotation");
      assert.equal(result.status, 200);
      return (await result.json()).rotation;
    };
    const set = (id: string, enabled: unknown) => request("/api/sports/championships/enabled", { id, enabled });
    const ids = ["nhl-stanley-cup-live", "nhl-stanley-cup-next"];
    const savedItems = async () => (JSON.parse(await readFile("config/display-items.json", "utf8")) as DisplayItemsConfig).items;
    const initial = await rotation();
    assert.equal(initial.items.filter(item => CHAMPIONSHIP_ITEMS.some(champ => champ.id === item.id) && item.enabled).length, 8);
    assert.deepEqual(initial.cards.map(card => card.id), [...ids, "clock"]);
    assert.equal((await set("clock", false)).status, 400);
    assert.equal((await set("stanley-cup", "false")).status, 400);

    // Show a real Cup frame, pause rotation, then uncheck the active group.
    assert.ok((await request("/api/display/connect", {})).ok);
    assert.ok((await request("/api/rotation/select", { cardId: ids[0] })).ok);
    assert.ok((await request("/api/display/send-current", { cardId: ids[0] })).ok);
    assert.ok((await request("/api/rotation/pause", { paused: true })).ok);
    const frameCount = frames.length;
    const off = await rotation(await set("stanley-cup", false));
    assert.equal(off.paused, true);
    assert.equal(off.activeCard?.id, "clock");
    assert.ok(frames.length > frameCount, "replace the removed frame even while paused");
    assert.deepEqual(off.cards.map(card => card.id), ["clock"]);
    assert.ok((await savedItems()).filter(item => ids.includes(item.id)).every(item => !item.enabled));

    const on = await rotation(await set("stanley-cup", true));
    assert.deepEqual(on.cards.map(card => card.id), [...ids, "clock"]);
    assert.ok((await savedItems()).filter(item => ids.includes(item.id)).every(item => item.enabled));
    assert.equal((await (await request("/api/sports/teams?league=banana-ball")).json()).teams.length, 6);
    const team = { league: "banana-ball", id: "loco-beach-coconuts" };
    assert.equal((await request("/api/sports/teams/add", team)).status, 200);
    const added = await rotation();
    const banana = added.items.filter(item => item.league === team.league);
    assert.equal(banana.length, 1);
    assert.equal(banana[0].type, "sports-next-game");
    assert.equal(added.cards.find(card => card.id === banana[0].id)?.game?.scheduledDate, "2027-02-12");
    assert.equal((await request("/api/sports/teams/remove", team)).status, 200);
    assert.equal((await rotation()).cards.some(card => card.id === banana[0].id), false);
  } finally {
    await close?.();
    globalThis.fetch = realFetch;
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  }
});
