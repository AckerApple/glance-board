import http from "node:http";
import { SportsSettingsService, SUGGESTED_TEAMS, isSportsItem, isSportsLeague } from "../providers/sports-settings-service.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { DotMatrixController } from "./display.js";
import { SleepSchedule, SleepScheduleError } from "./sleep-schedule.js";
import { fetchNbaDisplayState, formatNextGameForDisplay } from "../providers/espn.js";
import { calendarFailure, CalendarRequestError } from "../providers/calendar-error.js";
import { GoogleCalendarService, NotConfiguredError } from "../providers/google-calendar-service.js";
import { LocationService } from "../providers/location-service.js";
import { ICloudCalendarService } from "../providers/icloud-calendar-service.js";
import { BrowserSettingsService } from "../providers/browser-settings-service.js";
import { renderDisplayCardPreviewMatrix, renderNbaDisplayModeToMatrix, renderNbaGameToMatrix, renderNbaNextGameToMatrix } from "../matrix/matrix.js";
import { RotationEngine } from "../rotation/rotation-engine.js";
import { DisplayItemResolver } from "../rotation/display-item-resolver.js";
import { SportsProvider } from "../providers/sports-provider.js";
import { sleepCountdownCard } from "../rotation/sleep-countdown-card.js";
import { championshipItemIds } from "../rotation/championships.js";
import type { DisplayItemConfig } from "../rotation/types.js";
import { NbaDisplayMode, NbaDisplayState, NbaScoreResponse, NormalizedDisplayCard, NormalizedGameScore, RotationDisplayState } from "../rotation/types.js";
import { cleanupOrphanedCalendarItems, setDisplayItemCategory, setDisplayItemEnabled } from "../rotation/display-config.js";
import { logWithClock } from "../hardware/logging.js";

const publicDir = path.resolve(process.cwd(), process.env.GLANCEBOARD_PUBLIC_DIR ?? "public");
const RECONNECT_BASE_DELAY_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 60_000;
const RECONNECT_SETTLE_DELAY_MS = 500;
const FAST_ROTATION_SECONDS = 3;
const DISPLAY_VERBOSE = process.env.GLANCEBOARD_DISPLAY_VERBOSE === "true";

type RotationPace = "normal" | "fast";
type RotationPayload = NbaScoreResponse & { rotation: RotationDisplayState };

export interface RotatingDisplayServer {
  url: string;
  close: () => Promise<void>;
}

