import {
  fetchScoreboard,
  fetchScoreboardForDate,
  fetchEspnTeamSchedule,
  fetchScoreboardForDateRange,
  fetchScoreboardWindow,
  formatSportsPeriod,
  formatCompactTime,
  isFinalsGame,
  normalizeEspnEvents,
  selectCurrentFinalsGame,
  selectNextFinalsGame
} from "./espn.js";
import { DisplayItemConfig, NormalizedGameScore, NormalizedTeamScore, EspnLeague } from "../rotation/types.js";
import { BananaBallProvider } from "./banana-ball.js";
import { CHAMPIONSHIP_NAMES } from "../rotation/championships.js";
import { fitDisplayLine, sanitizeDisplayLines, sanitizeDisplayText } from "../matrix/text-sanitizer.js";

export class SportsProvider {
  private readonly bananaBall: BananaBallProvider;
  constructor(private readonly fetchImpl: typeof fetch = fetch, private readonly now = () => new Date()) {
    this.bananaBall = new BananaBallProvider(fetchImpl, now);
  }

  async resolve(config: DisplayItemConfig): Promise<{ game?: NormalizedGameScore; readableLines: string[]; matrixLines: string[]; debug: Record<string, unknown>; raw?: unknown }> {
    if (config.league === "banana-ball") return this.bananaBall.resolve(config);
    if (config.mode === "finals") return this.resolveChampionship(config);
    if (isTeamScoped(config)) return this.resolveTeam(config);
    if (config.type === "sports-live-score") {
      return this.resolveLiveScore(config);
    }

    return this.resolveNextGame(config);
  }

  private async resolveChampionship(config: DisplayItemConfig) {
    const league = requireSportsLeague(config);
    const now = this.now();
    const live = config.type === "sports-live-score";
    const dates = Array.from({ length: live ? 2 : 31 }, (_, index) => {
      const date = new Date(now);
      date.setDate(date.getDate() + (live ? -index : index));
      return date;
    }).filter(date => isChampionshipSeason(league, date));
    // ESPN single-day queries have proved reliable for these rounds. Use
    // small batches and stop at the first matching future game.
    for (let offset = 0; offset < dates.length; offset += 4) {
      const results = await Promise.allSettled(dates.slice(offset, offset + 4)
        .map(date => fetchScoreboardForDate(league, date, this.fetchImpl)));
      const games = dedupeGames(results.flatMap(result => result.status === "fulfilled" ? normalizeEspnEvents(league, result.value) : []));
      const scoped = filterByConfig(config, games);
      const game = live ? scoped.find(candidate => candidate.status === "live") : selectNextFinalsGame(scoped, now);
      if (game) return {
        game,
        readableLines: live ? sanitizeDisplayLines(game.displayLines) : formatNextGameReadable(config, game),
        matrixLines: live ? formatLiveGameMatrix(game) : formatNextGameMatrix(config, game),
        debug: { selected: game.shortName ?? game.eventName, scopedEvents: scoped.length }
      };
      const failure = results.find(result => result.status === "rejected");
      if (results.every(result => result.status === "rejected") && failure?.status === "rejected") throw failure.reason;
    }
    return noGameResult(config, { scopedEvents: 0 });
  }

  private async resolveTeam(config: DisplayItemConfig) {
    const league = requireSportsLeague(config);
    const now = new Date();
    const recent = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const future = new Date(now);
    future.setDate(future.getDate() + (league === "nfl" ? 240 : 120));
    const scored = config.type === "sports-live-score";
    const [scoreboard, schedule] = await Promise.allSettled([
      scored ? fetchScoreboardForDateRange(league, recent, now, this.fetchImpl) : Promise.resolve(undefined),
      config.teamId ? fetchEspnTeamSchedule(league, config.teamId, this.fetchImpl)
        .catch(() => fetchScoreboardForDateRange(league, now, future, this.fetchImpl))
        : fetchScoreboardForDateRange(league, now, future, this.fetchImpl)
    ]);
    const data = (result: PromiseSettledResult<unknown>) => result.status === "fulfilled" ? result.value : undefined;
    if (schedule.status === "rejected" && (!scored || scoreboard.status === "rejected")) throw schedule.reason;
    const scoped = filterByConfig(config, dedupeGames([
      ...normalizeEspnEvents(league, data(scoreboard)), ...normalizeEspnEvents(league, data(schedule))
    ]));
    const current = scored ? selectCurrentFinalsGame(scoped.filter(game => game.status === "live"
      || (game.status === "final" && Date.parse(game.scheduledDate ?? "") >= recent.getTime()))) : undefined;
    const game = current ?? selectNextFinalsGame(scoped, now);
    const debug = { scopedEvents: scoped.length, selected: game?.shortName ?? game?.eventName };
    if (!game) return noGameResult(config, debug);
    return {
      game,
      readableLines: current ? sanitizeDisplayLines(game.displayLines) : formatNextGameReadable(config, game),
      matrixLines: current ? formatLiveGameMatrix(game) : formatNextGameMatrix(config, game),
      debug,
      raw: { scoreboard: data(scoreboard), schedule: data(schedule) }
    };
  }

