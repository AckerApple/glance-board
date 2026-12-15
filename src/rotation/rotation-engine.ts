import { calendarFailure } from "../providers/calendar-error.js";
import { logCalendarError, logWithClock } from "../hardware/logging.js";
import { DisplayItemResolver } from "./display-item-resolver.js";
import { loadDisplayItemsConfig } from "./display-config.js";
import { DisplayItemConfig, NormalizedDisplayCard, RotationDisplayState } from "./types.js";

const DEFAULT_REFRESH_INTERVAL_SECONDS = 15;

interface CachedCard {
  card: NormalizedDisplayCard;
  item: DisplayItemConfig;
  configSignature: string;
  updatedAtMs: number;
}

export class RotationEngine {
  private activeIndex = 0;
  private transientCard: (() => NormalizedDisplayCard | undefined) | undefined;
  private revision = 0;
  private readonly calendarReports = new Map<string, { detail: string; at: number }>();
  private latestCards: NormalizedDisplayCard[] = [];
  private readonly cache = new Map<string, CachedCard>();
  private readonly backgroundRefreshIds = new Set<string>();
  private backgroundRefreshQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly resolver: Pick<DisplayItemResolver, "resolve"> = new DisplayItemResolver(),
    private readonly loadConfig: typeof loadDisplayItemsConfig = loadDisplayItemsConfig,
    private readonly refreshIntervalSeconds = DEFAULT_REFRESH_INTERVAL_SECONDS,
    private readonly nowMs = () => Date.now()
  ) {}

  setTransientCard(provider: () => NormalizedDisplayCard | undefined): void {
    this.transientCard = provider;
  }

  async refresh(): Promise<RotationDisplayState> {
    const revision = this.revision;
    const config = await this.loadConfig();
    const enabledItems = config.items.filter((item) => item.enabled);
    const nowMs = this.nowMs();
    const cards = (await Promise.all(enabledItems.map((item) => this.resolveForRotation(item, nowMs)))).filter((card): card is NormalizedDisplayCard => Boolean(card));
    if (revision !== this.revision) return this.refresh();
    const transient = this.transientCard?.();
    if (transient && !cards.some(card => card.id === transient.id)) cards.push(transient);
    this.latestCards = cards;
    this.activeIndex = normalizeIndex(this.activeIndex, cards.length);
    const lastUpdated = new Date(nowMs).toISOString();

    return {
      rotationSeconds: config.rotationSeconds,
      refreshIntervalSeconds: this.refreshIntervalSeconds,
      categories: config.categories ?? [],
      items: config.items.map((item) => ({
        ...item,
        resolved: cards.some((card) => card.id === item.id),
        error: this.cache.get(item.id)?.card.error,
        lastUpdated: item.enabled && this.cache.get(item.id)?.updatedAtMs ? new Date(this.cache.get(item.id)!.updatedAtMs).toISOString() : undefined,
        lastUpdatedAgeMinutes: item.enabled ? this.cacheAgeMinutes(item.id, nowMs) : undefined,
        refreshIntervalSeconds: item.enabled ? refreshIntervalSecondsForItem(item) : undefined
      })),
      cards,
      activeCard: cards[this.activeIndex],
      lastUpdated,
      debug: {
        enabledItems: enabledItems.length,
        activeIndex: this.activeIndex
      }
    };
  }

  next(): NormalizedDisplayCard | undefined {
    if (this.latestCards.length === 0) return undefined;
    this.activeIndex = (this.activeIndex + 1) % this.latestCards.length;
    return this.latestCards[this.activeIndex];
  }

  nextAfter(id: string | undefined): NormalizedDisplayCard | undefined {
    if (id) {
      const index = this.latestCards.findIndex((card) => card.id === id);
      if (index >= 0) this.activeIndex = index;
    }
    return this.next();
  }

  select(id: string): NormalizedDisplayCard | undefined {
    const index = this.latestCards.findIndex((card) => card.id === id);
    if (index < 0) return undefined;
    this.activeIndex = index;
    return this.latestCards[index];
  }

  invalidate(predicate?: (item: DisplayItemConfig) => boolean): void {
    this.revision += 1;
    const matches = predicate ?? (() => true);
    for (const [id, cached] of this.cache) {
      if (matches(cached.item)) this.cache.delete(id);
    }
    this.latestCards = this.latestCards.filter(card => card.type === "sleep-countdown" || !matches({ ...card, type: card.type }));
    this.activeIndex = normalizeIndex(this.activeIndex, this.latestCards.length);
  }

  private async resolveForRotation(item: DisplayItemConfig, nowMs: number): Promise<NormalizedDisplayCard | undefined> {
    const cached = this.cache.get(item.id);
    const configSignature = JSON.stringify(item);
    const refreshMs = refreshIntervalSecondsForItem(item) * 1000;
    if (cached && cached.configSignature === configSignature) {
      const elapsedStart = item.mode === "finals" && item.type === "sports-next-game" &&
        Date.parse(cached.card.game?.scheduledDate ?? "") <= nowMs;
      if (elapsedStart || nowMs - cached.updatedAtMs >= refreshMs) this.queueBackgroundRefresh(item, configSignature);
      return elapsedStart || hiddenOptionalCard(item, cached.card) ? undefined : cached.card;
    }

    return this.resolveAndCache(item, nowMs, configSignature, cached);
  }

  private async resolveAndCache(item: DisplayItemConfig, nowMs: number, configSignature: string, cached: CachedCard | undefined): Promise<NormalizedDisplayCard | undefined> {
    const revision = this.revision;
    try {
      const card = await this.resolver.resolve(item);
      if (revision !== this.revision) return undefined;
      if (isCalendar(item)) {
        if (card.status === "error" || card.status === "not_configured") {
          this.reportCalendar(item, card.error ?? card.calendar?.error ?? "Calendar request failed; retrying automatically", nowMs);
        } else if (this.calendarReports.delete(item.id)) {
          logWithClock(`✅ ${item.type} slot ${Number(item.eventIndex) || 0}: Calendar recovered`);
        }
        this.cache.set(item.id, { card, item, configSignature, updatedAtMs: nowMs });
        return hiddenCalendarCard(card) ? undefined : card;
      }
      if (item.mode === "finals" || item.league === "banana-ball") {
        this.cache.set(item.id, { card, item, configSignature, updatedAtMs: nowMs });
        return hiddenOptionalCard(item, card) ? undefined : card;
      }
      if (isTransientFetchCard(card)) {
        return this.fallbackCardForFetchFailure(item, cached, card.error);
      }

      this.cache.set(item.id, { card, item, configSignature, updatedAtMs: nowMs });
      return card;
    } catch (error) {
      if (revision !== this.revision) return undefined;
      if (isCalendar(item)) {
        const failure = calendarFailure(error);
        const card: NormalizedDisplayCard = { ...item, title: "Calendar", status: "error", error: failure.detail, readableLines: failure.lines, matrixLines: failure.lines };
        this.reportCalendar(item, failure.detail, nowMs);
        this.cache.set(item.id, { card, item, configSignature, updatedAtMs: nowMs });
        return hiddenCalendarCard(card) ? undefined : card;
      }
      return this.fallbackCardForFetchFailure(item, cached, errorDetail(error));
    }
  }

  private reportCalendar(item: DisplayItemConfig, detail: string, nowMs: number): void {
    const previous = this.calendarReports.get(item.id);
    if (previous?.detail === detail && nowMs - previous.at < 15 * 60_000) return;
    // Use the provider and slot, never user-supplied IDs or calendar URLs.
    logCalendarError(`${item.type} slot ${Number(item.eventIndex) || 0}`, detail);
    this.calendarReports.set(item.id, { detail, at: nowMs });
  }

  private queueBackgroundRefresh(item: DisplayItemConfig, configSignature: string): void {
    if (this.backgroundRefreshIds.has(item.id)) return;
    const revision = this.revision;
    this.backgroundRefreshIds.add(item.id);
    this.backgroundRefreshQueue = this.backgroundRefreshQueue
      .catch(() => undefined)
      .then(async () => {
        try {
          if (revision !== this.revision) return;
          await this.resolveAndCache(item, this.nowMs(), configSignature, this.cache.get(item.id));
        } finally {
          this.backgroundRefreshIds.delete(item.id);
        }
      });
  }

  private cacheAgeMinutes(id: string, nowMs: number): number | undefined {
    const cached = this.cache.get(id);
    if (!cached) return undefined;
    return Math.max(0, Math.floor((nowMs - cached.updatedAtMs) / 60_000));
  }

  private fallbackCardForFetchFailure(item: DisplayItemConfig, cached: CachedCard | undefined, error: string | undefined): NormalizedDisplayCard | undefined {
    const detail = error ?? "fetch failed";
    if (cached) {
      console.warn(`⚠️ ${item.id} fetch failed; using stale card: ${detail}`);
      return cached.card;
    }

    console.warn(`⚠️ ${item.id} fetch failed; skipping slide: ${detail}`);
    return undefined;
  }
}

function normalizeIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

function refreshIntervalSecondsForItem(item: DisplayItemConfig): number {
  if (item.type === "google-calendar-next-event" || item.type === "icloud-calendar-next-event") return 5 * 60;
  if (item.type === "sports-next-game") return 30 * 60;
  if (item.type === "moon-phase") return 60 * 60;
  if (item.type === "weather-current") return 5 * 60;
  if (item.type === "internet-status") return 5 * 60;
  if (item.type === "date-time") return 45;
  if (item.type === "fuel-average") return 15 * 60;
  return DEFAULT_REFRESH_INTERVAL_SECONDS;
}

function isTransientFetchCard(card: NormalizedDisplayCard): boolean {
  return card.status === "error" && isTransientFetchError(card.error);
}

function isTransientFetchError(message: string | undefined): boolean {
  return /\b(fetch failed|network|enotfound|eai_again|etimedout|econn|und_err|socket|dns)\b/i.test(message ?? "");
}

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `; cause=${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

function isCalendar(item: Pick<NormalizedDisplayCard, "type">): boolean {
  return item.type === "google-calendar-next-event" || item.type === "icloud-calendar-next-event";
}

function hiddenOptionalCard(item: DisplayItemConfig, card: NormalizedDisplayCard): boolean {
  if (item.mode === "finals" || item.league === "banana-ball") {
    return !card.game || card.status !== (item.type === "sports-live-score" ? "live" : "scheduled");
  }
  return hiddenCalendarCard(card);
}

function hiddenCalendarCard(card: NormalizedDisplayCard): boolean {
  return isCalendar(card) && (card.status === "not_configured" || card.calendar?.status === "not_configured" || (card.status === "error" && card.readableLines.length === 0));
}
