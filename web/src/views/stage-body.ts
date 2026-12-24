import { h, setText, TV_LAYOUT } from "../dom";
import { statusMark, statusText, type FirmwareStatus } from "../firmware";

/** The text half of the stage: what it is, and whether it works on this firmware. */
export interface StageText {
  name: string;
  description: string;
  note: string;
  facts: string[];
  /** Null when the catalog no longer lists the payload, so nothing is known about it. */
  status: FirmwareStatus | null;
  firmware: string | null;
  /** Shown instead of a plain "Untested", with what is known about the version before. */
  warning?: string | null;
  fallback?: string | null;
}

export interface StageBody {
  readonly element: HTMLElement;
  update(text: StageText): void;
}

/** Names longer than this take a third line at full size. */
const LONG_NAME = 22;
/** Matches the fallbacks of --description-lines and --note-lines in browse.css. */
const MAX_LINES = 4;

export function createStageBody(...buttons: HTMLButtonElement[]): StageBody {
  const facts = h("p", { class: "stage-facts" });
  const name = h("h1", { class: "stage-name" });
  const description = h("p", { class: "stage-description" });
  const note = h("p", { class: "stage-note" });
  const mark = h("span", { class: "answer-mark" });
  const primary = h("p", { class: "answer-primary" });
  const source = h("p", { class: "answer-source" });
  const answer = h("div", { class: "answer" }, mark, h("div", null, primary, source));
  const actions = h("div", { class: "stage-actions" }, ...buttons);
  const element = h("div", { class: "stage-body" }, facts, name, description, note, answer, actions);
  let shown = "";

  /** Shortens the description, then the note, until the buttons fit. The details page has both in full. */
  function fit(): void {
    element.style.removeProperty("--description-lines");
    element.style.removeProperty("--note-lines");
    if (!TV_LAYOUT.matches || element.clientHeight === 0) return;
    const floor = element.getBoundingClientRect().bottom - parseFloat(getComputedStyle(element).paddingBottom) + 1;
    for (const [property, fewest] of [["--description-lines", 1], ["--note-lines", 2]] as const) {
      for (let lines = MAX_LINES - 1; lines >= fewest && actions.getBoundingClientRect().bottom > floor; lines--) {
        element.style.setProperty(property, String(lines));
      }
    }
  }
  new ResizeObserver(fit).observe(element);

  return {
    element,
    update(text) {
      const signature = JSON.stringify(text);
      if (signature === shown) return;
      shown = signature;
      facts.replaceChildren(...text.facts.map((fact) => h("span", null, fact)));
      setText(name, text.name);
      name.classList.toggle("long", text.name.length > LONG_NAME);
      setText(description, text.description);
      setText(note, text.note);
      note.hidden = text.note === "";
      answer.hidden = text.status === null;
      if (text.status) showStatus(text.status, text.firmware);
      if (text.warning) {
        setText(primary, text.warning);
        if (text.firmware && text.fallback) setText(source, text.fallback);
      }
      fit();
    },
  };

  function showStatus(status: FirmwareStatus, firmware: string | null): void {
    const words = statusText(status);
    mark.replaceChildren(statusMark(status));
    setText(primary, words.primary);
    if (!firmware) setText(source, "Choose it at the bottom of the page to see what works.");
    else if (status.kind === "unavailable") setText(source, "The community reports didn't load. Trying again soon.");
    else if (status.kind === "verified") setText(source, `Verified on firmware ${firmware}`);
    else if (status.kind === "community") setText(source, `Community reports on firmware ${firmware}`);
    else setText(source, words.source ? `${words.source} on firmware ${firmware}` : `Not enough reports on firmware ${firmware}`);
  }
}
