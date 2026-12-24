import type { AppContext } from "../app-types";
import { h } from "../dom";
import type { CatalogItem } from "../types";

/** The payload's own web page on the console, or null when it has none or we don't know the console's address. */
export function webPageLink({ state }: AppContext, item: CatalogItem | undefined): HTMLAnchorElement | null {
  const target = state.loader?.target;
  if (!item?.webPort || !target) return null;
  const host = target.kind === "console" ? "127.0.0.1" : target.host;
  return h("a", { class: "btn", href: `http://${host}:${item.webPort}/`, target: target.kind === "console" ? null : "_blank", rel: "noreferrer", "data-focus-key": "web" }, "Open web page");
}
