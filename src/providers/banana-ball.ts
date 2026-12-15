import { fitDisplayLine, sanitizeDisplayLines } from "../matrix/text-sanitizer.js";
import type { DisplayItemConfig, NormalizedGameScore } from "../rotation/types.js";

export const BANANA_BALL_SCHEDULE_URL = "https://bananaball.com/schedule/";

export const BANANA_BALL_TEAMS = [
  { id: "savannah-bananas", name: "Savannah Bananas", abbreviation: "SAV" },
  { id: "loco-beach-coconuts", name: "Loco Beach Coconuts", abbreviation: "LBC" },
  { id: "party-animals", name: "Party Animals", abbreviation: "PA" },
  { id: "firefighters", name: "Firefighters", abbreviation: "FIR" },
  { id: "texas-tailgaters", name: "Texas Tailgaters", abbreviation: "TEX" },
  { id: "indianapolis-clowns", name: "Indianapolis Clowns", abbreviation: "IND" }
].map(team => ({ league: "banana-ball" as const, ...team }));

type BananaBallTeam = typeof BANANA_BALL_TEAMS[number];
interface BananaBallGame {
  date: string;
  teams: [BananaBallTeam, BananaBallTeam];
  venue: string;
  city: string;
  time: string;
}

const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const teamsByName = new Map(BANANA_BALL_TEAMS.map(team => [team.name.toLowerCase(), team]));

function plainText(value = ""): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " ", apos: "'" };
  return value.replace(/<[^>]*>/g, "").replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (_, code: string) => {
    if (code[0] !== "#") return Object.hasOwn(named, code) ? named[code] : " ";
    const point = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 0 && point <= 0x10FFFF ? String.fromCodePoint(point) : " ";
  }).replace(/\s+/g, " ").trim();
}