export async function startRotatingDisplayServer(
  port: number,
  options: { display?: DotMatrixController; now?: () => Date } = {}
): Promise<RotatingDisplayServer> {
  await cleanupOrphanedCalendarItems();
  const vite = await createViteDevServer();
  let latestState: NbaDisplayState | undefined;
  let latestRotation: RotationDisplayState | undefined;
  let calendarRevision = 0;
  let sendingCard: NormalizedDisplayCard | undefined;
  let activeCardId: string | undefined;
  let announcedSleepAt: number | undefined;
  let resumeAfterCountdownId: string | undefined;
  let rotationPaused = false;
  let rotationTimer: NodeJS.Timeout | undefined;
  let rotationTickInFlight = false;
  let rotationPace: RotationPace = "fast";
  let displaySecondsOverride: number | undefined;
  let seenCardIdsThisPass = new Set<string>();
  let reconnectTimer: NodeJS.Timeout | undefined;
  let reconnectAttempts = 0;
  let reconnectInFlight = false;
  let autoReconnectEnabled = true;
  const rotationEventClients = new Set<http.ServerResponse>();
  const rotationEngine = new RotationEngine(new DisplayItemResolver(new SportsProvider(fetch, options.now)));
  const googleCalendar = new GoogleCalendarService(port);
  const icloudCalendar = new ICloudCalendarService();
  const locationService = new LocationService();
  const display = options.display ?? new DotMatrixController({
    deviceName: process.env.LED_DEVICE_NAME ?? "CoolLEDUX-01DF",
    deviceId: process.env.LED_DEVICE_ID
  });
  const browserSettings = new BrowserSettingsService();
  const sleepSchedule = new SleepSchedule(options.now);
  await sleepSchedule.load();
  const currentCountdown = () => {
    const countdown = sleepSchedule.countdown();
    return countdown ? sleepCountdownCard(countdown) : undefined;
  };
  rotationEngine.setTransientCard(currentCountdown);
  await display.setSleeping(sleepSchedule.status().sleeping);
  const sportsSettings = new SportsSettingsService();
  await sportsSettings.initialize();

  const stopReconnect = () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  };

  const scheduleReconnect = (delayMs = reconnectDelayMs(reconnectAttempts)) => {
    if (!autoReconnectEnabled || display.isConnectedOrSending() || reconnectInFlight) return;
    if (reconnectTimer) return;
    log("🔌", `reconnect in ${formatDelay(delayMs)}`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      void reconnectDisplay();
    }, delayMs);
  };

  const reconnectDisplay = async () => {
    if (!autoReconnectEnabled || reconnectInFlight || display.isConnectedOrSending()) return;
    reconnectInFlight = true;
    let shouldRetry = false;
    try {
      log("🔌", "connecting");
      const status = await display.connect();
      if (status.status === "connected") {
        log("✅ ⚡️", "screen connected");
        reconnectAttempts = 0;
        scheduleBackendRotation(RECONNECT_SETTLE_DELAY_MS);
        return;
      }

      reconnectAttempts += 1;
      log("⚠️", status.lastMessage ?? "connect failed");
      shouldRetry = true;
    } catch (error) {
      reconnectAttempts += 1;
      log("⚠️", error instanceof Error ? error.message : String(error));
      shouldRetry = true;
    } finally {
      reconnectInFlight = false;
      if (shouldRetry) scheduleReconnect();
    }
  };

  const enableAutoReconnect = () => {
    autoReconnectEnabled = true;
    if (!display.isConnectedOrSending()) scheduleReconnect(0);
  };

  const stopBackendRotation = () => {
    if (rotationTimer) clearTimeout(rotationTimer);
    rotationTimer = undefined;
  };

  const broadcastRotation = (state = latestState, rotation = latestRotation) => {
    if (!state || !rotation) return;
    const fallbackGame = state.currentGame ?? state.nextGame ?? noGameState();
    const payload = buildScoreResponse(state, fallbackGame, rotation);
    for (const client of rotationEventClients) {
      client.write(`event: rotation\n`);
      client.write(`data: ${JSON.stringify(payload)}\n\n`);
    }
  };

  display.onUnexpectedDisconnect(() => {
    log("⚠️", "screen disconnected");
    stopBackendRotation();
    if (autoReconnectEnabled) scheduleReconnect(0);
  });

  const scheduleBackendRotation = (delayMs = 0) => {
    stopBackendRotation();
    if (rotationTickInFlight) {
      logVerbose("⏭️", "rotation busy");
      return;
    }
    if (!display.isAutoSendEnabled()) {
      logVerbose("⏸️", "rotation off");
      return;
    }
    if (display.isSleeping()) return;
    if (rotationPaused) {
      logVerbose("⏸️", "rotation paused");
      return;
    }
    if (!display.isReadyToSend()) {
      logVerbose("🔌", "waiting for screen");
      scheduleReconnect(0);
      return;
    }
    log("⏱️", `next rotation in ${formatDelay(delayMs)}`);
    rotationTimer = setTimeout(() => {
      void tickBackendRotation();
    }, delayMs);
  };

  const tickBackendRotation = async () => {
    if (display.isSleeping()) return;
    if (rotationTickInFlight || !display.isAutoSendEnabled() || rotationPaused || !display.isReadyToSend()) {
      logVerbose("⏭️", rotationSkipReason(rotationTickInFlight, display.isAutoSendEnabled(), rotationPaused, display.isReadyToSend()));
      if (!display.isReadyToSend()) scheduleReconnect(0);
      scheduleBackendRotation(1000);
      return;
    }

    rotationTickInFlight = true;
    const paceForTick = rotationPace;
    const revision = calendarRevision;
    let completedSuccessfully = false;
    try {
      const [state, rotation] = await Promise.all([fetchNbaDisplayStateSafe(latestState), rotationEngine.refresh()]);
      if (revision !== calendarRevision || display.isSleeping()) return;
      latestState = state;
      latestRotation = rotation;
      const currentCard = activeCardId ? rotation.cards.find((candidate) => candidate.id === activeCardId) : undefined;
      const warning = rotation.cards.some(candidate => candidate.type === "sleep-countdown") ? currentCountdown() : undefined;
      const planned = rotation.cards.find(candidate => candidate.id === resumeAfterCountdownId)
        ?? rotationEngine.nextAfter(activeCardId) ?? rotation.activeCard;
      const firstWarning = warning && warning.sleepCountdown?.sleepAt !== announcedSleepAt;
      // Use the next regular slot for the first warning, then resume from the
      // card that would have been next. Later warnings are ordinary slides.
      const card = firstWarning ? warning : planned?.type === "sleep-countdown"
        ? warning ?? rotation.cards.find(candidate => candidate.type !== "sleep-countdown") : planned;
      if (card) {
        log("✏️", currentCard && currentCard.id !== card.id ? `${currentCard.title} → ${card.title}` : card.title);
        const sendStartedAt = Date.now();
        const secondsForTick = displaySeconds(rotation.rotationSeconds);
        sendingCard = card;
        // A board with no other slides should update the countdown directly,
        // not run the multi-second startup animation every time it refreshes.
        const status = card.type === "sleep-countdown" && (!currentCard || currentCard.id === card.id)
          ? await display.sendCard(card)
          : await display.sendCardTransition(currentCard?.id === card.id ? undefined : currentCard, card, paceForTick, secondsForTick);
        if (revision !== calendarRevision || display.isSleeping()) return;
        log("⏱️", `sent in ${formatDelay(Date.now() - sendStartedAt)}`);
        log(status.status === "error" ? "⚠️" : "✅", status.status === "error" ? status.lastMessage ?? card.title : card.title);
        if (status.status === "error" || !display.isConnected()) {
          scheduleReconnect(0);
        } else {
          rotation.activeCard = card;
          activeCardId = card.id;
          if (card.sleepCountdown) {
            announcedSleepAt = card.sleepCountdown.sleepAt;
            if (firstWarning && planned?.type !== "sleep-countdown") resumeAfterCountdownId = planned?.id;
          } else {
            resumeAfterCountdownId = undefined;
          }
          updateRotationPass(card, rotation.cards);
          completedSuccessfully = true;
        }
      } else {
        log("⚠️", "no cards");
      }
      latestRotation = { ...rotation, paused: rotationPaused };
      if (completedSuccessfully) broadcastRotation(state, latestRotation);
    } catch (error) {
      log("⚠️", error instanceof Error ? error.message : String(error));
    } finally {
      sendingCard = undefined;
      rotationTickInFlight = false;
      if (completedSuccessfully && display.isConnected()) {
        const seconds = displaySeconds(latestRotation?.rotationSeconds ?? 10);
        const delayMs = Math.max(3, seconds) * 1000;
        log("⏳", `hold ${formatDelay(delayMs)}\n`);
        scheduleBackendRotation(delayMs);
      } else {
        log("⏸️", "rotation hold skipped");
        if (display.isConnected()) scheduleBackendRotation(RECONNECT_SETTLE_DELAY_MS);
        else if (autoReconnectEnabled) scheduleReconnect(0);
      }
    }
  };

  const updateRotationPass = (card: NormalizedDisplayCard, cards: NormalizedDisplayCard[]) => {
    if (cards.length <= 1) return;
    const currentIds = new Set(cards.map((candidate) => candidate.id));
    seenCardIdsThisPass = new Set([...seenCardIdsThisPass].filter((id) => currentIds.has(id)));
    seenCardIdsThisPass.add(card.id);

    if (seenCardIdsThisPass.size < cards.length) return;
    seenCardIdsThisPass = new Set();
    if (displaySecondsOverride !== undefined) return;
    rotationPace = rotationPace === "normal" ? "fast" : "normal";
    log(rotationPace === "fast" ? "⚡️" : "⏱️", `${rotationPace} pass`);
    logDisplaySeconds(latestRotation?.rotationSeconds ?? 10);
  };

  const displaySeconds = (normalSeconds: number) => {
    return displaySecondsOverride ?? (rotationPace === "fast" ? FAST_ROTATION_SECONDS : Math.max(3, normalSeconds));
  };

  const logDisplaySeconds = (normalSeconds: number) => {
    log("⏲️", `display ${displaySeconds(normalSeconds)}s per slide`);
  };

  const calendarDisconnected = async (type: "google-calendar-next-event" | "icloud-calendar-next-event") => {
    const staleOnScreen = sendingCard?.type === type || latestRotation?.cards.some(card => card.id === activeCardId && card.type === type);
    calendarRevision += 1;
    await cleanupOrphanedCalendarItems();
    rotationEngine.invalidate(item => item.type === type);
    latestRotation = { ...await rotationEngine.refresh(), paused: rotationPaused };
    latestRotation.activeCard = latestRotation.cards.find(card => card.id === activeCardId) ?? latestRotation.activeCard;
    activeCardId = latestRotation.activeCard?.id;
    broadcastRotation();
    // A paused or calendar-only board must not leave the old event on the LEDs.
    // sendCard is serialized behind a transition already in flight.
    if (staleOnScreen && display.isConnectedOrSending()) {
      await display.sendCard(latestRotation.activeCard ?? {
        id: "empty-rotation", type: "date-time", enabled: true, title: "No displays",
        status: "no_game", readableLines: ["NO DISPLAYS"], matrixLines: ["NO DISPLAYS"]
      });
    }
    scheduleBackendRotation();
  };

  const refreshSportsRotation = async (affected: (item: DisplayItemConfig) => boolean) => {
    const previousCardId = activeCardId;
    const previousSendingId = sendingCard?.id;
    calendarRevision += 1;
    rotationEngine.invalidate(affected);
    latestRotation = { ...await rotationEngine.refresh(), paused: rotationPaused };
    latestRotation.activeCard = latestRotation.cards.find(card => card.id === activeCardId) ?? latestRotation.activeCard;
    latestRotation.rotationSeconds = displaySeconds(latestRotation.rotationSeconds);
    activeCardId = latestRotation.activeCard?.id;
    broadcastRotation();
    const removedActive = [previousCardId, previousSendingId].some(id => id && !latestRotation?.cards.some(card => card.id === id));
    if (removedActive && display.isConnectedOrSending()) {
      await display.sendCard(latestRotation.activeCard ?? {
        id: "empty-rotation", type: "date-time", enabled: true, title: "No displays",
        status: "no_game", readableLines: ["NO DISPLAYS"], matrixLines: ["NO DISPLAYS"]
      });
    }
    scheduleBackendRotation();
    return latestRotation;
  };

  const applySleepSchedule = () => {
    const sleeping = sleepSchedule.isSleeping();
    if (sleeping === display.isSleeping()) return;
    // setSleeping changes the send gate immediately and queues the black frame
    // behind any BLE upload that was already in flight.
    const transition = display.setSleeping(sleeping);
    if (sleeping) {
      stopBackendRotation();
      void transition.then(status => {
        if (status.status === "error") scheduleReconnect(0);
      }).catch(error => log("⚠️", error instanceof Error ? error.message : String(error)));
      return;
    }
    if (!rotationPaused && display.isAutoSendEnabled()) {
      scheduleBackendRotation();
    } else if (activeCardId && display.isConnectedOrSending()) {
      // Wake a paused board to its held slide without resuming rotation.
      const held = selectCard(latestRotation, activeCardId);
      const awakeCard = held?.type === "sleep-countdown"
        ? latestRotation?.cards.find(card => card.type !== "sleep-countdown")
        : held;
      if (awakeCard) {
        activeCardId = awakeCard.id;
        void display.sendCard(awakeCard);
      }
    }
  };

  const settings = await browserSettings.get();
  display.setIntensity(settings.displayIntensity);
  display.setAutoSend(settings.autoSendRotation);
  log(settings.autoSendRotation ? "▶️" : "⏸️", `auto-send ${settings.autoSendRotation ? "on" : "off"}`);
  log("⚡️", `${rotationPace} pass`);
  logDisplaySeconds(10);
  if (settings.autoSendRotation) {
    enableAutoReconnect();
    scheduleBackendRotation();
  }

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

      if (url.pathname === "/api/sports" && request.method === "GET") {
        sendJson(response, { selected: await sportsSettings.selected(), favorites: SUGGESTED_TEAMS });
        return;
      }
      if (url.pathname === "/api/sports/championships/enabled" && request.method === "POST") {
        const body = await readJsonBody(request);
        const ids = typeof body.id === "string" ? championshipItemIds(body.id) : [];
        if (!ids.length || typeof body.enabled !== "boolean") {
          sendJson(response, { error: "Choose a championship option and whether to enable it." }, 400);
          return;
        }
        await sportsSettings.setChampionshipEnabled(ids, body.enabled);
        const rotation = await refreshSportsRotation(item => ids.includes(item.id));
        const state = latestState ?? offlineNbaDisplayState("NBA score is not loaded");
        sendJson(response, buildScoreResponse(state, state.currentGame ?? state.nextGame ?? noGameState(), rotation));
        return;
      }
      if (url.pathname === "/api/sports/teams" && request.method === "GET") {
        const league = url.searchParams.get("league");
        if (!isSportsLeague(league)) { sendJson(response, { error: "Choose NFL, NBA, NHL, MLB or Banana Ball." }, 400); return; }
        sendJson(response, { teams: await sportsSettings.teams(league) });
        return;
      }
      if (["/api/sports/teams/add", "/api/sports/teams/remove"].includes(url.pathname) && request.method === "POST") {
        const body = await readJsonBody(request);
        if (!isSportsLeague(body.league) || typeof body.id !== "string" || !(body.league === "banana-ball" ? /^[a-z0-9-]{1,40}$/.test(body.id) : /^\d+$/.test(body.id))) { sendJson(response, { error: "A valid league and team ID are required." }, 400); return; }
        if (url.pathname.endsWith("/add")) await sportsSettings.add(body.league, body.id);
        else await sportsSettings.remove(body.league, body.id);
        await refreshSportsRotation(isSportsItem);
        sendJson(response, { selected: await sportsSettings.selected(), favorites: SUGGESTED_TEAMS });
        return;
      }

      if (url.pathname === "/api/rotation/events") {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive"
        });
        response.write(": connected\n\n");
        rotationEventClients.add(response);
        request.on("close", () => {
          rotationEventClients.delete(response);
        });
        broadcastRotation();
        return;
      }

      if (url.pathname === "/api/rotation" || url.pathname === "/api/nba-score") {
        if (url.searchParams.get("refresh") === "calendar") invalidateCalendarRotation(rotationEngine);
        const handled = await handleScoreApi(response, display, rotationEngine, activeCardId, rotationPaused, displaySeconds);
        latestState = handled.legacyState;
        latestRotation = handled.rotation;
        return;
      }

      if (url.pathname === "/api/rotation/items/enabled" && request.method === "POST") {
        const body = await readJsonBody(request);
        const id = typeof body.id === "string" ? body.id : "";
        if (!id) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "id is required" }));
          return;
        }
        const enabled = typeof body.enabled === "boolean" ? body.enabled : false;

        await setDisplayItemEnabled(id, enabled);
        if (activeCardId === id && !enabled) activeCardId = undefined;
        const handled = await handleScoreApi(response, display, rotationEngine, activeCardId === id && !enabled ? undefined : activeCardId, rotationPaused, displaySeconds);
        latestState = handled.legacyState;
        latestRotation = handled.rotation;
        scheduleBackendRotation();
        broadcastRotation();
        return;
      }

      if (url.pathname === "/api/rotation/items/category" && request.method === "POST") {
        const body = await readJsonBody(request);
        const id = typeof body.id === "string" ? body.id : "";
        const categoryId = typeof body.categoryId === "string" ? body.categoryId : "";
        if (!id || !categoryId) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "id and categoryId are required" }));
          return;
        }

        await setDisplayItemCategory(id, categoryId);
        const handled = await handleScoreApi(response, display, rotationEngine, activeCardId, rotationPaused, displaySeconds);
        latestState = handled.legacyState;
        latestRotation = handled.rotation;
        scheduleBackendRotation();
        broadcastRotation();
        return;
      }

      if (url.pathname === "/api/rotation/display-seconds" && request.method === "POST") {
        const body = await readJsonBody(request);
        displaySecondsOverride = normalizeDisplaySeconds(body.seconds);
        logDisplaySeconds(latestRotation?.rotationSeconds ?? 10);
        const handled = await handleScoreApi(response, display, rotationEngine, activeCardId, rotationPaused, displaySeconds);
        latestState = handled.legacyState;
        latestRotation = handled.rotation;
        scheduleBackendRotation(displaySecondsOverride * 1000);
        broadcastRotation();
        return;
      }

      if (url.pathname === "/api/rotation/select" && request.method === "POST") {
        const body = await readJsonBody(request);
        const cardId = typeof body.cardId === "string" ? body.cardId : "";
        if (!cardId) {
          response.writeHead(400, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "cardId is required" }));
          return;
        }

        const currentRotation = await rotationEngine.refresh();
        if (!currentRotation.cards.some((card) => card.id === cardId)) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: `Display card not found: ${cardId}` }));
          return;
        }

        const handled = await handleScoreApi(response, display, rotationEngine, cardId, rotationPaused, displaySeconds);
        activeCardId = cardId;
        latestState = handled.legacyState;
        latestRotation = handled.rotation;
        scheduleBackendRotation();
        broadcastRotation();
        return;
      }

      if (url.pathname === "/api/rotation/pause" && request.method === "POST") {
        const body = await readJsonBody(request);
        rotationPaused = Boolean(body.paused);
        const handled = await handleScoreApi(response, display, rotationEngine, activeCardId, rotationPaused, displaySeconds);
        latestState = handled.legacyState;
        latestRotation = handled.rotation;
        if (rotationPaused) stopBackendRotation();
        else scheduleBackendRotation();
        broadcastRotation();
        return;
      }

      if (url.pathname.startsWith("/api/google-calendar/")) {
        try {
          const handled = await handleGoogleCalendarApi(request, response, url, googleCalendar, () => calendarDisconnected("google-calendar-next-event"));
          if (handled) {
            if (request.method === "POST" && url.pathname.endsWith("/selected-calendar")) invalidateCalendarRotation(rotationEngine);
            return;
          }
        } catch (error) {
          sendGoogleCalendarError(response, error);
          return;
        }
      }

      if (url.pathname.startsWith("/api/calendar/icloud/")) {
        const handled = await handleICloudCalendarApi(request, response, url, icloudCalendar, () => calendarDisconnected("icloud-calendar-next-event"));
        if (handled) {
          if (request.method === "POST" && url.pathname.endsWith("/selected-calendar")) invalidateCalendarRotation(rotationEngine);
          return;
        }
      }

      if (url.pathname === "/api/sleep-schedule") {
        if (request.method === "POST") {
          try {
            await sleepSchedule.save(await readJsonBody(request));
          } catch (error) {
            if (!(error instanceof SleepScheduleError || error instanceof SyntaxError)) throw error;
            sendJson(response, { error: error.message }, 400);
            return;
          }
          applySleepSchedule();
        } else if (request.method !== "GET") {
          sendJson(response, { error: "Use GET or POST." }, 405);
          return;
        }
        sendJson(response, sleepSchedule.status());
        return;
      }

      if (url.pathname === "/api/browser-settings" && request.method === "GET") {
        sendJson(response, await browserSettings.get());
        return;
      }

      if (url.pathname === "/api/browser-settings" && request.method === "POST") {
        sendJson(response, await browserSettings.save(await readJsonBody(request)));
        return;
      }

      if (url.pathname === "/api/location" && request.method === "GET") {
        sendJson(response, await locationService.current());
        return;
      }

      if (url.pathname === "/api/location/detect" && request.method === "POST") {
        sendJson(response, await locationService.detectByIp());
        return;
      }

      if (url.pathname === "/api/location" && request.method === "POST") {
        const body = await readJsonBody(request);
        const zip = typeof body.zip === "string" ? body.zip : "";
        sendJson(response, await locationService.saveZip(zip));
        return;
      }

      if (url.pathname === "/api/display/status") {
        const status = display.refreshConnectionStatus();
        if (status.status === "error" && autoReconnectEnabled) scheduleReconnect(0);
        sendJson(response, status);
        return;
      }

      if (url.pathname === "/api/display/connect" && request.method === "POST") {
        enableAutoReconnect();
        const status = await display.connect();
        if (status.status !== "connected") scheduleReconnect();
        scheduleBackendRotation();
        sendJson(response, status);
        return;
      }

      if (url.pathname === "/api/display/disconnect" && request.method === "POST") {
        autoReconnectEnabled = false;
        stopReconnect();
        stopBackendRotation();
        sendJson(response, await display.disconnect());
        return;
      }

      if (url.pathname === "/api/display/send-current" && request.method === "POST") {
        const body = await readJsonBody(request);
        const cardId = typeof body.cardId === "string" ? body.cardId : undefined;
        if (display.isSleeping()) {
          sendJson(response, { error: "The display is in scheduled sleep. To send now, turn off the schedule in Sleep Setup." }, 409);
          return;
        }
        const selected = selectCard(latestRotation, cardId ?? activeCardId);
        const card = selected?.type === "sleep-countdown" ? currentCountdown() : selected;
        if (selected?.type === "sleep-countdown" && !card) {
          sendJson(response, { error: "The sleep countdown is no longer active." }, 409);
          return;
        }
        if (card) {
          enableAutoReconnect();
          const status = await display.sendCard(card);
          if (status.status === "error") scheduleReconnect(0);
          sendJson(response, status);
          return;
        }

        const mode = body.mode === "next_game" ? "next_game" : "live_score";
        const game = selectGameForMode(latestState, mode);
        if (!game) {
          response.writeHead(409, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "No display item has been fetched yet." }));
          return;
        }
        enableAutoReconnect();
        const status = await display.sendGame(game, mode);
        if (status.status === "error") scheduleReconnect(0);
        sendJson(response, status);
        return;
      }

      if (url.pathname === "/api/display/auto-send" && request.method === "POST") {
        const body = await readJsonBody(request);
        const status = display.setAutoSend(Boolean(body.enabled));
        if (status.autoSend) {
          enableAutoReconnect();
          scheduleBackendRotation();
        } else {
          stopBackendRotation();
        }
        sendJson(response, status);
        return;
      }

      if (url.pathname === "/api/display/intensity" && request.method === "POST") {
        const body = await readJsonBody(request);
        sendJson(response, display.setIntensity(Number(body.intensity)));
        return;
      }

      if (vite) {
        await runViteMiddleware(vite.middlewares, request, response);
        if (response.writableEnded) return;
      }

      await serveStatic(url.pathname, response);
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, () => { server.off("error", reject); resolve(); });
  });
  enableAutoReconnect();
  const sleepTimer = setInterval(applySleepSchedule, 1000);
  sleepTimer.unref();
  const address = server.address();

  return {
    url: `http://localhost:${typeof address === "object" && address ? address.port : port}`,
    close: async () => {
      clearInterval(sleepTimer);
      stopBackendRotation();
      stopReconnect();
      for (const client of rotationEventClients) client.end();
      rotationEventClients.clear();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
      await vite?.close();
    }
  };
}

