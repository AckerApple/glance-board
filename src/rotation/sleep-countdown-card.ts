import type { NormalizedDisplayCard } from "./types.js";

const SLEEP_COUNTDOWN_ID = "system:sleep-countdown";

export function sleepCountdownCard(info: NonNullable<NormalizedDisplayCard["sleepCountdown"]>): NormalizedDisplayCard {
  const seconds = info.secondsRemaining;
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return {
    id: SLEEP_COUNTDOWN_ID,
    enabled: true,
    type: "sleep-countdown",
    title: "Sleep Countdown",
    status: "scheduled",
    readableLines: ["Display goes to sleep in", duration],
    matrixLines: ["SLEEP IN", duration],
    sleepCountdown: info
  };
}
