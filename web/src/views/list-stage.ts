import type { Route } from "../app-types";
import { drawCloth } from "../cloth";
import { h, REDUCED_MOTION, setText, TV_LAYOUT } from "../dom";
import { activationGrace, arrowDirection, pickNext, type Direction } from "../input";

/** The list whose focused row and stage form one shape, shared by the browse and saved views. */

export interface Entry {
  id: string;
  name: string;
  sha256: string;
  status: string;
  /** Called only when the status text changes. */
  mark(): SVGSVGElement | null;
}

export interface ListStageOptions {
  place: "browse" | "saved";
  navigate(route: Route): void;
  /** Sits between the brand and the list: category filters or a summary. */
  header: HTMLElement;
  /** The stage's text and buttons. Cross on a row leads to its first available .btn. */
  body: HTMLElement;
  /** Fills the stage. Runs on every update, so it must patch rather than rebuild. */
  onSelect(id: string): void;
}

export interface ListStage {
  readonly element: HTMLElement;
  /** Null when the list is empty, or in the phone layout while every row is closed. */
  readonly selected: string | null;
  setEntries(entries: Entry[]): void;
  /** Shown instead of the list and stage while loading, when empty and on errors. */
  setMessage(message: HTMLElement | null): void;
  destroy(): void;
}

interface Row {
  entry: Entry;
  item: HTMLLIElement;
  button: HTMLButtonElement;
  swatch: HTMLCanvasElement;
  name: HTMLElement;
  mark: HTMLElement;
  status: HTMLElement;
}

export function actionButton(key: string, onClick: () => void, className = "btn"): HTMLButtonElement {
  const button = h("button", { type: "button", class: className, "data-focus-key": key });
  button.addEventListener("click", () => {
    // A disabled button would drop controller focus, so unavailable ones stay focusable and do nothing.
    if (button.getAttribute("aria-disabled") !== "true") onClick();
  });
  return button;
}

const nextSelected: Partial<Record<ListStageOptions["place"], string>> = {};

/** Decides which row a view opens with the next time it is built. */
export function selectNext(place: ListStageOptions["place"], id: string): void {
  nextSelected[place] = id;
}

