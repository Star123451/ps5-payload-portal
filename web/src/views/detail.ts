import type { AppContext, View } from "../app-types";
import { drawCloth } from "../cloth";
import { fallbackItem, fallbackText, newerItem, newerText, newVersionWarning } from "../firmware";
import { formatSize, glyph, h, setText } from "../dom";
import type { CatalogItem, SavedPayload } from "../types";
import { webPageUrl } from "../web-page";
import { createFirmwareTable } from "./firmware-table";
import { scrollWithArrows } from "./scroll";
import { createVoting } from "./voting";
import { updateWebPageLink, webPageLink } from "./web-page";

const WEB_PAGE_HINTS = {
  waiting: "Its web page isn't ready yet",
  ready: "Its web page is ready",
  "no-answer": "It never answered after the last run",
};

export function createDetail(context: AppContext): View {
  const { route, catalog } = context.state;
  const item = route.name === "detail" ? catalog.find((entry) => entry.id === route.id) : undefined;
  return item ? createPage(context, item) : createMissing(context);
}

function backButton(context: AppContext): HTMLButtonElement {
  return h("button", { class: "btn detail-back", type: "button", click: () => context.actions.back() }, glyph("back"), "Back");
}

function createMissing(context: AppContext): View {
  const browse = h("button", { class: "btn primary", type: "button", "data-focus-default": true, click: () => context.actions.navigate({ name: "browse", category: null }) }, "See all payloads");
  return {
    element: h("div", { class: "detail detail-missing on-baize" }, h("h1", null, "This payload isn't here"), h("p", null, "It was removed from the list, or the link is wrong."), browse),
    update() {},
  };
}

function createPage(context: AppContext, item: CatalogItem): View {
  const { state, actions } = context;
  const table = createFirmwareTable(context, item);
  const voting = createVoting(context, item);
  const cloth = h("canvas", { class: "detail-cloth", "aria-hidden": "true" });
  drawCloth(cloth, item.release.sha256);

  const save = h("button", { class: "btn", type: "button", "data-focus-key": "save", click: () => save.getAttribute("aria-disabled") !== "true" && void actions.save(item) });
  const run = h("button", { class: "btn primary", type: "button", "data-focus-default": true, "data-focus-key": "run", click: () => run.getAttribute("aria-disabled") !== "true" && void actions.run(item) }, "Run");
  const web = h("div", { class: "detail-web" });
  const other = newerItem(item) ?? fallbackItem(item);
  const otherVoting = other && createVoting(context, other, true);
  const runOther = other && h("button", { class: "btn", type: "button", "data-focus-key": "run-other", click: () => runOther?.getAttribute("aria-disabled") !== "true" && void actions.run(other) }, `Run ${other.release.version} instead`);
  const otherReport = h("p", { class: "dim" });
  const warning = h("p", { class: "detail-warning" });
  const facts: [string, Node | string][] = [
    ["Version", item.release.version],
    ["Size", formatSize(item.release.size)],
    ["License", item.license ?? "Not stated"],
  ];
  if (item.args) facts.push(["Starts with", item.args]);
  if (item.webPort) facts.push(["Web page", `Port ${item.webPort}`]);
  facts.push(["Checksum", `${item.release.sha256.slice(0, 8)}…${item.release.sha256.slice(-8)}`]);
  // The console's browser has no tabs worth relying on, and its Back button returns here.
  facts.push(["Source", h("a", { href: item.source, target: state.onConsole ? null : "_blank", rel: "noreferrer" }, item.source.replace(/^https?:\/\/(www\.)?(github\.com\/)?/, ""))]);

  const reports = h("section", { class: "detail-reports" }, table.element, voting.element, otherVoting?.element, h("dl", { class: "detail-facts" }, ...facts.map(([name, value]) => h("div", null, h("dt", null, name), h("dd", null, value)))));
  const stopScrolling = scrollWithArrows(reports, "Firmware reports and facts");

  const element = h(
    "article",
    { class: "detail on-baize" },
    h(
      "div",
      { class: "detail-main" },
      backButton(context),
      h("h1", null, item.name),
      h("p", { class: "detail-description" }, item.description),
      item.notes && h("p", { class: "detail-note" }, h("strong", null, "Before you run it: "), item.notes),
      warning,
      h("div", { class: "detail-actions" }, run, save, runOther && h("div", { class: "detail-other" }, runOther, otherReport), web),
    ),
    reports,
    cloth,
  );

  let link: HTMLAnchorElement | null = null;
  const hint = h("p", { class: "dim" });
  return {
    element,
    update() {
      table.update();
      voting.update();
      otherVoting?.update();
      const own = state.saved?.find((entry) => entry.id === item.id);
      const current = own !== undefined && isCurrent(own, item);
      save.hidden = state.loader?.mode === "tab";
      save.textContent = current ? "Saved" : own && own.sha256 !== item.newer?.sha256 ? "Update" : "Save";
      const working = state.operation?.outcome === "working";
      run.setAttribute("aria-disabled", String(working));
      runOther?.setAttribute("aria-disabled", String(working));
      const news = newVersionWarning(item, state.reports, state.firmware, state.reportsFailed);
      setText(warning, news ?? "");
      warning.hidden = news === null;
      setText(otherReport, (item.newer ? newerText : fallbackText)(item, state.reports, state.firmware, state.reportsFailed) ?? "");
      save.setAttribute("aria-disabled", String(working || current));
      if (!link) {
        link = webPageLink(context, item);
        if (link) web.replaceChildren(link, hint);
      } else link.href = webPageUrl(state.loader, item) ?? link.href;
      const webPage = state.operation?.payloadId === item.id ? state.operation.webPage : undefined;
      if (link) updateWebPageLink(link, webPage);
      setText(hint, webPage ? WEB_PAGE_HINTS[webPage] : "Run it first");
      web.hidden = !link;
    },
    destroy() {
      stopScrolling();
      table.destroy?.();
      voting.destroy?.();
      otherVoting?.destroy?.();
    },
  };
}

/** Compares the file, not only its version, because a release can be replaced under the same number. */
function isCurrent(saved: SavedPayload, item: CatalogItem): boolean {
  return saved.version === item.release.version && saved.sha256 === item.release.sha256;
}
