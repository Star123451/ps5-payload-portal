import type { Category, ViewFactory } from "../app-types";
import { formatSize, h, setText } from "../dom";
import { fallbackText, firmwareStatus, newVersionWarning, statusMark } from "../firmware";
import type { CatalogItem } from "../types";
import { actionButton, createListStage, selectNext } from "./list-stage";
import { rowStatus } from "./row-status";
import { createStageBody } from "./stage-body";

const CATEGORY_NAMES: Record<Category, string> = {
  files: "Files",
  games: "Games",
  networking: "Networking",
  system: "System",
  utilities: "Utilities",
};

export const createBrowse: ViewFactory = ({ state, actions }) => {
  const current = (): CatalogItem | undefined => state.catalog.find((item) => item.id === view.selected);
  const savedCopy = (item: CatalogItem) => state.saved?.find((copy) => copy.id === item.id);
  const isCurrent = (item: CatalogItem) => savedCopy(item)?.sha256 === item.release.sha256;

  function run(): void {
    const item = current();
    if (item) void actions.run(item);
  }
  function save(): void {
    const item = current();
    if (!item) return;
    if (isCurrent(item)) {
      selectNext("saved", item.id);
      actions.navigate({ name: "saved" });
    } else void actions.save(item);
  }
  function openDetails(): void {
    const item = current();
    if (item) actions.navigate({ name: "detail", id: item.id });
  }

  const runButton = actionButton("run", run, "btn primary");
  const saveButton = actionButton("save", save);
  const detailsButton = actionButton("details", openDetails);
  setText(runButton, "Run");
  setText(detailsButton, "Details");
  const body = createStageBody(runButton, saveButton, detailsButton);

  const filters = h("div", { class: "filters", role: "group", "aria-label": "Category" });
  const filterButtons = ([null, ...Object.keys(CATEGORY_NAMES)] as (Category | null)[]).map((category) => {
    const count = h("span", { class: "count" });
    const button = h("button", {
      type: "button",
      class: "filter",
      "data-focus-key": `filter:${category ?? "all"}`,
      click: () => actions.navigate({ name: "browse", category }),
    }, category ? CATEGORY_NAMES[category] : "All", count);
    filters.append(button);
    return { category, count, button };
  });

  function saveLabel(item: CatalogItem): string {
    const copy = savedCopy(item);
    if (!copy || copy.sha256 === item.newer?.sha256) return "Save";
    return isCurrent(item) ? "See saved copy" : "Update";
  }

  function showItem(id: string): void {
    const item = state.catalog.find((entry) => entry.id === id);
    if (!item) return;
    body.update({
      name: item.name,
      description: item.description,
      note: item.notes ?? "",
      facts: [item.release.version, formatSize(item.release.size), CATEGORY_NAMES[item.category], ...(item.newer ? [`${item.newer.version} in Details`] : [])],
      status: firmwareStatus(item, state.reports, state.firmware, state.reportsFailed),
      firmware: state.firmware,
      warning: newVersionWarning(item, state.reports, state.firmware, state.reportsFailed),
      fallback: fallbackText(item, state.reports, state.firmware, state.reportsFailed),
    });
    setText(saveButton, saveLabel(item));
    // A browser that opens the console in a new tab can't read the saver's answer.
    saveButton.hidden = state.loader?.mode === "tab";
    const busy = state.operation?.outcome === "working";
    runButton.setAttribute("aria-disabled", String(busy));
    saveButton.setAttribute("aria-disabled", String(busy));
  }

  const view = createListStage({ place: "browse", navigate: actions.navigate, header: filters, body: body.element, onSelect: showItem });

  function update(): void {
    if (state.route.name !== "browse") return;
    const { category } = state.route;
    for (const filter of filterButtons) {
      const total = filter.category ? state.catalog.filter((item) => item.category === filter.category).length : state.catalog.length;
      setText(filter.count, total ? String(total) : "");
      filter.button.hidden = total === 0 && filter.category !== null && filter.category !== category;
      if (filter.category === category) filter.button.setAttribute("aria-current", "true");
      else filter.button.removeAttribute("aria-current");
    }
    const items = category ? state.catalog.filter((item) => item.category === category) : state.catalog;
    view.setMessage(items.length === 0 ? nothingHere : null);
    view.setEntries(items.map((item) => {
      const status = firmwareStatus(item, state.reports, state.firmware, state.reportsFailed);
      return {
        id: item.id,
        name: item.name,
        sha256: item.release.sha256,
        status: state.firmware ? rowStatus(status) : CATEGORY_NAMES[item.category],
        mark: () => (state.firmware ? statusMark(status) : null),
      };
    }));
  }

  const nothingHere = h("div", { class: "list-message on-baize" },
    h("h1", null, "No payloads in this category"),
    h("button", { type: "button", class: "btn primary", "data-focus-key": "show-all", "data-focus-default": true, click: () => actions.navigate({ name: "browse", category: null }) }, "Show all payloads"));

  update();

  return {
    element: view.element,
    update,
    get secondary() {
      return view.selected ? { label: "Details", run: openDetails } : undefined;
    },
    get tertiary() {
      const item = current();
      return item && !saveButton.hidden ? { label: saveLabel(item), run: save } : undefined;
    },
    destroy: view.destroy,
  };
};