function reconnectDelayMs(attempts: number): number {
  return Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** Math.min(attempts, 4));
}

function normalizeDisplaySeconds(value: unknown): number {
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return 3;
  return Math.max(3, Math.round(seconds));
}

function log(icon: string, message: string): void {
  logWithClock(`${icon} ${message}`);
}

function logVerbose(icon: string, message: string): void {
  if (DISPLAY_VERBOSE) log(icon, message);
}

function formatDelay(delayMs: number): string {
  if (delayMs <= 0) return "now";
  if (delayMs < 1000) return `${Math.round(delayMs)}ms`;
  return `${Math.round(delayMs / 1000)}s`;
}

function errorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `; cause=${error.cause.message}` : "";
  return `${error.message}${cause}`;
}

function rotationSkipReason(inFlight: boolean, autoSend: boolean, paused: boolean, ready: boolean): string {
  if (inFlight) return "tick busy";
  if (!autoSend) return "rotation off";
  if (paused) return "rotation paused";
  if (!ready) return "screen not ready";
  return "tick skipped";
}

function invalidateCalendarRotation(rotationEngine: RotationEngine): void {
  rotationEngine.invalidate((item) => item.type === "google-calendar-next-event" || item.type === "icloud-calendar-next-event");
}

async function createViteDevServer() {
  if (process.env.GLANCEBOARD_VITE_DEV !== "true") return undefined;

  const { createLogger, createServer } = await import("vite");
  const logger = createLogger();
  const warn = logger.warn.bind(logger);
  const warnOnce = logger.warnOnce.bind(logger);
  const shouldIgnore = (message: string) =>
    message.startsWith("Sourcemap for ") && message.includes("/taggedjs/main/dist/js/");
  logger.warn = (message, options) => {
    if (!shouldIgnore(message)) warn(message, options);
  };
  logger.warnOnce = (message, options) => {
    if (!shouldIgnore(message)) warnOnce(message, options);
  };

  return createServer({
    root: path.resolve(process.cwd(), "client"),
    appType: "spa",
    customLogger: logger,
    server: { middlewareMode: true }
  });
}

