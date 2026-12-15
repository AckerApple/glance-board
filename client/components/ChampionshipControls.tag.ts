import { div, h2, input, label, p, section, span, subscribe, tag } from "taggedjs";
import { CHAMPIONSHIP_OPTIONS, championshipItemIds } from "../../src/rotation/championships.js";
import { actions } from "../controller.js";
import { presentLabel } from "../presentation.js";
import { rotation$, sports$ } from "../state.js";
import type { DisplayItem } from "../types.js";

export const ChampionshipControls = tag(() => subscribe.all([rotation$, sports$], ([[rotation], [sports]]) =>
  ChampionshipPanel(rotation.payload?.rotation?.items, sports.busy, sports.championshipMessage ?? "")
));

export const ChampionshipPanel = tag((items: DisplayItem[] | undefined, busy: boolean, message: string) => {
  ChampionshipPanel.inputs(([next, saving, status]) => { items = next; busy = saving; message = status; });
  const checked = (id: string) => !items || championshipItemIds(id).every(key => items?.some(item => item.id === key && item.enabled));
  const mixed = (id: string) => Boolean(items && !checked(id) && championshipItemIds(id).some(key => items?.some(item => item.id === key && item.enabled)));
  return section.class`calendar-provider-card`.attr("aria-labelledby", "championship-title")(
    h2.id("championship-title")("🏆 Championships"),
    p.class`muted`("Checked championships join the rotation when there’s a live game or an announced upcoming matchup."),
    div.class`championship-options`(CHAMPIONSHIP_OPTIONS.map(option =>
      label.class`checkbox`(
        input.type("checkbox").attr("data-championship", option.id)
          .checked(() => checked(option.id))
          .attr("indeterminate", () => mixed(option.id))
          .disabled(() => !items || busy)
          .onChange(async (event: Event) => {
            const checkbox = event.target as HTMLInputElement;
            if (!await actions.setChampionshipEnabled(option.id, checkbox.checked)) {
              checkbox.checked = checked(option.id);
              checkbox.indeterminate = mixed(option.id);
            }
          })(),
        span(presentLabel(option.label, { league: option.league }))
      ).key(option.id)
    )),
    p.class`muted`.attr("role", "status")(() => message)
  );
});
