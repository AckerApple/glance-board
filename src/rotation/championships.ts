import type { DisplayItemConfig, EspnLeague } from "./types.js";

interface ChampionshipOption {
  id: string;
  label: string;
  league: EspnLeague;
  live?: string;
  next?: string;
}

export const CHAMPIONSHIP_OPTIONS: readonly ChampionshipOption[] = [
  { id: "nba-live", label: "NBA Finals live", league: "nba", live: "nba-finals-live" },
  { id: "nba-next", label: "NBA Finals next", league: "nba", next: "nba-finals-next" },
  { id: "stanley-cup", label: "Stanley Cup Final live and next", league: "nhl", live: "nhl-stanley-cup-live", next: "nhl-stanley-cup-next" },
  { id: "super-bowl", label: "Super Bowl live and next", league: "nfl", live: "nfl-super-bowl-live", next: "nfl-super-bowl-next" },
  { id: "world-series", label: "World Series live and next", league: "mlb", live: "mlb-world-series-live", next: "mlb-world-series-next" }
];

export const CHAMPIONSHIP_ITEMS: DisplayItemConfig[] = CHAMPIONSHIP_OPTIONS.flatMap(option => [
  ...(option.live ? [{ id: option.live, type: "sports-live-score" as const }] : []),
  ...(option.next ? [{ id: option.next, type: "sports-next-game" as const }] : [])
].map(item => ({ ...item, enabled: true, categoryId: "sports", league: option.league, mode: "finals" as const })));

export const championshipItemIds = (id: string): string[] => {
  const option = CHAMPIONSHIP_OPTIONS.find(candidate => candidate.id === id);
  return [option?.live, option?.next].filter((item): item is string => Boolean(item));
};

export const isChampionshipItemId = (id: string): boolean => CHAMPIONSHIP_ITEMS.some(item => item.id === id);

export const CHAMPIONSHIP_NAMES: Record<EspnLeague, string> = {
  nba: "NBA Finals", nhl: "Stanley Cup Final", nfl: "Super Bowl", mlb: "World Series"
};
