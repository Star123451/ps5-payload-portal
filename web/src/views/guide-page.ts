import { h } from "../dom";
import type { ArtBand } from "./console-art";

export interface Picture {
  loader: "ready" | "checking" | "missing";
  bands: readonly ArtBand[];
}

/** One screen of the guide. It is built when it opens, so it never carries anything over from an earlier visit. */
export interface GuidePage {
  readonly element: HTMLElement;
  /** Where the highlight starts. */
  readonly start: HTMLElement;
  /** The console beside the words. Pages without it use the full width. */
  picture?(): Picture;
  update?(): void;
  /** Circle, with its words for the button hints. */
  readonly back: { label: string; run(): void };
  destroy?(): void;
}

export const button = (label: string, click: () => void) => h("button", { class: "btn", type: "button", click }, label);

export const actionRow = (...buttons: (Node | null)[]) => h("div", { class: "welcome-actions" }, ...buttons);

/** The left half of a page with a picture. */
export function words(title: string | HTMLElement, lead: string | HTMLElement, ...rest: (Node | null)[]): HTMLElement {
  return h("section", { class: "guide-words", "aria-labelledby": "guide-title" },
    typeof title === "string" ? h("h1", { id: "guide-title" }, title) : title,
    typeof lead === "string" ? h("p", { class: "welcome-lead" }, lead) : lead,
    ...rest);
}