export function parseBananaBallSchedule(html: string): BananaBallGame[] {
  // This is the league's public schedule, not a private API. Read the
  // server-rendered date groups and team logo alt text; ignore generic events.
  const games: BananaBallGame[] = [];
  const groups = html.split(/<div\b[^>]*\bclass=["']bb-events__group["']/i).slice(1);
  for (const group of groups) {
    const groupMonth = /\bdata-bb-group-month=["'](\d{4})-(\d{2})["']/i.exec(group);
    const date = /<h3\b[^>]*\bclass=["']bb-events__date["'][^>]*>\s*\w+,\s*(\w+)\s+(\d{1,2})\s*<\/h3>/i.exec(group);
    if (!groupMonth || !date || monthNames[Number(groupMonth[2]) - 1]?.toLowerCase() !== date[1].toLowerCase()) continue;
    const day = [groupMonth[1], groupMonth[2], date[2].padStart(2, "0")].join("-");
    for (const row of group.matchAll(/<li\b[^>]*\bclass=["']bb-event["'][^>]*>([\s\S]*?)<\/li>/gi)) {
      const names = [...row[1].matchAll(/<img\b[^>]*\balt=(["'])(.*?)\1[^>]*>/gi)]
        .map(match => plainText(match[2]).replace(/^The\s+/i, "").toLowerCase());
      const [first, second] = names.map(name => teamsByName.get(name));
      if (names.length !== 2 || !first || !second || first.id === second.id) continue;
      const venue = plainText(/class=["']bb-event__venue-name["'][^>]*>([^<]*)/i.exec(row[1])?.[1]);
      const city = plainText(/class=["']bb-event__city["'][^>]*>([^<]*)/i.exec(row[1])?.[1]);
      const time = plainText(/<div\b[^>]*class=["']bb-event__time["'][^>]*>([^<]*)/i.exec(row[1])?.[1]);
      games.push({ date: day, teams: [first, second], venue, city, time });
    }
  }
  return games;
}

const ZONES: Readonly<Record<string, string>> = {
  ET: "America/New_York", CT: "America/Chicago", MT: "America/Denver", PT: "America/Los_Angeles",
  AT: "America/Halifax", HT: "Pacific/Honolulu"
};
function gameTime(game: BananaBallGame, now: Date): { upcoming: boolean; display: string } {
  const time = /^(\d{1,2}):(\d{2})\s*([ap])m(?:\s+([A-Z]{2,4}))?$/i.exec(game.time);
  const hour = time ? Number(time[1]) : 0;
  const minute = time ? Number(time[2]) : 0;
  const valid = Boolean(time && hour >= 1 && hour <= 12 && minute <= 59);
  const zone = (time?.[4] ?? "").toUpperCase().replace(/^([ECMPAH])(?:S|D)T$/, "$1T");
  const timeZone = /,\s*AZ\b/i.test(game.city) ? "America/Phoenix"
    : /Tijuana/i.test(game.city) ? "America/Tijuana"
    : /Mexico|,\s*MX\b/i.test(game.city) && zone === "CT" ? "America/Monterrey"
    : Object.hasOwn(ZONES, zone) ? ZONES[zone] : undefined;
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const part = (key: string) => parts.find(p => p.type === key)?.value;
  const today = [part("year"), part("month"), part("day")].join("-");
  const start = (hour % 12 + (time?.[3].toLowerCase() === "p" ? 12 : 0)) * 60 + minute;
  const localMinutes = Number(part("hour")) * 60 + Number(part("minute"));
  const clock = valid ? [hour + (minute === 0 ? "" : ":" + time![2]) + time![3].toUpperCase() + "M", zone].filter(Boolean).join(" ") : "TBD";
  return {
    upcoming: game.date > today || (game.date === today && (!timeZone || !valid || start > localMinutes)),
    display: clock
  };
}

export class BananaBallProvider {
  private cache?: { expires: number; games: BananaBallGame[] };
  private pending?: Promise<BananaBallGame[]>;
  constructor(private readonly fetchImpl: typeof fetch = fetch, private readonly now = () => new Date()) {}

  async resolve(config: DisplayItemConfig) {
    const now = this.now();
    const selected = BANANA_BALL_TEAMS.find(team => config.teamId === team.id || (!config.teamId && config.team === team.abbreviation));
    if (config.type !== "sports-next-game" || !selected) throw new Error("Banana Ball supports next games for selected teams only.");
    const game = (await this.schedule()).filter(game => game.teams.some(team => team.id === selected.id))
      .map(game => ({ ...game, time: gameTime(game, now) })).filter(game => game.time.upcoming)
      .sort((a, b) => a.date.localeCompare(b.date))[0];
    if (!game) return { readableLines: [], matrixLines: [], debug: { source: BANANA_BALL_SCHEDULE_URL } };

    const [first, second] = game.teams;
    const matchup = first.abbreviation + " VS " + second.abbreviation;
    const readableLines = sanitizeDisplayLines([
      game.date + " " + game.time.display,
      first.name + " vs " + second.name,
      [game.venue, game.city].filter(Boolean).join(", ")
    ]);
    const score: NormalizedGameScore = {
      status: "scheduled", league: "BANANA BALL", eventName: first.name + " vs " + second.name,
      scheduledDate: game.date, scheduledTime: game.time.display, displayLines: readableLines
    };
    return {
      game: score, readableLines, matrixLines: [fitDisplayLine("BB " + game.time.display, 13), fitDisplayLine(matchup, 13)],
      debug: { source: BANANA_BALL_SCHEDULE_URL }
    };
  }

  private async schedule(): Promise<BananaBallGame[]> {
    if (this.cache && this.cache.expires > this.now().getTime()) return this.cache.games;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const response = await this.fetchImpl(BANANA_BALL_SCHEDULE_URL, {
        headers: { accept: "text/html" }, signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error("Banana Ball schedule returned HTTP " + response.status);
      const games = parseBananaBallSchedule(await response.text());
      if (!games.length) throw new Error("No recognizable games on the Banana Ball schedule.");
      this.cache = { games, expires: this.now().getTime() + 6 * 60 * 60_000 };
      return games;
    })();
    try { return await this.pending; }
    finally { this.pending = undefined; }
  }
}
