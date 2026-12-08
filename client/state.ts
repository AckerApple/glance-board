import { array } from "taggedjs";
import type {
  SportsState,
  DailySleepSchedule,
  CalendarEvent,
  CalendarOption,
  CalendarStatus,
  DisplayStatus,
  ICloudCalendarOption,
  ICloudCalendarStatus,
  LocationData,
  RotationPayload
} from "./types.js";

export interface RotationState {
  payload?: RotationPayload;
  currentCardId?: string;
  paused?: boolean;
  progress?: number;
  error?: string;
}

export interface HardwareState {
  status?: DisplayStatus;
  autoSend: boolean;
  intensity: number;
  sleeping: boolean;
  busy: boolean;
}

export interface SleepSetupState extends DailySleepSchedule {
  timeZone: string;
  loaded: boolean;
  busy: boolean;
  message: string;
}

export interface LocationState {
  location: LocationData;
  message: string;
  busy: boolean;
}

export interface CalendarState {
  discoveryState?: "idle" | "loading" | "ready" | "error";
  discoveryError?: string;
  setupUrl?: string;
  disconnecting?: boolean;
  status: CalendarStatus;
  calendars: CalendarOption[];
  events: CalendarEvent[];
  message: string;
  busy: boolean;
}

export interface ICloudCalendarState {
  status: ICloudCalendarStatus;
  calendars: ICloudCalendarOption[];
  events: CalendarEvent[];
  message: string;
  busy: boolean;
}

export const rotation$ = array<RotationState>([{}]);
export const hardware$ = array<HardwareState>([{
  autoSend: false,
  intensity: 1,
  sleeping: false,
  busy: false
}]);
export const sleepSetup$ = array<SleepSetupState>([{
  enabled: false, sleepTime: "", wakeTime: "", timeZone: "", loaded: false, busy: false,
  message: "Loading sleep schedule…"
}]);
export function updateSleepSetup(patch: Partial<SleepSetupState>): void {
  sleepSetup$[0] = { ...sleepSetup$[0], ...patch };
}

export const location$ = array<LocationState>([{
  location: {},
  message: "Location: loading...",
  busy: false
}]);
export const calendar$ = array<CalendarState>([{
  status: {},
  calendars: [],
  events: [],
  message: "Calendar: checking setup...",
  busy: false
}]);
export const icloudCalendar$ = array<ICloudCalendarState>([{
  status: {},
  calendars: [],
  events: [],
  message: "iCloud Calendar: checking setup...",
  busy: false
}]);

export function updateRotation(patch: Partial<RotationState>): void {
  rotation$[0] = { ...rotation$[0], ...patch };
}

export function updateHardware(patch: Partial<HardwareState>): void {
  hardware$[0] = { ...hardware$[0], ...patch };
}

export function updateLocation(patch: Partial<LocationState>): void {
  location$[0] = { ...location$[0], ...patch };
}

export function updateCalendar(patch: Partial<CalendarState>): void {
  calendar$[0] = { ...calendar$[0], ...patch };
}

export function updateICloudCalendar(patch: Partial<ICloudCalendarState>): void {
  icloudCalendar$[0] = { ...icloudCalendar$[0], ...patch };
  pruneStaleICloudSections();
}

function pruneStaleICloudSections(): void {
  if (typeof document === "undefined") return;
  const prune = () => {
    const sections = Array.from(document.querySelectorAll('[aria-labelledby="icloudCalendarTitle"]'));
    for (const section of sections.slice(0, -1)) section.remove();
  };
  window.requestAnimationFrame(prune);
  window.setTimeout(prune, 50);
  window.setTimeout(prune, 250);
}

export const sports$ = array<SportsState>([{ selected: [], favorites: [], teams: [], league: "nfl", query: "", busy: false, loading: false, message: "Loading sports settings…" }]);
export function updateSports(patch: Partial<SportsState>): void { sports$[0] = { ...sports$[0], ...patch }; }
