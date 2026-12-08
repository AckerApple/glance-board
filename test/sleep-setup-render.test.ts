import assert from "node:assert/strict";
import test from "node:test";
import { SleepSchedulePanel } from "../client/components/SleepSetup.tag.js";
import type { SleepSetupState } from "../client/state.js";

test("Sleep Setup renders two time inputs and reflects saved values and live board status", () => {
  type Args = [SleepSetupState, boolean];
  const component = SleepSchedulePanel as unknown as {
    inputs(handler: (args: Args) => void): void;
    original(...args: Args): { render(): string };
  };
  const orig = component.inputs;
  let update: (args: Args) => void = () => {};
  component.inputs = handler => { update = handler; };
  try {
    const state: SleepSetupState = {
      enabled: false, sleepTime: "22:00", wakeTime: "07:00", timeZone: "America/New_York",
      loaded: true, busy: false, message: ""
    };
    const panel = component.original(state, false);
    assert.match(panel.render(), /Enable daily sleep schedule/);
    assert.equal((panel.render().match(/type="time"/g) ?? []).length, 2);
    assert.match(panel.render(), /22:00/);
    assert.match(panel.render(), /07:00/);
    assert.match(panel.render(), /America\/New_York/);
    assert.match(panel.render(), /Display awake/);
    update([{ ...state, enabled: true, sleepTime: "21:15", message: "Schedule saved." }, true]);
    assert.match(panel.render(), /21:15/);
    assert.match(panel.render(), /Display asleep/);
    assert.match(panel.render(), /Schedule saved/);
  } finally { component.inputs = orig; }
});