async function runViteMiddleware(
  middleware: { (request: http.IncomingMessage, response: http.ServerResponse, next: (error?: unknown) => void): void },
  request: http.IncomingMessage,
  response: http.ServerResponse
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    middleware(request, response, (error?: unknown) => error ? reject(error) : resolve());
    response.once("finish", resolve);
  });
}

async function handleICloudCalendarApi(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  url: URL,
  icloudCalendar: ICloudCalendarService,
  onDisconnect: () => Promise<void>
): Promise<boolean> {
  if (url.pathname === "/api/calendar/icloud/status" && request.method === "GET") {
    sendJson(response, await icloudCalendar.status());
    return true;
  }

  if (url.pathname === "/api/calendar/icloud/connect" && request.method === "POST") {
    const body = await readJsonBody(request);
    const calendars = await icloudCalendar.connect({
      appleId: typeof body.appleId === "string" ? body.appleId : undefined,
      appSpecificPassword: typeof body.appSpecificPassword === "string" ? body.appSpecificPassword : undefined
    });
    sendJson(response, { status: await icloudCalendar.status(), calendars });
    return true;
  }

  if (url.pathname === "/api/calendar/icloud/disconnect" && request.method === "POST") {
    await icloudCalendar.disconnect();
    await onDisconnect();
    sendJson(response, await icloudCalendar.status());
    return true;
  }

  if (url.pathname === "/api/calendar/icloud/calendars" && request.method === "GET") {
    sendJson(response, { calendars: await icloudCalendar.listCalendars() });
    return true;
  }

  if (url.pathname === "/api/calendar/icloud/selected-calendar" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (body.calendarIds !== undefined && (!Array.isArray(body.calendarIds) || body.calendarIds.some(id => typeof id !== "string"))) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "calendarIds must be an array of strings" }));
      return true;
    }
    const calendarId = typeof body.calendarId === "string" ? body.calendarId : "";
    const calendarName = typeof body.calendarName === "string" ? body.calendarName : undefined;
    const eventShowCount = typeof body.eventShowCount === "number" ? body.eventShowCount : undefined;
    const settings = await icloudCalendar.saveSelectedCalendar(Array.isArray(body.calendarIds) ? body.calendarIds as string[] : calendarId, calendarName, eventShowCount);
    await onDisconnect();
    sendJson(response, { settings, status: await icloudCalendar.status() });
    return true;
  }

  if (url.pathname === "/api/calendar/icloud/events" && request.method === "GET") {
    const calendarId = url.searchParams.get("calendarId") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 3);
    if (url.searchParams.get("refresh") === "1") icloudCalendar.clearCache(calendarId);
    sendJson(response, {
      events: await icloudCalendar.getUpcomingEvents(calendarId, Number.isFinite(limit) ? limit : 3)
    });
    return true;
  }

  if (url.pathname === "/api/calendar/icloud/install-rotation-items" && request.method === "POST") {
    const body = await readJsonBody(request);
    const calendarId = typeof body.calendarId === "string" ? body.calendarId : undefined;
    const eventShowCount = typeof body.eventShowCount === "number" ? body.eventShowCount : undefined;
    await icloudCalendar.installRotationItems(calendarId, eventShowCount);
    sendJson(response, { ok: true, status: await icloudCalendar.status() });
    return true;
  }

  return false;
}