  private async resolveLiveScore(config: DisplayItemConfig) {
    const league = requireSportsLeague(config);
    const todayRaw = await fetchScoreboard(league, this.fetchImpl);
    const scheduleRaw = await fetchScoreboardWindow(league, 14, this.fetchImpl);
    const todayEvents = normalizeEspnEvents(league, todayRaw);
    const scheduleEvents = scheduleRaw.flatMap((entry) => normalizeEspnEvents(league, entry.data));
    const allEvents = dedupeGames([...todayEvents, ...scheduleEvents]);
    const scopedEvents = filterByConfig(config, allEvents);
    const game = selectCurrentFinalsGame(scopedEvents) ?? selectCurrentFinalsGame(allEvents);

    if (!game) {
      if (league === "nba") {
        const nextGame = await this.resolveNextGame(config);
        return {
          ...nextGame,
          debug: {
            ...nextGame.debug,
            fallback: "nba-live-score-to-next-game",
            todayEvents: todayEvents.length,
            scheduleEvents: scheduleEvents.length
          },
          raw: { today: todayRaw, schedule: scheduleRaw, fallback: nextGame.raw }
        };
      }

      return noGameResult(config, { todayEvents: todayEvents.length, scheduleEvents: scheduleEvents.length });
    }

    return {
      game,
      readableLines: sanitizeDisplayLines(game.displayLines),
      matrixLines: formatLiveGameMatrix(game),
      debug: {
        todayEvents: todayEvents.length,
        scheduleEvents: scheduleEvents.length,
        scopedEvents: scopedEvents.length,
        selected: game.shortName ?? game.eventName
      },
      raw: { today: todayRaw, schedule: scheduleRaw }
    };
  }

  private async resolveNextGame(config: DisplayItemConfig) {
    const league = requireSportsLeague(config);
    const now = new Date();
    const raw = await this.fetchScheduleRaw(league, config.team);
    const allEvents = Array.isArray(raw) ? raw.flatMap((entry) => normalizeEspnEvents(league, entry.data)) : normalizeEspnEvents(league, raw);
    const scopedEvents = filterByConfig(config, dedupeGames(allEvents));
    const game = selectNextFinalsGame(scopedEvents, now);

    if (!game) return noGameResult(config, { scopedEvents: scopedEvents.length });

    return {
      game,
      readableLines: formatNextGameReadable(config, game),
      matrixLines: formatNextGameMatrix(config, game),
      debug: {
        scopedEvents: scopedEvents.length,
        selected: game.shortName ?? game.eventName,
        scheduledDate: game.scheduledDate
      },
      raw
    };
  }

  private async fetchScheduleRaw(league: EspnLeague, team: string | undefined): Promise<unknown> {
    if (team) {
      const start = new Date();
      const end = new Date();
      end.setDate(end.getDate() + (league === "nfl" ? 240 : 120));
      return fetchScoreboardForDateRange(league, start, end, this.fetchImpl);
    }

    return fetchScoreboardWindow(league, league === "nfl" ? 30 : 45, this.fetchImpl);
  }
}

function isChampionshipSeason(league: EspnLeague, date: Date): boolean {
  const month = date.getMonth() + 1;
  if (league === "nfl") return month <= 3;
  if (league === "mlb") return month >= 9 && month <= 11;
  return month >= 5 && month <= 7;
}

