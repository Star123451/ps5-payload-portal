import type { ViewFactory } from "../app-types";
import { formatSize, h, setText } from "../dom";
import { firmwareStatus, newVersionWarning, statusMark } from "../firmware";
import { activationGrace } from "../input";
import type { CatalogItem, SavedPayload } from "../types";
import { actionButton, createListStage } from "./list-stage";
import { rowStatus } from "./row-status";
import { createStageBody } from "./stage-body";

export const createSaved: ViewFactory = ({ state, actions }) => {
  const catalogItem = (id: string) => state.catalog.find((item) => item.id === id);
  const selectedCopy = () => state.saved?.find((copy) => copy.id === view.selected);
  const isOutdated = (copy: SavedPayload, item: CatalogItem | undefined) =>
    item !== undefined && item.release.sha256 !== copy.sha256 && item.newer?.sha256 !== copy.sha256;
  /** The copy is the version we would fall back to ourselves, so the newer one is an offer and not something to catch up with. */
  const isPreferred = (copy: SavedPayload, item: CatalogItem | undefined) =>
    item?.fallback?.sha256 === copy.sha256 && newVersionWarning(item, state.reports, state.firmware, state.reportsFailed) !== null;
  /** Reports belong to one version, so an older copy must not borrow the answer for the newest one. */
  const asSaved = (item: CatalogItem, copy: SavedPayload): CatalogItem => ({ ...item, release: { ...item.release, version: copy.version, sha256: copy.sha256, size: copy.size } });

  let confirmingDelete = false;
  let failedToRead = false;
  let reading = false;

  async function read(): Promise<void> {
    if (reading) return;
    reading = true;
    failedToRead = false;
    update();
    await actions.refreshSaved();
    reading = false;
    failedToRead = state.saved === null;
    update();
  }

  const runButton = actionButton("run", () => {
    const copy = selectedCopy();
    if (copy) void actions.runSaved(copy);
  }, "btn primary");
  setText(runButton, "Run");
  const updateButton = actionButton("update", updateCopy);
  setText(updateButton, "Update");
  const detailsButton = actionButton("details", openDetails);
  setText(detailsButton, "Details");
  const deleteButton = actionButton("delete", () => {
    const copy = selectedCopy();
    if (!copy) return;
    if (confirmingDelete) void actions.remove(copy.id);
    else activationGrace.arm();
    confirmingDelete = !confirmingDelete;
    update();
  });
  deleteButton.addEventListener("blur", () => {
    if (!confirmingDelete) return;
    confirmingDelete = false;
    update();
  });

  function updateCopy(): void {
    const item = view.selected ? catalogItem(view.selected) : undefined;
    if (item) void actions.save(item);
  }
  function openDetails(): void {
    if (view.selected) actions.navigate({ name: "detail", id: view.selected });
  }

  const body = createStageBody(runButton, updateButton, detailsButton, deleteButton);
  const summary = h("p", { class: "summary dim" });

  function message(className: string, title: string, text: string, button?: HTMLElement): HTMLElement {
    return h("div", { class: `list-message ${className}`, role: "status" }, h("h1", null, title), h("p", null, text), button);
  }
  function link(label: string, onClick: () => void): HTMLButtonElement {
    const button = actionButton(`message:${label}`, onClick, "btn primary");
    button.setAttribute("data-focus-default", "");
    setText(button, label);
    return button;
  }
  const messages = {
    reading: message("", "Reading saved payloads", "Asking the console what is on it."),
    empty: message("on-baize", "Nothing saved yet", "Save a payload and it stays on the console until you delete it. You start it yourself, from here.", link("See payloads", () => actions.navigate({ name: "browse", category: null }))),
    failed: message("on-baize", "Couldn't read saved payloads", "The console didn't send its list. The payloads on it are unaffected.", link("Try again", () => void read())),
    notConnected: message("on-baize", "The console isn't connected", "Saved payloads are kept on the console, so this list needs its loader.", link("Connect", () => actions.navigate({ name: "connect" }))),
    tab: message("on-baize", "This browser can't show saved payloads", "It can't read the console's answers. Open this page in the PS5's own browser, or in Chrome or Edge on a computer or Android phone.", link("See payloads", () => actions.navigate({ name: "browse", category: null }))),
  };

  function currentMessage(): HTMLElement | null {
    if (state.loader?.mode === "tab") return messages.tab;
    if (state.saved) return state.saved.length === 0 ? messages.empty : null;
    if (state.loaderStatus.state === "not-set" || state.loaderStatus.state === "failed") return messages.notConnected;
    return failedToRead ? messages.failed : messages.reading;
  }

  function showCopy(id: string): void {
    const copy = state.saved?.find((entry) => entry.id === id);
    if (!copy) return;
    const item = catalogItem(id);
    const outdated = isOutdated(copy, item);
    const working = state.operation?.outcome === "working";
    const deleting = working && state.operation?.kind === "remove" && state.operation.payloadId === id;
    body.update({
      name: item?.name ?? id,
      description: !item
        ? "The portal no longer lists this payload. Your copy still works from here."
        : isPreferred(copy, item) || (item.newer && copy.sha256 === item.release.sha256) ? `Newer version available, untested. ${item.description}`
        : outdated ? `${item.release.version} is out. Your copy is ${copy.version}.` : item.description,
      note: item?.notes ?? "",
      facts: [copy.version, formatSize(copy.size)],
      status: item ? firmwareStatus(asSaved(item, copy), state.reports, state.firmware, state.reportsFailed) : null,
      firmware: state.firmware,
    });
    updateButton.hidden = !outdated;
    detailsButton.hidden = !item;
    setText(deleteButton, deleting ? "Deleting" : confirmingDelete ? "Really delete?" : "Delete");
    for (const button of [runButton, updateButton, deleteButton]) button.setAttribute("aria-disabled", String(working));
  }

  const view = createListStage({ place: "saved", navigate: actions.navigate, header: summary, body: body.element, onSelect: showCopy });

  function update(): void {
    const saved = state.saved ?? [];
    const wantsUpdate = (copy: SavedPayload, item: CatalogItem | undefined) => isOutdated(copy, item) && !isPreferred(copy, item);
    const updates = saved.filter((copy) => wantsUpdate(copy, catalogItem(copy.id))).length;
    setText(summary, saved.length === 0 ? "" : `${saved.length} on ${state.onConsole ? "this console" : "your PS5"}${updates ? `, ${updates} to update` : ""}`);
    const shown = currentMessage();
    view.setMessage(shown);
    view.setEntries(shown ? [] : saved.map((copy) => {
      const item = catalogItem(copy.id);
      const deleting = state.operation?.kind === "remove" && state.operation.outcome === "working" && state.operation.payloadId === copy.id;
      const status = item && state.firmware && !deleting ? firmwareStatus(asSaved(item, copy), state.reports, state.firmware, state.reportsFailed) : null;
      const text = wantsUpdate(copy, item) ? `Update to ${item!.release.version}` : status ? rowStatus(status) : copy.version;
      return {
        id: copy.id,
        name: item?.name ?? copy.id,
        sha256: copy.sha256,
        status: deleting ? "Deleting" : text,
        mark: () => (status && !wantsUpdate(copy, item) ? statusMark(status) : null),
      };
    }));
  }

  update();
  if (state.saved === null && state.loaderStatus.state === "ready") void read();

  return {
    element: view.element,
    update,
    get secondary() {
      return view.selected && !detailsButton.hidden ? { label: "Details", run: openDetails } : undefined;
    },
    get tertiary() {
      return view.selected && !updateButton.hidden ? { label: "Update", run: updateCopy } : undefined;
    },
    destroy: view.destroy,
  };
};
