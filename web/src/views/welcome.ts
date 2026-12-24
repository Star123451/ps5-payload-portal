import type { AppContext, View } from "../app-types";
import { h, setText } from "../dom";
import { activationGrace, arrowDirection, keyAction, type Direction, type KeyAction } from "../input";
import { hasDialog } from "../store";
import { CONTROLLER_SVG } from "./controller";

/** The first-visit guide: what each button does, then the home screen icon. */

export interface Welcome extends View {
  /** Circle. On the controls page the first press only shows what it does. */
  back(): void;
}

type Control = Direction | KeyAction | "cross" | "stick";

const MEANING: Record<Control, string> = {
  up: "Move",
  down: "Move",
  left: "Move",
  right: "Move",
  cross: "Select",
  stick: "Move the cursor",
  back: "Go back",
  secondary: "Details",
  tertiary: "Save",
  previous: "Change category",
  next: "Change category",
};
/** Long enough to see Cross light up before its press moves on. */
const SHOW_PRESS_MS = 350;

export function createWelcome({ state, actions }: AppContext): Welcome {
  const pad = createPad();
  const heard = h("p", { class: "visually-hidden", role: "status" });

  let page: "controls" | "icon" | null = null;
  let leaving = 0;
  let circleShown = false;
  let addingIcon = false;

  const button = (label: string, onClick: () => void) => h("button", { class: "btn", type: "button", click: onClick }, label);

  const next = button("Next", () => afterPress(() => (state.iconInstalled === true ? actions.closeWelcome() : show("icon"))));
  next.classList.add("welcome-next");
  const skip = button("Skip", () => afterPress(actions.closeWelcome));
  const circleHint = h("p", { class: "welcome-tip" });
  const controls = h("section", { class: "welcome-page", "aria-labelledby": "welcome-controls" },
    h("div", { class: "welcome-head" }, h("h1", { id: "welcome-controls" }, "Getting around"), h("p", { class: "welcome-lead" }, "Press a button to see what it does.")),
    pad.element,
    h("ul", { class: "visually-hidden" }, ...["D-pad: move", "Left stick: move the cursor", "Cross: select", "Circle: go back", "L1 and R1: change category", "Triangle: details", "Square: save"].map((line) => h("li", null, line))),
    h("div", { class: "welcome-end" },
      h("div", { class: "welcome-actions" }, next, skip),
      h("div", null, h("p", null, "Choosing a payload takes you to Run. Press Cross again to start it."), circleHint)));

  const iconTitle = h("h1", { id: "welcome-icon" });
  const iconText = h("p", { class: "welcome-lead" });
  const add = button("Add icon", () => {
    void actions.addIcon();
    addingIcon = state.operation?.kind === "add-icon";
  });
  const notNow = button("Not now", actions.closeWelcome);
  const icon = h("section", { class: "welcome-page welcome-ask", "aria-labelledby": "welcome-icon" },
    h("div", { class: "welcome-words" }, iconTitle, iconText,
      h("p", null, "You still have to run your jailbreak after each restart."),
      h("div", { class: "welcome-actions" }, add, notNow)),
    h("div", { class: "welcome-tile", "aria-hidden": "true" }, h("i"), h("span", null, "Payload Portal")));

  const element = h("div", { class: "welcome", role: "dialog", hidden: true }, controls, icon, heard);

  function show(target: "controls" | "icon"): void {
    page = target;
    controls.hidden = target !== "controls";
    icon.hidden = target !== "icon";
    element.setAttribute("aria-labelledby", `welcome-${target}`);
    updateIcon();
    focusOn(target === "controls" ? next : add.hidden ? notNow : add);
  }

  /** The mark brings the highlight back here if anything ever takes it away. */
  function focusOn(start: HTMLButtonElement): void {
    for (const each of [next, skip, add, notNow]) each.toggleAttribute("data-focus-default", each === start);
    start.focus();
    activationGrace.arm();
  }

  function updateIcon(): void {
    // Behind its dialog the page stays as it was, so nothing shifts when the dialog closes.
    if (state.operation && hasDialog(state.operation)) return;
    const offered = state.loaderStatus.state === "ready" && state.operation?.outcome !== "working";
    // The focused button must not vanish under the person's thumb.
    if (!offered && document.activeElement === add) focusOn(notNow);
    add.hidden = !offered;
    setText(notNow, offered ? "Not now" : "Start");
    setText(iconTitle, offered ? "Add Payload Portal to your home screen?" : "You can add a home screen icon later");
    setText(iconText, offered
      ? "Next time, open it from the Media tab. No address to type."
      : "Once the loader is ready, select its status at the bottom left.");
  }

  function afterPress(action: () => void): void {
    if (leaving) return;
    light("cross");
    leaving = window.setTimeout(() => {
      leaving = 0;
      if (state.welcome) action();
    }, SHOW_PRESS_MS);
  }

  function light(control: Control): void {
    pad.light(control);
    setText(heard, MEANING[control]);
  }

  // Capture phase, because the arrows and Circle are acted on further down and may be stopped there.
  document.addEventListener("keydown", (event) => {
    if (page !== "controls" || element.inert) return;
    const direction = arrowDirection(event.key);
    if (direction) return light(direction);
    const action = keyAction(event.key, event.keyCode);
    if (action) light(action);
  }, true);

  // A press on an empty spot would otherwise take the highlight away, even one the pause then ignores.
  element.addEventListener("mousedown", (event) => {
    if (event.target instanceof Element && !event.target.closest("button")) event.preventDefault();
  });
  let cursor = "";
  element.addEventListener("pointermove", ({ screenX, screenY }) => {
    // The first report only says where the cursor rests.
    const moved = cursor !== "" && cursor !== `${screenX},${screenY}`;
    cursor = `${screenX},${screenY}`;
    if (moved && page === "controls") pad.light("stick");
  });
  element.addEventListener("click", (event) => {
    if (page === "controls" && event.target instanceof Element && !event.target.closest("button")) light("cross");
  });

  return {
    element,
    update() {
      if (addingIcon && !(state.operation && hasDialog(state.operation))) {
        addingIcon = false;
        // Closing emits, and this already runs inside an update.
        queueMicrotask(() => state.welcome && actions.closeWelcome());
      }
      if (!state.welcome) {
        if (page === null) return;
        page = null;
        clearTimeout(leaving);
        leaving = 0;
        element.hidden = true;
        element.removeAttribute("aria-modal");
        return;
      }
      // The console answers while the first page shows. With an icon already there, nothing is left to offer.
      setText(next, state.iconInstalled === true ? "Start" : "Next");
      if (page !== null) {
        updateIcon();
        return;
      }
      circleShown = false;
      setText(circleHint, "You can also point with the cursor.");
      pad.reset();
      // Focus is confined to anything marked modal, so the mark comes and goes with the guide.
      element.hidden = false;
      element.setAttribute("aria-modal", "true");
      show("controls");
    },
    back() {
      if (page === "icon") {
        show("controls");
      } else if (circleShown) {
        actions.closeWelcome();
      } else {
        circleShown = true;
        setText(circleHint, "Press Circle again to close this guide.");
        setText(heard, "Go back. Press Circle again to close this guide.");
      }
    },
  };
}

/** The drawing, with the parts that answer a press. Controls are named in data-control, their words in data-label. */
function createPad(): { element: Element; light(control: Control): void; reset(): void } {
  const template = document.createElement("template");
  template.innerHTML = CONTROLLER_SVG;
  const element = template.content.firstElementChild!;
  const parts = [...element.querySelectorAll<SVGElement>("[data-control], [data-label]")];
  let timer = 0;

  return {
    element,
    light(control) {
      clearTimeout(timer);
      for (const part of parts) {
        const names = part.dataset.control ?? part.dataset.label ?? "";
        const pressed = names.split(" ").includes(control);
        part.classList.toggle("is-pressed", pressed);
        if (pressed) part.classList.add("is-tried");
      }
      timer = window.setTimeout(() => parts.forEach((part) => part.classList.remove("is-pressed")), 600);
    },
    reset() {
      clearTimeout(timer);
      for (const part of parts) part.classList.remove("is-pressed", "is-tried");
    },
  };
}