export function createListStage(options: ListStageOptions): ListStage {
  const { place, header, body } = options;

  const placeLink = (name: ListStageOptions["place"], label: string, route: Route) =>
    h("a", {
      class: "place",
      href: `#/${name === "browse" ? "" : name}`,
      "data-focus-key": `place:${name}`,
      "aria-current": name === place ? "page" : null,
      click: (event: MouseEvent) => {
        event.preventDefault();
        options.navigate(route);
      },
    }, label);
  const nav = h("nav", { class: "places", "aria-label": "Sections" },
    placeLink("browse", "Payloads", { name: "browse", category: null }),
    placeLink("saved", "Saved", { name: "saved" }));

  const tongue = h("li", { class: "tongue", "aria-hidden": true }, h("i"), h("i"));
  const list = h("ol", { class: "rows" }, tongue);
  const scroller = h("div", { class: "scroller" }, list);
  const cloth = h("canvas", { class: "stage-cloth", "aria-hidden": true });
  const stage = h("section", { class: "stage on-baize", "aria-label": "Selected payload" }, body, cloth);
  const element = h("div", { class: `list-stage ${place}` },
    h("div", { class: "rail" }, h("header", { class: "rail-top" }, h("p", { class: "brand" }, "Payload Portal"), nav), header, scroller),
    stage);

  let rows: Row[] = [];
  let message: HTMLElement | null = null;
  let selected: string | null = null;
  let drawn = "";
  let clothFrame = 0;

  const rowFor = (id: string | null) => rows.find((row) => row.entry.id === id);

  const swatches = new IntersectionObserver((changes) => {
    for (const { isIntersecting, target } of changes) {
      if (!isIntersecting || !(target instanceof HTMLCanvasElement)) continue;
      swatches.unobserve(target);
      drawCloth(target, target.dataset.sha256 ?? "");
    }
  }, { rootMargin: "300px" });

  /** One draw per frame, so holding an arrow key never queues cloths for rows already passed. */
  function drawStageCloth(): void {
    cancelAnimationFrame(clothFrame);
    clothFrame = requestAnimationFrame(() => {
      const sha256 = rowFor(selected)?.entry.sha256;
      if (!sha256 || sha256 === drawn) return;
      drawn = sha256;
      drawCloth(cloth, sha256);
    });
  }

  function moveTongue(): void {
    const row = rowFor(selected);
    tongue.hidden = !row;
    if (row) tongue.style.transform = `translateY(${row.item.offsetTop}px)`;
  }

  // Also fires when a hidden view is shown again, when every offset was zero until now.
  const listSize = new ResizeObserver(moveTongue);
  listSize.observe(list);

  /** The phone layout opens the stage under its row; the TV layout keeps it on the right. */
  function placeStage(): void {
    const row = rowFor(selected);
    const parent = TV_LAYOUT.matches ? element : row?.item;
    if (!parent) stage.remove();
    else if (stage.parentElement !== parent) parent.append(stage);
    stage.hidden = !row || message !== null;
  }

  function select(id: string | null): void {
    const row = rowFor(id);
    selected = row ? id : null;
    for (const each of rows) {
      const on = each === row;
      each.item.classList.toggle("on", on);
      each.button.toggleAttribute("data-focus-default", on);
      if (TV_LAYOUT.matches) {
        each.button.removeAttribute("aria-expanded");
        if (on) each.button.setAttribute("aria-current", "true");
        else each.button.removeAttribute("aria-current");
      } else {
        each.button.removeAttribute("aria-current");
        each.button.setAttribute("aria-expanded", String(on));
      }
    }
    if (row) options.onSelect(row.entry.id);
    placeStage();
    moveTongue();
    drawStageCloth();
  }

  const actions = () => [...body.querySelectorAll<HTMLElement>(".btn")].filter((each) => each.getClientRects().length > 0);

  function createRow(entry: Entry): Row {
    const swatch = h("canvas", { class: "swatch", "aria-hidden": true });
    const name = h("span", { class: "row-name" });
    const mark = h("span", { class: "row-mark" });
    const status = h("span");
    const button = h("button", { type: "button", class: "row", "data-focus-key": `row:${entry.id}` },
      swatch, h("span", { class: "row-text" }, name, h("span", { class: "row-status" }, mark, status)));
    const item = h("li", null, button);
    const row: Row = { entry, item, button, swatch, name, mark, status };

    button.addEventListener("focus", (event) => {
      if (!TV_LAYOUT.matches) return;
      const from = event.relatedTarget;
      const current = rowFor(selected);
      // Up from the status bar aims at the nearest row, but should return to the payload already on the stage.
      if (from instanceof HTMLElement && !element.contains(from) && current && current !== row && scroller.contains(current.item)) {
        current.button.focus();
        return;
      }
      if (selected !== row.entry.id) select(row.entry.id);
      item.scrollIntoView({ block: "nearest" });
    });
    button.addEventListener("click", (event) => {
      if (!TV_LAYOUT.matches) {
        // Closing an open row above would otherwise pull the tapped one out from under the thumb.
        const top = item.getBoundingClientRect().top;
        select(selected === row.entry.id ? null : row.entry.id);
        scrollBy(0, item.getBoundingClientRect().top - top);
        // The second half of a double tap would close the row again.
        activationGrace.arm();
        if (selected) item.scrollIntoView({ block: "nearest", behavior: REDUCED_MOTION.matches ? "auto" : "smooth" });
        return;
      }
      if (selected !== row.entry.id) select(row.entry.id);
      // Cross and Enter click without a pointer. They move on to the actions, and a second quick press must not start one.
      if (event.detail === 0) {
        const buttons = actions();
        (buttons.find((each) => each.getAttribute("aria-disabled") !== "true") ?? buttons[0])?.focus();
        activationGrace.arm();
      }
    });
    return row;
  }

  /** Content can arrive after the page did, and a controller needs somewhere to start. */
  function needsStart(active: Element | null): boolean {
    return TV_LAYOUT.matches && active === document.body && element.getClientRects().length > 0;
  }

  function setEntries(entries: Entry[]): void {
    const known = new Map(rows.map((row) => [row.entry.id, row]));
    const moved = entries.length !== rows.length || entries.some((entry, i) => rows[i].entry.id !== entry.id);
    const oldIndex = rows.findIndex((row) => row.entry.id === selected);
    const wasEmpty = rows.length === 0;

    rows = entries.map((entry) => {
      const row = known.get(entry.id) ?? createRow(entry);
      row.entry = entry;
      setText(row.name, entry.name);
      if (row.status.textContent !== entry.status) {
        row.status.textContent = entry.status;
        const mark = entry.mark();
        row.mark.replaceChildren(...(mark ? [mark] : []));
      }
      if (row.swatch.dataset.sha256 !== entry.sha256) {
        row.swatch.dataset.sha256 = entry.sha256;
        swatches.observe(row.swatch);
      }
      return row;
    });

    if (!moved) {
      if (selected) options.onSelect(selected);
      drawStageCloth();
      return;
    }

    for (const [id, row] of known) if (!rowFor(id)) swatches.unobserve(row.swatch);
    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && (scroller.contains(active) || stage.contains(active));
    const before = selected;
    list.replaceChildren(tongue, ...rows.map((row) => row.item));

    // A deleted row hands over to its neighbour; a new category starts at the top.
    const fallback = rows[place === "saved" ? Math.min(Math.max(oldIndex, 0), rows.length - 1) : 0]?.entry.id ?? null;
    const wanted = nextSelected[place] ?? null;
    if (rowFor(wanted)) {
      delete nextSelected[place];
      select(wanted);
      if (!TV_LAYOUT.matches) rowFor(wanted)?.item.scrollIntoView({ block: "nearest" });
    } else {
      select(rowFor(before) ? before : TV_LAYOUT.matches ? fallback : null);
    }

    if (hadFocus) {
      if (selected === before && active.isConnected) active.focus({ preventScroll: true });
      else rowFor(selected)?.button.focus({ preventScroll: true });
    } else if (wasEmpty && needsStart(active)) {
      rowFor(selected)?.button.focus({ preventScroll: true });
    }
    if (TV_LAYOUT.matches) rowFor(selected)?.item.scrollIntoView({ block: "nearest" });
  }

  function setMessage(next: HTMLElement | null): void {
    if (next === message) return;
    const active = document.activeElement;
    const hadFocus = scroller.contains(active) || stage.contains(active) || message?.contains(active);
    message?.remove();
    message = next;
    scroller.hidden = next !== null;
    if (next) element.append(next);
    placeStage();
    if (hadFocus || needsStart(active)) next?.querySelector<HTMLElement>("[data-focus-default]")?.focus();
  }

  /** Handles moves where the nearest control is the wrong one; other arrows are left to input.ts. */
  function onKeyDown(event: KeyboardEvent): void {
    if (!TV_LAYOUT.matches || !(event.target instanceof HTMLElement)) return;
    const next = nextFocus(event.target, event.key);
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    // input.ts ends the pause after an arrow, but never sees the ones handled here.
    if (event.key !== "Escape") activationGrace.release();
    next.focus();
  }

  function nextFocus(target: HTMLElement, key: string): HTMLElement | null | undefined {
    const direction = arrowDirection(key);
    const selectedRow = rowFor(selected)?.button;
    const index = rows.findIndex((row) => row.button === target);

    if (index !== -1) {
      if (direction === "right") return actions()[0] ?? target;
      if (direction === "left") return target;
      if (direction === "up" && index === 0) return header.querySelector<HTMLElement>('[aria-current="true"]') ?? nav.querySelector<HTMLElement>("[aria-current]");
      return null;
    }

    if (stage.contains(target)) {
      if (key === "Escape") return selectedRow;
      if (!direction) return null;
      const neighbour = nearest(target, actions(), direction);
      if (neighbour) return neighbour;
      if (direction === "left") return selectedRow;
      // The nearest control below could be a row, and focusing one would swap the payload under the visitor.
      return (direction === "down" && nearest(target, statusBarControls(), direction)) || target;
    }

    if (header.contains(target) || nav.contains(target)) {
      if (!direction || direction === "up") return null;
      const controls = [...nav.querySelectorAll<HTMLElement>("a"), ...header.querySelectorAll<HTMLElement>("button")];
      if (direction === "down") return nearest(target, controls, direction) ?? (message ? null : selectedRow);
      const line = controls.filter((each) => Math.abs(each.getBoundingClientRect().top - target.getBoundingClientRect().top) < target.offsetHeight / 2);
      return nearest(target, line, direction) ?? target;
    }
    return null;
  }

  function statusBarControls(): HTMLElement[] {
    const main = element.closest("main");
    return [...document.querySelectorAll<HTMLElement>("a[href], button")].filter((each) => !main?.contains(each) && each.getClientRects().length > 0);
  }

  function nearest(from: HTMLElement, candidates: HTMLElement[], direction: Direction): HTMLElement | undefined {
    return candidates[pickNext(from.getBoundingClientRect(), candidates.map((each) => each.getBoundingClientRect()), direction)];
  }

  element.addEventListener("keydown", onKeyDown);

  const onLayoutChange = () => select(selected ?? (TV_LAYOUT.matches ? rows[0]?.entry.id ?? null : null));
  TV_LAYOUT.addEventListener("change", onLayoutChange);

  return {
    element,
    get selected() {
      return selected;
    },
    setEntries,
    setMessage,
    destroy() {
      cancelAnimationFrame(clothFrame);
      listSize.disconnect();
      swatches.disconnect();
      TV_LAYOUT.removeEventListener("change", onLayoutChange);
    },
  };
}