async function handleGoogleCalendarApi(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  url: URL,
  googleCalendar: GoogleCalendarService,
  onDisconnect: () => Promise<void>
): Promise<boolean> {
  if (url.pathname === "/api/google-calendar/status" && request.method === "GET") {
    sendJson(response, await googleCalendar.status());
    return true;
  }

  if (url.pathname === "/api/google-calendar/credentials" && request.method === "POST") {
    const body = await readJsonBody(request);
    await googleCalendar.saveCredentials({
      clientId: typeof body.clientId === "string" ? body.clientId : undefined,
      clientSecret: typeof body.clientSecret === "string" ? body.clientSecret : undefined,
      redirectUri: typeof body.redirectUri === "string" ? body.redirectUri : undefined
    });
    sendJson(response, await googleCalendar.status());
    return true;
  }

  if (url.pathname === "/api/google-calendar/auth/start" && request.method === "GET") {
    try {
      response.writeHead(302, { location: await googleCalendar.buildAuthUrl() });
      response.end();
    } catch (error) {
      sendHtml(response, "Google Calendar setup needed", "Google sign-in hasn’t been enabled on this board. Return to Calendars and contact the board owner, or open Board owner settings if you manage this board.");
    }
    return true;
  }

  if (url.pathname === "/api/google-calendar/auth/callback" && request.method === "GET") {
    const code = url.searchParams.get("code");
    if (!code) {
      sendHtml(response, "Google Calendar not connected", url.searchParams.get("error") === "access_denied"
        ? "You cancelled or declined Calendar access. Nothing was connected. Return to Calendars to try again."
        : "Google did not return a sign-in code. Return to Calendars and choose Connect Google Calendar again.");
      return true;
    }

    try {
      await googleCalendar.handleCallback(code, url.searchParams.get("state") ?? undefined);
      response.writeHead(302, { location: "/#/calendars", "cache-control": "no-store" });
      response.end();
    } catch (error) {
      sendHtml(response, "Google Calendar setup failed", error instanceof Error && /^(Google |Calendar permission)/.test(error.message)
        ? error.message : "Sign-in could not be completed. Return to Calendars and try connecting again.");
    }
    return true;
  }

  if (url.pathname === "/api/google-calendar/auth/logout" && request.method === "POST") {
    await googleCalendar.logout();
    await onDisconnect();
    sendJson(response, await googleCalendar.status());
    return true;
  }

  if (url.pathname === "/api/google-calendar/calendars" && request.method === "GET") {
    sendJson(response, { calendars: await googleCalendar.listCalendars() });
    return true;
  }

  if (url.pathname === "/api/google-calendar/selected-calendar" && request.method === "POST") {
    const body = await readJsonBody(request);
    if (body.calendarIds !== undefined && (!Array.isArray(body.calendarIds) || body.calendarIds.some(id => typeof id !== "string"))) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "calendarIds must be an array of strings" }));
      return true;
    }
    const calendarId = typeof body.calendarId === "string" ? body.calendarId : "";
    const calendarName = typeof body.calendarName === "string" ? body.calendarName : undefined;
    if (!calendarId && !Array.isArray(body.calendarIds)) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "calendarId is required" }));
      return true;
    }
    const settings = await googleCalendar.saveSelectedCalendar(Array.isArray(body.calendarIds) ? body.calendarIds as string[] : calendarId, calendarName);
    await onDisconnect();
    sendJson(response, { settings, status: await googleCalendar.status() });
    return true;
  }

  if (url.pathname === "/api/google-calendar/events" && request.method === "GET") {
    const calendarId = url.searchParams.get("calendarId") ?? undefined;
    const limit = Number(url.searchParams.get("limit") ?? 3);
    sendJson(response, { events: await googleCalendar.getUpcomingEvents(calendarId, Number.isFinite(limit) ? limit : 3) });
    return true;
  }

  if (url.pathname === "/api/google-calendar/hide-from-display" && request.method === "POST") {
    await googleCalendar.hideFromDisplay();
    sendJson(response, await googleCalendar.status());
    return true;
  }

  if (url.pathname === "/api/google-calendar/install-rotation-items" && request.method === "POST") {
    const body = await readJsonBody(request);
    const calendarId = typeof body.calendarId === "string" ? body.calendarId : undefined;
    await googleCalendar.installRotationItems(calendarId);
    sendJson(response, { ok: true });
    return true;
  }

  return false;
}

