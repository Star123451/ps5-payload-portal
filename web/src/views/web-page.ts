import type { AppContext } from "../app-types";
import { h, setText } from "../dom";
import type { CatalogItem } from "../types";
import { webPageUrl } from "../web-page";

/** A link to the payload's own web page, or null when there is no page to link to. */
export function webPageLink({ state }: AppContext, item: CatalogItem | undefined): HTMLAnchorElement | null {
  const href = webPageUrl(state.loader, item);
  if (!href) return null;
  const link = h("a", { class: "btn", href, target: state.onConsole ? null : "_blank", rel: "noreferrer", "data-focus-key": "web" }, "Open web page");
  link.addEventListener("click", (event) => {
    if (link.getAttribute("aria-disabled") === "true") event.preventDefault();
  });
  return link;
}

/** While the page isn't up yet the link stays focusable but does nothing, because opening it shows a browser error. */
export function updateWebPageLink(link: HTMLAnchorElement, webPage: "waiting" | "ready" | "no-answer" | undefined): void {
  link.setAttribute("aria-disabled", String(webPage === "waiting"));
  setText(link, webPage === "no-answer" ? "Try the page anyway" : "Open web page");
}
