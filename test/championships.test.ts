import assert from "node:assert/strict";
import test from "node:test";
import { SportsProvider } from "../src/providers/sports-provider.js";
import { isFinalsGame, normalizeEspnEvents } from "../src/providers/espn.js";
import { CHAMPIONSHIP_ITEMS } from "../src/rotation/championships.js";
import { RotationEngine } from "../src/rotation/rotation-engine.js";
import type { DisplayItemConfig, EspnLeague, NormalizedDisplayCard } from "../src/rotation/types.js";

function espnGame(id: string, date: Date, state: string, headline: string) {
  return { id, name: "Away at Home", date: date.toISOString(), competitions: [{
    status: { type: { state } }, notes: [{ headline }], competitors: [
      { homeAway: "away", team: { abbreviation: "AWY", displayName: "Away" }, score: "1" },
      { homeAway: "home", team: { abbreviation: "HME", displayName: "Home" }, score: "2" }
    ]
  }] };
}

const leagues: Array<[EspnLeague, number, string, string]> = [
  ["nba", 6, "NBA Finals - Game 1", "East Finals - Game 7"],
  ["nhl", 6, "Stanley Cup Final - Game 2", "East Final - Game 3"],
  ["nfl", 2, "Super Bowl LX", "AFC Championship"],
  ["mlb", 10, "World Series - Game 1", "ALCS - Game 7"]
];

for (const [league, month, championship, otherRound] of leagues) {
  test(league + " championship slots exclude other rounds and separate live and next", async () => {
    const now = new Date(2026, month - 1, 8, 13);
    const later = new Date(now.getTime() + 3_600_000);
    const expired = new Date(now.getTime() - 3_600_000);
    const onlyUpcoming = [
      espnGame("conference-live", expired, "in", otherRound),
      espnGame("old-final", expired, "post", championship),
      espnGame("conference-next", new Date(now.getTime() + 60000), "pre", otherRound),
      espnGame("championship-scheduled", later, "pre", championship)
    ];
    const payload = { events: onlyUpcoming };
    const normalized = normalizeEspnEvents(league, payload);
    assert.deepEqual(normalized.map(game => isFinalsGame(league, game)), [false, true, false, true]);
    const live = CHAMPIONSHIP_ITEMS.find(item => item.league === league && item.type === "sports-live-score")!;
    const next = CHAMPIONSHIP_ITEMS.find(item => item.league === league && item.type === "sports-next-game")!;
    const provider = new SportsProvider(async input => {
      assert.match(String(input), /[?&]dates=\d{8}(?:&|$)/);
      return Response.json(payload);
    }, () => now);
    assert.equal((await provider.resolve(live)).game, undefined);
    assert.equal((await provider.resolve(next)).game?.id, "championship-scheduled");
    payload.events = [...onlyUpcoming, espnGame("championship-live", now, "in", championship)];
    assert.equal((await provider.resolve(live)).game?.id, "championship-live");
  });
}

test("out-of-season optional championship slots are not requested or rotated", async () => {
  let requested = 0;
  const now = new Date(2026, 7, 10);
  const provider = new SportsProvider(async () => { requested++; throw new Error("Unexpected fetch"); }, () => now);
  const nba = CHAMPIONSHIP_ITEMS.filter(item => item.league === "nba");
  for (const item of nba) assert.equal((await provider.resolve(item)).game, undefined);
  assert.equal(requested, 0);
  const resolve = async (item: DisplayItemConfig): Promise<NormalizedDisplayCard> => ({
    ...item, title: item.id, status: "no_game", readableLines: ["NO GAME"], matrixLines: ["NO GAME"]
  });
  const engine = new RotationEngine({ resolve }, async () => ({ rotationSeconds: 10, items: nba }));
  const rotation = await engine.refresh();
  assert.equal(rotation.items.every(item => item.enabled && !item.resolved), true);
  assert.deepEqual(rotation.cards, []);
  assert.deepEqual((await engine.refresh()).cards, []);
});