async function handleScoreApi(
  response: http.ServerResponse,
  display: DotMatrixController,
  rotationEngine: RotationEngine,
  preferredCardId: string | undefined,
  paused: boolean,
  effectiveRotationSeconds?: (normalSeconds: number) => number
): Promise<{ legacyState: NbaDisplayState; rotation: RotationDisplayState; payload: RotationPayload }> {
  const state = await fetchNbaDisplayStateSafe();
  const rotation = await rotationEngine.refresh();
  if (effectiveRotationSeconds) rotation.rotationSeconds = effectiveRotationSeconds(rotation.rotationSeconds);
  if (preferredCardId) {
    const activeCard = rotationEngine.select(preferredCardId);
    if (activeCard) rotation.activeCard = activeCard;
  }
  rotation.paused = paused;
  const fallbackGame = state.currentGame ?? state.nextGame ?? noGameState();
  const payload = buildScoreResponse(state, fallbackGame, rotation);

  sendJson(response, payload);

  return { legacyState: state, rotation, payload };
}

async function fetchNbaDisplayStateSafe(fallback?: NbaDisplayState): Promise<NbaDisplayState> {
  try {
    return await fetchNbaDisplayState();
  } catch (error) {
    const detail = errorDetail(error);
    log("⚠️", `NBA display fetch failed: ${detail}`);
    if (fallback) return { ...fallback, error: detail };
    return offlineNbaDisplayState(detail);
  }
}

