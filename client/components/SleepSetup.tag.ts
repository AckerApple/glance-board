import { button, div, form, h2, input, label, p, section, subscribe, tag } from "taggedjs";
import { actions } from "../controller.js";
import { hardware$, sleepSetup$, updateSleepSetup, type SleepSetupState } from "../state.js";
import { uiLabel } from "../presentation.js";

export const SleepSetup = tag(() =>
  subscribe.all([sleepSetup$, hardware$], ([[state], [hardware]]) => SleepSchedulePanel(state, hardware.sleeping))
);

export const SleepSchedulePanel = tag((state: SleepSetupState, sleeping: boolean) => {
  SleepSchedulePanel.inputs(([next, asleep]) => { state = next; sleeping = asleep; });
  const disabled = () => !state.loaded || state.busy;
  const changeTime = (key: "sleepTime" | "wakeTime") => (event: Event) => {
    updateSleepSetup({ [key]: (event.target as HTMLInputElement).value, message: "Save to apply changes." });
  };
  return section.class`calendar-provider-card sleep-card`.attr("aria-labelledby", "dailySleepTitle")(
    h2.id("dailySleepTitle")("Daily schedule"),
    p.class`muted`(() => state.timeZone ? `Times use the board’s time zone: ${state.timeZone}.` : "Reading the board’s time zone…"),
    p.class`sleep-board-status`.attr("aria-live", "polite")(() => sleeping ? "💤 Display asleep" : "Display awake"),
    form.class`sleep-form`.onSubmit((event: Event) => {
      event.preventDefault();
      if (disabled()) return;
      const data = new FormData(event.currentTarget as HTMLFormElement);
      void actions.saveSleepSchedule({
        enabled: data.has("enabled"),
        sleepTime: String(data.get("sleepTime") ?? ""),
        wakeTime: String(data.get("wakeTime") ?? "")
      });
    })(
      label.class`checkbox sleep-toggle`(
        input.type("checkbox").attr("name", "enabled")
          .checked(() => state.enabled).disabled(disabled)
          .onChange((event: Event) => {
            updateSleepSetup({ enabled: (event.target as HTMLInputElement).checked, message: "Save to apply changes." });
          })(),
        "Enable daily sleep schedule"
      ),
      div.class`sleep-times`(
        label("Sleep time",
          input.type("time").attr("name", "sleepTime").attr("required", true)
            .value(() => state.sleepTime).disabled(disabled).onInput(changeTime("sleepTime"))()),
        label("Wake time",
          input.type("time").attr("name", "wakeTime").attr("required", true)
            .value(() => state.wakeTime).disabled(disabled).onInput(changeTime("wakeTime"))())
      ),
      p.class`muted`("An earlier wake time means the following morning. The board blanks the LEDs and holds rotation while asleep. The browser can be closed."),
      div.class`display-actions`(
        button.type("submit").disabled(disabled)(uiLabel("save", "Save schedule")),
        button.type("button").attr("hidden", () => state.loaded || state.busy)
          .onClick(actions.loadSleepSchedule)(uiLabel("refresh", "Retry"))
      )
    ),
    p.class`muted`.attr("role", "status")(() => state.message)
  );
});
