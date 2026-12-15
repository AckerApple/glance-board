export type PixelColor = `#${string}` | "off" | "green" | "blue" | "white" | "orange" | "red" | "yellow" | "purple" | "gray";
export type PixelMatrix = PixelColor[][];

export interface DisplayItem {
  id: string;
  enabled: boolean;
  type?: string;
  categoryId?: string;
  league?: string;
  mode?: string;
  team?: string;
  teamId?: string;
  teamName?: string;
  zip?: string;
  resolved?: boolean;
  error?: string;
  lastUpdated?: string;
  lastUpdatedAgeMinutes?: number;
  refreshIntervalSeconds?: number;
}

export interface DisplayCard {
  id?: string;
  type?: string;
  categoryId?: string;
  title?: string;
  status?: string;
  league?: string;
  readableLines?: string[];
  dotMatrix?: PixelMatrix;
  matrixLines?: string[];
  game?: {
    status?: string;
    period?: number;
    clock?: string;
    scheduledTime?: string;
    scheduledDate?: string;
    eventName?: string;
    shortName?: string;
    league?: string;
    awayTeam?: unknown;
    homeTeam?: unknown;
  };
  moon?: unknown;
  weather?: {
    temperature?: number;
    lowTemperature?: number;
    highTemperature?: number;
    humidity?: number;
    rainNow?: boolean;
    rainWithinTwoHours?: boolean;
    nextRain?: string;
    cloudCover?: number;
    weatherCode?: number;
    isSunny?: boolean;
  };
  internet?: {
    online?: boolean;
    connectionType?: "wifi" | "ethernet" | "unknown";
    interfaceName?: string;
    latencyMs?: number;
    downloadMbps?: number;
    uploadMbps?: number;
    checkedAt?: string;
  };
  dateTime?: unknown;
  calendar?: unknown;
  debug?: Record<string, unknown>;
  raw?: unknown;
  error?: string;
}

export interface RotationPayload {
  fetchedAt: string;
  dotMatrix: PixelMatrix;
  game: {
    status: string;
    displayLines: string[];
  };
  state: {
    error?: string;
    debug?: Record<string, unknown>;
  };
  rotation?: {
    rotationSeconds?: number;
    refreshIntervalSeconds?: number;
    paused?: boolean;
    categories?: DisplayCategory[];
    items?: DisplayItem[];
    cards?: DisplayCard[];
    activeCard?: DisplayCard;
    debug?: Record<string, unknown>;
  };
}

export interface DisplayCategory {
  id: string;
  label: string;
  icon: string;
}

export interface DisplayStatus {
  status: string;
  deviceName: string;
  autoSend: boolean;
  intensity: number;
  sleeping?: boolean;
  lastMessage?: string;
  lastSentAt?: string;
}

export type { DailySleepSchedule, SleepScheduleStatus } from "../src/server/sleep-schedule.js";

export interface LocationData {
  zip?: string;
  city?: string;
  state?: string;
  latitude?: number;
  longitude?: number;
}

export interface CalendarStatus {
  accountEmail?: string;
  displayEnabled?: boolean;
  authenticated?: boolean;
  credentialsConfigured?: boolean;
  credentialsSource?: string;
  missingCredentials?: string[];
  redirectUri?: string;
  selectedCalendarId?: string;
  selectedCalendarIds?: string[];
  selectedCalendarName?: string;
}

export interface CalendarOption {
  id: string;
  summary: string;
  primary?: boolean;
}

export interface CalendarEvent {
  id?: string;
  calendarId?: string;
  calendarName?: string;
  calendarColor?: string;
  title?: string;
  startTime?: string;
  isAllDay?: boolean;
}

export interface ICloudCalendarStatus {
  credentialsConfigured?: boolean;
  connected?: boolean;
  appleId?: string;
  selectedCalendarId?: string;
  selectedCalendarIds?: string[];
  selectedCalendarName?: string;
  eventShowCount?: number;
  provider?: "icloud";
}

export interface ICloudCalendarOption {
  id: string;
  summary: string;
  color?: string;
}

export interface BrowserFormSettings {
  autoSendRotation: boolean;
  displayIntensity: number;
}

export interface SportsTeam { league: import("../src/rotation/types.js").SportsLeague; id: string; name: string; abbreviation: string }
export interface SportsState { selected: SportsTeam[]; favorites: SportsTeam[]; teams: SportsTeam[]; league: SportsTeam["league"]; query: string; busy: boolean; loading: boolean; message: string; championshipMessage?: string }