function offlineNbaDisplayState(error: string): NbaDisplayState {
  return {
    mode: "live_score",
    lastUpdated: new Date().toISOString(),
    error,
    debug: {
      todayEvents: 0,
      scheduleEvents: 0,
      finalsEvents: 0,
      fetchedDates: []
    }
  };
}

function buildScoreResponse(state: NbaDisplayState, fallbackGame: NormalizedGameScore, rotation: RotationDisplayState): RotationPayload {
  const activeCard = rotation.activeCard;
  return {
    state,
    displays: {
      live_score: state.currentGame
        ? {
            readableLines: state.currentGame.displayLines,
            dotMatrix: renderNbaGameToMatrix(state.currentGame)
          }
        : undefined,
      next_game: state.nextGame
        ? {
            readableLines: formatNextGameForDisplay(state.nextGame),
            dotMatrix: renderNbaNextGameToMatrix(state.nextGame)
          }
        : undefined
    },
    game: fallbackGame,
    dotMatrix: activeCard ? renderDisplayCardPreviewMatrix(activeCard) : renderNbaDisplayModeToMatrix(state.mode, selectGameForMode(state, state.mode) ?? fallbackGame),
    rotation: {
      ...rotation,
      cards: rotation.cards.map(serializeCard),
      activeCard: rotation.activeCard ? serializeCard(rotation.activeCard) : undefined
    },
    fetchedAt: new Date().toISOString(),
    source: "espn"
  };
}

