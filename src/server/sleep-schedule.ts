import { readJsonFile, writeJsonFile } from "./local-config.js";

const SETTINGS_FILE = "sleep-schedule.json";
const TIME_PATTERN = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface DailySleepSchedule {
  enabled: boolean;
  sleepTime: string;
  wakeTime: string;
}

export interface SleepScheduleStatus extends DailySleepSchedule {
  timeZone: string;
  sleeping: boolean;
}

const DEFAULT_SCHEDULE: DailySleepSchedule = { enabled: false, sleepTime: "22:00", wakeTime: "07:00" };

export class SleepScheduleError extends Error {}

export function readSchedule(value: unknown): DailySleepSchedule {
  const { enabled, sleepTime, wakeTime } = (value ?? {}) as Partial<DailySleepSchedule>;
  if (typeof enabled !== "boolean" || typeof sleepTime !== "string" || typeof wakeTime !== "string"
      || !TIME_PATTERN.test(sleepTime) || !TIME_PATTERN.test(wakeTime)) {
    throw new SleepScheduleError("Choose a valid sleep time and wake time.");
  }
  if (sleepTime === wakeTime) throw new SleepScheduleError("Sleep and wake times must be different.");
  return { enabled, sleepTime, wakeTime };
}

const WARNING_WINDOW_MS = 5 * 60_000;

function sleepWindow(schedule: DailySleepSchedule, date: Date, offset: number): { start: number; end: number } {
  const localTime = (dayOffset: number, time: string) => {
    const [hours, minutes] = time.split(":").map(Number);
    // On DST folds use the first occurrence; a skipped time moves by the gap.
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + dayOffset, hours, minutes).getTime();
  };
  return {
    start: localTime(offset, schedule.sleepTime),
    end: localTime(offset + Number(schedule.wakeTime < schedule.sleepTime), schedule.wakeTime)
  };
}

export function isScheduledSleep(schedule: DailySleepSchedule, now: Date): boolean {
  if (!schedule.enabled || schedule.sleepTime === schedule.wakeTime) return false;
  const instant = now.getTime();
  return [-1, 0].some(offset => {
    const { start, end } = sleepWindow(schedule, now, offset);
    return instant >= start && instant < end;
  });
}

export function scheduledSleepCountdown(schedule: DailySleepSchedule, now: Date) {
  if (!schedule.enabled || schedule.sleepTime === schedule.wakeTime || isScheduledSleep(schedule, now)) return undefined;
  const instant = now.getTime();
  // The window can cross midnight, e.g. 11:58 p.m. for a 12:01 a.m. sleep.
  for (const offset of [0, 1]) {
    const { start, end } = sleepWindow(schedule, now, offset);
    const remaining = start - instant;
    if (end > start && remaining > 0 && remaining <= WARNING_WINDOW_MS) {
      return { sleepAt: start, secondsRemaining: Math.ceil(remaining / 1000) };
    }
  }
  return undefined;
}

export class SleepSchedule {
  private settings = DEFAULT_SCHEDULE;
  private pendingSave = Promise.resolve();

  constructor(private readonly now = () => new Date()) {}

  async load(): Promise<void> {
    const stored = await readJsonFile<unknown>(SETTINGS_FILE, null);
    try {
      this.settings = stored === null ? DEFAULT_SCHEDULE : readSchedule(stored);
    } catch (error) {
      if (!(error instanceof SleepScheduleError)) throw error;
      this.settings = DEFAULT_SCHEDULE;
    }
  }

  isSleeping(): boolean {
    return isScheduledSleep(this.settings, this.now());
  }

  countdown() {
    return scheduledSleepCountdown(this.settings, this.now());
  }

  status(): SleepScheduleStatus {
    return {
      ...this.settings,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      sleeping: this.isSleeping()
    };
  }

  async save(value: unknown): Promise<void> {
    const next = readSchedule(value);
    const task = this.pendingSave.then(async () => {
      await writeJsonFile(SETTINGS_FILE, next);
      this.settings = next;
    });
    this.pendingSave = task.catch(() => undefined);
    await task;
  }
}
