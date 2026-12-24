import { h, setText } from "../dom";
import { arrowDirection, keyAction, type Direction, type KeyAction } from "../input";
import { CONTROLLER_SVG } from "./controller";
import { actionRow, button, type GuidePage } from "./guide-page";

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

/** The last page: what each button does in the list. Every press lights up on the drawing. */
export function createControlsPage(onOpen: () => void, onBack: () => void): GuidePage {
  const pad = createPad();
  const heard = h("p", { class: "visually-hidden", role: "status" });
  const hint = h("p", { class: "welcome-tip" }, "To see this guide again, select the loader status at the bottom left.");
  let leaving = 0;
  let circleShown = false;

  const light = (control: Control) => {
    pad.light(control);
    setText(heard, MEANING[control]);
  };

  const open = button("Open the list", () => {
    if (leaving) return;
    light("cross");
    leaving = window.setTimeout(onOpen, SHOW_PRESS_MS);
  });
  const element = h("section", { class: "welcome-page", "aria-labelledby": "guide-title" },
    h("div", { class: "welcome-head" }, h("h1", { id: "guide-title" }, "Now explore the list"), h("p", { class: "welcome-lead" }, "Press a button to see what it does.")),
    pad.element,
    h("ul", { class: "visually-hidden" }, ...["D-pad: move", "Left stick: move the cursor", "Cross: select", "Circle: go back", "L1 and R1: change category", "Triangle: details", "Square: save"].map((line) => h("li", null, line))),
    h("div", { class: "welcome-end" }, actionRow(open), h("div", null, h("p", null, "Choosing a payload takes you to Run. Press Cross again to start it."), hint)),
    heard);

  // Capture phase, because the arrows and Circle are acted on further down and may be stopped there.
  const onKeyDown = (event: KeyboardEvent) => {
    if (element.closest("[inert]")) return;
    const direction = arrowDirection(event.key);
    if (direction) return light(direction);
    const action = keyAction(event.key, event.keyCode);
    if (action) light(action);
  };
  document.addEventListener("keydown", onKeyDown, true);

  let cursor = "";
  element.addEventListener("pointermove", ({ screenX, screenY }) => {
    // The first report only says where the cursor rests.
    const moved = cursor !== "" && cursor !== `${screenX},${screenY}`;
    cursor = `${screenX},${screenY}`;
    if (moved) pad.light("stick");
  });
  element.addEventListener("click", (event) => {
    if (event.target instanceof Element && !event.target.closest("button")) light("cross");
  });

  return {
    element,
    start: open,
    back: {
      label: "Back",
      run() {
        if (circleShown) return onBack();
        circleShown = true;
        setText(hint, "Press Circle again to go back.");
        setText(heard, "Go back. Press Circle again to go back.");
      },
    },
    destroy() {
      document.removeEventListener("keydown", onKeyDown, true);
      clearTimeout(leaving);
      pad.destroy();
    },
  };
}

/** The drawing, with the parts that answer a press. Controls are named in data-control, their words in data-label. */
function createPad(): { element: Element; light(control: Control): void; destroy(): void } {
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
    destroy() {
      clearTimeout(timer);
    },
  };
}