function serializeCard(card: NormalizedDisplayCard): NormalizedDisplayCard & { dotMatrix: string[][] } {
  const { raw: _raw, ...rest } = card;
  return {
    ...rest,
    dotMatrix: renderDisplayCardPreviewMatrix(card)
  };
}

function selectCard(state: RotationDisplayState | undefined, id: string | undefined): NormalizedDisplayCard | undefined {
  if (!state) return undefined;
  if (id) return state.cards.find((card) => card.id === id);
  return state.activeCard;
}

function selectGameForMode(state: NbaDisplayState | undefined, mode: NbaDisplayMode): NormalizedGameScore | undefined {
  if (!state) return undefined;
  return mode === "next_game" ? state.nextGame : state.currentGame;
}

function noGameState(): NormalizedGameScore {
  return {
    status: "no_game",
    league: "NBA",
    displayLines: ["NO NBA", "GAMES"]
  };
}

async function serveStatic(pathname: string, response: http.ServerResponse): Promise<void> {
  const safePath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.normalize(path.join(publicDir, safePath));

  if (!filePath.startsWith(publicDir)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const body = await readFile(filePath);
    response.writeHead(200, { "content-type": contentType(filePath) });
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  return "application/octet-stream";
}

function sendJson(response: http.ServerResponse, payload: unknown, status = 200): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(payload));
}

function sendHtml(response: http.ServerResponse, title: string, message: string): void {
  response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  response.end(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/#/calendars">Return to Calendars</a></p></body></html>`);
}

function sendGoogleCalendarError(response: http.ServerResponse, error: unknown): void {
  const status = error instanceof NotConfiguredError ? 400 : error instanceof CalendarRequestError && [401, 403].includes(error.status) ? error.status : 502;
  const message = calendarFailure(error).detail.replace("; retrying automatically", "; try Refresh or reconnect your account");
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify({ error: message, code: error instanceof CalendarRequestError ? error.code : undefined, setupUrl: error instanceof CalendarRequestError ? error.setupUrl : undefined }));
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    if (character === "&") return "&amp;";
    if (character === "<") return "&lt;";
    if (character === ">") return "&gt;";
    if (character === "\"") return "&quot;";
    return "&#39;";
  });
}

async function readJsonBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}
