import assert from "node:assert/strict";
import test from "node:test";
import { BananaBallProvider, BANANA_BALL_SCHEDULE_URL, parseBananaBallSchedule } from "../src/providers/banana-ball.js";
import type { DisplayItemConfig } from "../src/rotation/types.js";

const early = '<li class="bb-event"><div class="bb-event__teams"><img alt="The Savannah Bananas"><img alt="Texas Tailgaters"></div><span class="bb-event__venue-name">Walmart Park</span><span class="bb-event__city">Monterrey, Mexico</span><div class="bb-event__time">7:00pm CST</div></li>';
const row = '<li class="bb-event"><div class="bb-event__teams"><img alt="Loco Beach Coconuts"><img alt="Party Animals"></div><span class="bb-event__venue-name">Toros Mobil Park</span><span class="bb-event__city">Tijuana, Mexico</span><div class="bb-event__time">7:00pm PST</div></li>';
const group = (day: string, content: string) => '<div class="bb-events__group" data-bb-group-month="2027-02"><h3 class="bb-events__date">' + day + '</h3><ul>' + content + '</ul></div>';
const html = group("Friday, February 5", early) + group("Friday, February 12", row)
  + group("Saturday, February 13", row.replace("7:00pm PST", "TBD"));
const config: DisplayItemConfig = { id: "coconuts-next", type: "sports-next-game", enabled: true, league: "banana-ball", teamId: "loco-beach-coconuts" };

test("Banana Ball uses official date groups, venue-local times and team-specific games", async () => {
  let matches = 0;
  let now = new Date("2027-02-13T02:30:00Z"); // Fri 6:30 p.m. in Tijuana
  const provider = new BananaBallProvider(async url => {
    assert.equal(url, BANANA_BALL_SCHEDULE_URL);
    matches++;
    return new Response(html);
  }, () => now);
  assert.equal(parseBananaBallSchedule(html).length, 3);
  const results = await Promise.all([provider.resolve(config), provider.resolve(config)]);
  assert.equal(matches, 1);
  assert.equal(results[0].game?.scheduledDate, "2027-02-12");
  assert.deepEqual(results[0].matrixLines, ["BB 7PM PT", "LBC VS PA"]);
  assert.match(results[0].readableLines[2], /TOROS MOBIL PARK TIJUANA/);
  now = new Date("2027-02-13T03:15:00Z"); // Fri 7:15 p.m. in Tijuana
  const next = await provider.resolve(config);
  assert.equal(next.game?.scheduledDate, "2027-02-13");
  assert.equal(next.game?.scheduledTime, "TBD");
  assert.equal(matches, 1);
  assert.equal((await provider.resolve({ ...config, teamId: "savannah-bananas" })).game, undefined);
  await assert.rejects(provider.resolve({ ...config, type: "sports-live-score" }), /next games/);
});

test("Banana Ball failure never invents a matchup or uses another team's game", async () => {
  const provider = new BananaBallProvider(async () => new Response("<h1>Layout changed</h1>"));
  await assert.rejects(provider.resolve(config), /No recognizable games/);
});
