import type { AppContext } from "../app-types";
import { drawCloth } from "../cloth";
import { h, setText } from "../dom";
import { firmwareStatus, statusMark, statusText, type FirmwareStatus } from "../firmware";
import { activationGrace, arrowDirection } from "../input";
import type { PresetOffer } from "../presets";
import type { CatalogItem } from "../types";
import { isExclusive } from "./guide-copy";
import { actionRow, button, type GuidePage } from "./guide-page";

interface Choice {
  /** The preset's id, or null for picking from the list. */
  id: string | null;
  option: HTMLButtonElement;
  panel: HTMLElement;
  go: HTMLButtonElement;
}

/** Sets on the left, what the highlighted one does on the right. Starting one takes two presses: the set, then Run. */
export function createChoosePage(
  { state }: AppContext,
  offers: readonly PresetOffer[],
  /** The set they were looking at before, so coming back doesn't lose their place. */
  before: string | null | undefined,
  on: { run(presetId: string): void; own(): void; back(): void },
): GuidePage {
  const swatches: { canvas: HTMLCanvasElement; item: CatalogItem }[] = [];
  const statuses: { item: CatalogItem; line: HTMLElement; shown: string }[] = [];
  const idle = () => state.loaderStatus.state === "ready" && state.operation?.outcome !== "working";

  const choice = (id: string | null, name: string, purpose: string, body: (Node | null)[], goLabel: string, onGo: () => void): Choice => {
    const go = button(goLabel, onGo);
    const option = h("button", { class: "guide-option", type: "button", focus: () => select(choices.find((each) => each.option === option)!), click: () => enter() }, h("b", null, name), h("span", null, purpose));
    const panel = h("div", { class: "guide-panel on-baize", hidden: true }, h("h2", null, name), ...body, actionRow(go));
    return { id, option, panel, go };
  };

  const payload = (item: CatalogItem, does: string) => {
    const canvas = h("canvas", { "aria-hidden": "true" });
    const line = h("p", { class: "guide-status" });
    swatches.push({ canvas, item });
    statuses.push({ item, line, shown: "" });
    return h("li", null, canvas, h("div", null, h("h3", null, item.name), h("p", null, does), line));
  };

  const busy = h("p", { class: "guide-note", role: "status", hidden: true }, "The console is still busy with something else. Wait a moment.");
  const choices: Choice[] = offers.map(({ preset, items }) =>
    choice(preset.id, preset.name, preset.purpose, [
      h("ul", null, ...items.map((item) => payload(item, preset.payloads.find(({ id }) => id === item.id)!.does))),
      items.some(({ id }) => isExclusive(id)) ? h("p", { class: "guide-note" }, "Did your jailbreak already start etaHEN, kstuff or another enabler? Then don't run this one.") : null,
      items.length > 1 ? h("p", { class: "guide-note" }, "They start one after the other. Each usually takes about 10 seconds.") : null,
    ], items.length === 1 ? "Run it" : items.length === 2 ? "Run both" : `Run all ${items.length}`, () => idle() && on.run(preset.id)));
  const own = choice(null, "Pick my own", "See everything in the portal.", [
    h("p", null, "The full list has file tools, save tools, network tools and more. You start each payload yourself."),
    h("p", { class: "guide-note" }, "First, two things worth knowing: what a restart does, and the controls."),
  ], "Next", on.own);
  choices.push(own);

  let selected = choices.find(({ id }) => id === before) ?? choices[0];
  function select(next: Choice): void {
    selected = next;
    for (const each of choices) {
      each.panel.hidden = each !== next;
      each.option.setAttribute("aria-current", String(each === next));
    }
  }

  function enter(): void {
    selected.go.focus();
    activationGrace.arm();
  }

  function leave(): void {
    selected.option.focus();
    activationGrace.arm();
  }

  const element = h("section", { class: "guide-choose", "aria-labelledby": "guide-title" },
    h("div", { class: "guide-pick" }, h("h1", { id: "guide-title" }, "What do you want first?"), h("div", { class: "guide-options" }, ...choices.map(({ option }) => option))),
    h("div", { class: "guide-panels" }, ...choices.map(({ panel }) => panel), busy));

  // The nearest control isn't always the right one here: leaving Run must not land on another set and change the page.
  element.addEventListener("keydown", (event) => {
    const direction = arrowDirection(event.key);
    if (!direction) return;
    const index = choices.findIndex(({ option }) => option === document.activeElement);
    const target = index < 0
      ? direction === "left" ? selected.option : null
      : direction === "right" ? selected.go : direction === "up" ? choices[index - 1]?.option : direction === "down" ? choices[index + 1]?.option : null;
    event.preventDefault();
    event.stopPropagation();
    if (!target || event.repeat) return;
    activationGrace.release();
    target.focus();
  });

  function update(): void {
    for (const each of statuses) {
      const status = firmwareStatus(each.item, state.reports, state.firmware, state.reportsFailed);
      const text = statusLine(status, state.firmware);
      if (each.shown === text) continue;
      each.shown = text;
      each.line.replaceChildren(statusMark(status), h("span", null, text));
    }
    for (const { go } of choices) if (go !== own.go) go.setAttribute("aria-disabled", String(!idle()));
    busy.hidden = idle() || selected === own;
  }

  select(selected);
  for (const { canvas, item } of swatches) drawCloth(canvas, item.release.sha256, { threads: 16 });

  return {
    element,
    start: selected.option,
    update,
    back: {
      label: "Back",
      run: () => (document.activeElement === selected.go ? leave() : on.back()),
    },
  };
}

function statusLine(status: FirmwareStatus, firmware: string | null): string {
  const { primary } = statusText(status);
  if (firmware === null || status.kind === "unavailable") return primary;
  const line = `${primary} on ${firmware}`;
  return status.kind === "verified" ? `${line}, verified` : status.kind === "untested" ? `${line}. It may still work.` : line;
}
