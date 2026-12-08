import assert from "node:assert/strict";
import test from "node:test";
import { sleepCountdownCard } from "../src/rotation/sleep-countdown-card.js";
import { renderDisplayCardToDisplayMatrix16x96 } from "../src/matrix/matrix.js";
import { isScheduledSleep, readSchedule, scheduledSleepCountdown } from "../src/server/sleep-schedule.js";

const overnight = { enabled: true, sleepTime: "22:00", wakeTime: "07:00" };
const time = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute);

test("daily schedule handles overnight, daytime, and exact boundaries", () => {
  for (const [date, sleeping] of [
    [time(8, 21, 59), false], [time(8, 22, 0), true], [time(8, 23, 59), true],
    [time(9, 0, 0), true], [time(9, 6, 59), true], [time(9, 7, 0), false]
  ] as const) assert.equal(isScheduledSleep(overnight, date), sleeping);

  const daytime = { enabled: true, sleepTime: "09:00", wakeTime: "17:00" };
  assert.equal(isScheduledSleep(daytime, time(9, 8, 59)), false);
  assert.equal(isScheduledSleep(daytime, time(9, 9, 0)), true);
  assert.equal(isScheduledSleep(daytime, time(9, 17, 0)), false);
  assert.equal(isScheduledSleep({ ...overnight, enabled: false }, time(8, 22, 30)), false);
});

test("missing, invalid and identical times are rejected; extra fields aren't persisted", () => {
  for (const payload of [
    null, {}, { ...overnight, enabled: "true" }, { ...overnight, sleepTime: "9:00" },
    { ...overnight, wakeTime: "24:00" }, { ...overnight, wakeTime: "07:60" },
    { ...overnight, wakeTime: overnight.sleepTime }
  ]) assert.throws(() => readSchedule(payload), /Choose a valid|must be different/);
  assert.deepEqual(readSchedule({ ...overnight, sleeping: true }), overnight);
});

test("spring gap and fall repeated hour don't retrigger a boundary", () => {
  const tz = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    const spring = { enabled: true, sleepTime: "22:00", wakeTime: "02:30" };
    assert.equal(isScheduledSleep(spring, new Date("2026-03-08T03:29:00-04:00")), true);
    assert.equal(isScheduledSleep(spring, new Date("2026-03-08T03:30:00-04:00")), false);
    const fall = { enabled: true, sleepTime: "22:00", wakeTime: "01:30" };
    assert.equal(isScheduledSleep(fall, new Date("2026-11-01T01:29:00-04:00")), true);
    assert.equal(isScheduledSleep(fall, new Date("2026-11-01T01:30:00-04:00")), false);
    assert.equal(isScheduledSleep(fall, new Date("2026-11-01T01:05:00-05:00")), false);
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

test("countdown is visible just within five minutes, counts down by seconds, and has a real matrix frame", () => {
  const beforeWindow = new Date(2026, 11, 8, 21, 54, 59, 999);
  assert.equal(scheduledSleepCountdown(overnight, beforeWindow), undefined);
  const first = scheduledSleepCountdown(overnight, time(8, 21, 55));
  assert.deepEqual(first, { sleepAt: time(8, 22, 0).getTime(), secondsRemaining: 300 });
  const tick = scheduledSleepCountdown(overnight, new Date(2026, 11, 8, 21, 59, 57, 700));
  assert.ok(tick);
  assert.equal(tick.secondsRemaining, 3);
  const card = sleepCountdownCard(tick);
  assert.deepEqual(card.matrixLines, ["SLEEP IN", "0:03"]);
  const matrix = renderDisplayCardToDisplayMatrix16x96(card);
  assert.equal(matrix.length, 16);
  assert.ok(matrix.every(row => row.length === 96));
  assert.ok(matrix.slice(0, 8).flat().includes("orange"));
  assert.ok(matrix.slice(8).flat().includes("yellow"));
  assert.equal(scheduledSleepCountdown(overnight, time(8, 22, 0)), undefined);
  assert.equal(scheduledSleepCountdown({ ...overnight, enabled: false }, time(8, 21, 55)), undefined);
});

test("countdown finds tomorrow’s start across midnight and does not warn during an existing sleep", () => {
  const afterMidnight = { enabled: true, sleepTime: "00:01", wakeTime: "07:00" };
  const deadline = time(9, 0, 1).getTime();
  assert.deepEqual(scheduledSleepCountdown(afterMidnight, time(8, 23, 58)), {
    sleepAt: deadline, secondsRemaining: 180
  });
  const nearlyAllDay = { enabled: true, sleepTime: "22:00", wakeTime: "21:58" };
  assert.equal(scheduledSleepCountdown(nearlyAllDay, time(8, 21, 56)), undefined);
  assert.equal(scheduledSleepCountdown(nearlyAllDay, time(8, 21, 58))?.secondsRemaining, 120);
});