function filterByConfig(config: DisplayItemConfig, games: NormalizedGameScore[]): NormalizedGameScore[] {
  let filtered = games;

  if (config.mode === "finals") {
    const league = requireSportsLeague(config);
    filtered = filtered.filter(game => isFinalsGame(league, game));
  }

  if (isTeamScoped(config)) filtered = filtered.filter(game => matchesTeam(config, game.awayTeam) || matchesTeam(config, game.homeTeam));

  return filtered;
}

function formatNextGameReadable(config: DisplayItemConfig, game: NormalizedGameScore): string[] {
  const month = formatCompactMonth(game.scheduledDate);
  const time = formatCompactTime(game.scheduledDate);
  const matchup = matchupForGame(game);
  const league = requireSportsLeague(config);
  const name = config.mode === "finals" ? CHAMPIONSHIP_NAMES[league] : league.toUpperCase();
  return sanitizeDisplayLines([`${name} ${month} ${time}`, matchup]);
}

function formatNextGameMatrix(config: DisplayItemConfig, game: NormalizedGameScore): string[] {
  const month = formatCompactMonth(game.scheduledDate);
  const time = formatMatrixTime(game.scheduledDate);
  const matchup = matchupForGame(game);
  const league = requireSportsLeague(config);
  const name = config.mode === "finals" ? ({ nba: "NBA FIN", nhl: "CUP", nfl: "SB", mlb: "WS" } as const)[league] : `${league.toUpperCase()} ${month}`;
  return [fitDisplayLine(`${name} ${time}`, 13), fitDisplayLine(matchup, 13)];
}

function formatLiveGameMatrix(game: NormalizedGameScore): string[] {
  const away = game.awayTeam;
  const home = game.homeTeam;

  if (game.status === "live") {
    return sanitizeDisplayLines([
      fitDisplayLine(`${away?.abbreviation ?? "AWY"} ${away?.score ?? "-"} ${formatSportsPeriod(game)} ${game.league}`, 15),
      fitDisplayLine(`${home?.abbreviation ?? "HME"} ${home?.score ?? "-"} ${game.clock ?? ""}`.trim(), 15)
    ]);
  }

  return sanitizeDisplayLines(game.displayLines.slice(0, 2).map((line) => fitDisplayLine(`${line} ${game.league}`, 15)));
}

function formatCompactMonth(value: string | undefined): string {
  if (!value) return "TBD";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "TBD";
  return new Intl.DateTimeFormat(undefined, { month: "short" }).format(date).toUpperCase();
}

function formatMatrixTime(value: string | undefined): string {
  return formatCompactTime(value);
}

function matchupForGame(game: NormalizedGameScore): string {
  const away = game.awayTeam?.abbreviation ?? "AWAY";
  const home = game.homeTeam?.abbreviation ?? "HOME";

  return `${away} AT ${home}`;
}

function noGameResult(config: DisplayItemConfig, debug: Record<string, unknown>) {
  const league = config.league?.toUpperCase() ?? "SPORTS";
  const lines = sanitizeDisplayLines(config.teamName ? [config.team ?? config.teamName, "NO GAME"] : [`NO ${league}`, "GAME"]);
  return {
    readableLines: lines,
    matrixLines: lines.map((line) => fitDisplayLine(line)),
    debug,
    raw: undefined
  };
}

function isTeamScoped(config: DisplayItemConfig): boolean {
  return Boolean(config.teamId || config.team);
}

function matchesTeam(config: DisplayItemConfig, team: NormalizedTeamScore | undefined): boolean {
  if (!team) return false;
  if (config.teamId && team.id) return config.teamId === team.id;
  return Boolean(config.team && config.team.toUpperCase() === team.abbreviation);
}

function requireSportsLeague(config: DisplayItemConfig): EspnLeague {
  if (!config.league || config.league === "banana-ball") throw new Error(`Display item ${config.id} requires an ESPN league`);
  return config.league;
}

function dedupeGames(games: NormalizedGameScore[]): NormalizedGameScore[] {
  const seen = new Set<string>();
  return games.filter((game) => {
    const key = game.id ?? `${game.shortName}-${game.scheduledDate}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
