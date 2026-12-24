import type { AppContext, View } from "../app-types";
import { h } from "../dom";
import { activationGrace } from "../input";
import { offeredPresets } from "../presets";
import { createConsoleArt } from "./console-art";
import { createChoosePage } from "./guide-choose";
import { createControlsPage } from "./guide-controls";
import { createCheckingPage, createMissingPage, createNoPresetPage, createPayloadPage, createRestartPage, createStartPage } from "./guide-intro";
import type { GuidePage } from "./guide-page";
import { createAskPage, createLoadingPage, createPausedPage, createResultsPage } from "./guide-run";

/** The first-visit guide: what a jailbreak, the loader and a payload are, a first set to load, and the controls. */

export interface Welcome extends View {
  /** Circle. */
  back(): void;
  /** What Circle does here, for the button hints. */
  readonly backLabel: string;
}

/** How far the person got. Where a set is loading, its phase decides the page instead. */
type Step = "start" | "payload" | "choose" | "restart" | "controls";

/** Often enough for a steady weave, without redrawing on every frame. */
const TICK_MS = 100;

export function createWelcome(context: AppContext): Welcome {
  const { state, actions } = context;
  const art = createConsoleArt();
  const tile = h("div", { class: "welcome-tile", "aria-hidden": "true" }, h("i"), h("span", null, "Payload Portal"));
  const stage = h("div", { class: "guide-stage" });
  const picture = h("div", { class: "guide-picture", "aria-hidden": "true" }, art.element, tile);
  const element = h("div", { class: "welcome", role: "dialog", "aria-labelledby": "guide-title", hidden: true }, stage, picture);

  let step: Step = "start";
  /** The set chosen last, null for picking from the list. */
  let chosen: string | null | undefined;
  let page: GuidePage | null = null;
  let shown = "";
  let ticks: ReturnType<typeof setInterval> | undefined;

  const go = (to: Step) => {
    step = to;
    update();
  };

  /** Names the page to show. A new name is a new page, with a new highlight. */
  function pageName(): string {
    const { sequence, loaderStatus } = state;
    const phase = sequence?.phase;
    const after = step === "restart" || step === "controls";
    if (sequence && phase?.name === "running") return "loading";
    // Checking again keeps the page that asked for it.
    const noLoader = loaderStatus.state === "failed" || (loaderStatus.state === "checking" && shown === "missing");
    if (sequence && phase?.name === "paused") {
      const waiting = sequence.steps.filter(({ status }) => status === "waiting").length;
      const finished = waiting === 0 && (phase.why === "stopped" || phase.why === "returned");
      if (finished) return after ? step : "results";
      // The count is part of the name, because a stopped payload settles a moment after the page opens.
      if (phase.why !== "returned" || !noLoader) return `paused ${phase.why} ${phase.stepId} ${waiting}`;
    }
    if (after) return step;
    if (phase?.name === "done") return "results";
    if (noLoader) return "missing";
    if (phase?.name === "review" && phase.askRestart) return "ask";
    if (step === "start") return loaderStatus.state === "ready" ? "start" : "checking";
    return step === "choose" && offeredPresets(state).length === 0 ? "none" : step;
  }

  function build(name: string): GuidePage {
    const { sequence } = state;
    const close = actions.closeWelcome;
    const afterSet = () => go("restart");
    switch (name) {
      case "checking":
        return createCheckingPage(close);
      case "start":
        return createStartPage(() => go("payload"), close);
      case "missing":
        return createMissingPage(context, close);
      case "payload":
        return createPayloadPage(offeredPresets(state)[0]?.items[0] ?? state.catalog[0], { next: () => go("choose"), skip: close, back: () => go("start") });
      case "none":
        return createNoPresetPage(state.firmware, afterSet, () => go("payload"));
      case "choose":
        return createChoosePage(context, offeredPresets(state), chosen, { run: startSet, own: pickOwn, back: () => go("payload") });
      case "ask":
        return createAskPage(context, sequence!, (restarted) => {
          actions.answerRestart(restarted);
          actions.startSequence();
        }, actions.closeSequence);
      case "loading":
        return createLoadingPage(context, sequence!);
      case "results":
        return createResultsPage(context, sequence!, { next: afterSet, close });
      case "restart":
        return createRestartPage(context, () => go("controls"), () => go("choose"));
      case "controls":
        return createControlsPage(close, () => go("restart"));
      default:
        return createPausedPage(context, sequence!);
    }
  }

  function pickOwn(): void {
    chosen = null;
    go("restart");
  }

  function startSet(presetId: string): void {
    chosen = presetId;
    actions.openPreset(presetId);
    const phase = state.sequence?.phase;
    // With an open question the guide shows it first, and its answer starts the set.
    if (phase?.name === "review" && !phase.askRestart) actions.startSequence();
  }

  function draw(): void {
    if (page?.picture) art.update(page.picture());
  }

  function open(name: string): void {
    page?.destroy?.();
    clearInterval(ticks);
    shown = name;
    page = build(name);
    page.update?.();
    // The mark brings the highlight back here if anything ever takes it away.
    page.start.setAttribute("data-focus-default", "");
    element.dataset.page = name.split(" ")[0];
    picture.hidden = !page.picture;
    stage.replaceChildren(page.element);
    draw();
    if (name === "loading") ticks = setInterval(draw, TICK_MS);
    page.start.focus();
    activationGrace.arm();
  }

  function update(): void {
    if (!state.welcome) {
      if (!page) return;
      page.destroy?.();
      clearInterval(ticks);
      page = null;
      shown = "";
      step = "start";
      chosen = undefined;
      element.hidden = true;
      element.removeAttribute("aria-modal");
      stage.replaceChildren();
      return;
    }
    // Focus is confined to anything marked modal, so the mark comes and goes with the guide.
    element.hidden = false;
    element.setAttribute("aria-modal", "true");
    const name = pageName();
    if (name !== shown) return open(name);
    page?.update?.();
    draw();
  }

  // A press on an empty spot would otherwise take the highlight away, even one the pause then ignores.
  element.addEventListener("mousedown", (event) => {
    if (event.target instanceof Element && !event.target.closest("button, a")) event.preventDefault();
  });

  return {
    element,
    update,
    back() {
      // Circle stops a set. A press just as the last payload ends must not throw the results away.
      if ((element.dataset.page === "results" || element.dataset.page === "paused") && activationGrace.blocks()) return;
      page?.back.run();
    },
    get backLabel() {
      return page?.back.label ?? "Back";
    },
  };
}
