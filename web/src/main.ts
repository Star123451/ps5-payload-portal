import type { AppContext, LoaderStatus, Route, View } from "./app-types";
import { glyph, h, setText, TV_LAYOUT } from "./dom";
import { activationGrace, startInput } from "./input";
import { detectConsole } from "./loader";
import { createStore, hasDialog, holdsBack, isIconWork, neighbourCategory } from "./store";
import { startMetrics } from "./metrics";
import { createBrowse } from "./views/browse";
import { createConnect } from "./views/connect";
import { createDetail } from "./views/detail";
import { startOpener } from "./views/opener";
import { createOperation } from "./views/operation";
import { createSaved } from "./views/saved";
import { createWelcome, type Welcome } from "./views/welcome";

const VIEWS = { browse: createBrowse, detail: createDetail, saved: createSaved, connect: createConnect };

// On the PS5, HTTPS pages can't call the loader. They open the console's signed copy, or the HTTP site when there is none yet.
if (detectConsole(navigator.userAgent) !== null && location.protocol === "https:" && !location.search.includes("http=1")) startOpener();
else start();

function start(): void {
  const store = createStore();
  const { context } = store;
  const { state, actions } = context;

  // Added here because Bun's HTML bundler insists on resolving a link to a file that only exists in the built site.
  document.head.append(h("link", { rel: "icon", type: "image/svg+xml", href: "/icon.svg" }));
  const main = h("main", { class: "shell-view" });
  const overlay = createOperation(context);
  const guide = createWelcome(context);
  const bar = createBar(context, guide);
  document.body.append(h("div", { class: "shell" }, main, bar.element, guide.element, overlay.element));

  let mounted: { key: string; view: View } | null = null;
  // Browse stays alive while other pages show, so its list keeps its place.
  let browse: View | null = null;
  const lastFocus = new WeakMap<View, HTMLElement>();
  let browseScroll = 0;
  let beforeOverlay: HTMLElement | null = null;
  let overlayPhase: string | null = null;
  // The browser's own scroll restoration would run before the page it belongs to is back.
  history.scrollRestoration = "manual";

  const activeView = () => (!overlay.element.hidden ? overlay : state.welcome ? guide : mounted?.view);

  const isVisible = (element: HTMLElement | null | undefined): element is HTMLElement => !!element?.isConnected && element.getClientRects().length > 0;

  /** Every focus move the user didn't make comes with a short pause, so a second press can't launch something. */
  const focusInto = (view: View) => {
    const last = lastFocus.get(view);
    // Outside the TV layout a new page starts at its heading: focusing a field there would open the keyboard.
    const starts = TV_LAYOUT.matches ? ["[data-focus-default]"] : ["h1", "[data-focus-default]"];
    const target = isVisible(last) ? last : starts.map((start) => view.element.querySelector<HTMLElement>(start)).find(isVisible);
    if (!target) return;
    if (target.tagName === "H1") target.tabIndex = -1;
    target.focus({ preventScroll: !TV_LAYOUT.matches });
    activationGrace.arm();
  };

  main.addEventListener("focusin", (event) => {
    if (mounted && event.target instanceof HTMLElement) lastFocus.set(mounted.view, event.target);
    // The list's button hints depend on the focused row, which changes without a state change.
    bar.update(activeView() ?? null);
  });
  // The guide turns its own pages, also without a state change. Each one moves the highlight.
  guide.element.addEventListener("focusin", () => bar.update(activeView() ?? null));

  function mount(): void {
    const { route } = state;
    // A new category is the same page with another filter.
    const key = route.name === "detail" ? `detail ${route.id}` : route.name;
    if (mounted?.key === key) {
      mounted.view.update();
      return;
    }
    const navigated = mounted !== null;
    if (mounted) {
      if (mounted.view === browse) {
        browseScroll = scrollY;
        browse.element.hidden = true;
      } else {
        mounted.view.element.remove();
        mounted.view.destroy?.();
      }
    } else {
      main.replaceChildren();
    }
    const view = route.name === "browse" && browse ? browse : VIEWS[route.name](context);
    mounted = { key, view };
    if (view === browse) view.element.hidden = false;
    else main.append(view.element);
    if (route.name === "browse") browse = view;
    view.update();
    document.title = pageTitle(route, context);
    scrollTo(0, view === browse ? browseScroll : 0);
    if (overlay.element.hidden && !state.welcome && (navigated || TV_LAYOUT.matches)) focusInto(view);
  }

  function render(): void {
    if (!state.catalog.length) return;
    mount();
    const wasGuided = !guide.element.hidden;
    guide.update();
    const wasOpen = !overlay.element.hidden;
    if (!wasOpen) beforeOverlay = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    overlay.update();
    const isOpen = !overlay.element.hidden;
    main.inert = isOpen || state.welcome;
    bar.element.inert = isOpen || state.welcome;
    guide.element.inert = isOpen;
    if (wasGuided && !state.welcome && !isOpen && mounted) focusInto(mounted.view);
    if (wasOpen && !isOpen) {
      if (beforeOverlay !== document.body && isVisible(beforeOverlay)) beforeOverlay.focus({ preventScroll: true });
      else if (mounted) focusInto(mounted.view);
    }
    // The dialog moves focus itself when it opens and whenever its buttons change.
    const phase = isOpen ? (state.operation?.outcome ?? null) : null;
    if (phase !== overlayPhase) activationGrace.arm();
    overlayPhase = phase;
    bar.update(activeView() ?? null);
  }

  async function load(): Promise<void> {
    main.replaceChildren(h("p", { class: "shell-message", role: "status" }, "Loading payloads"));
    try {
      await store.start();
    } catch {
      const retry = h("button", { class: "btn primary", type: "button", click: () => void load() }, "Try again");
      main.replaceChildren(
        h("div", { class: "shell-message" }, h("h1", null, "The payload list didn't load"), h("p", null, "Check the internet connection on this device, then try again."), retry),
      );
      retry.focus();
    }
  }

  const stepCategory = (step: 1 | -1) => {
    if (state.route.name === "browse" && activeView() === mounted?.view) actions.navigate({ name: "browse", category: neighbourCategory(state.route.category, step) });
  };
  startInput({
    restingCursor: detectConsole(navigator.userAgent) !== null,
    onBack: () => (activeView() === guide ? guide.back() : actions.back()),
    onPrevious: () => stepCategory(-1),
    onNext: () => stepCategory(1),
    onSecondary: () => activeView()?.secondary?.run(),
    onTertiary: () => activeView()?.tertiary?.run(),
  });
  // On the PS5, Cross does nothing while no element has focus, and clicking an empty spot takes focus away.
  document.addEventListener("click", () => {
    if (!TV_LAYOUT.matches || document.activeElement !== document.body || !mounted) return;
    if (overlay.element.hidden) focusInto(state.welcome ? guide : mounted.view);
    else overlay.element.querySelector<HTMLElement>(".btn")?.focus();
  });
  store.subscribe(render);
  startMetrics(store);
  bar.update(null);
  void load();
}

function pageTitle(route: Route, { state }: AppContext): string {
  const page = { browse: null, saved: "Saved", connect: "Connection", detail: route.name === "detail" ? state.catalog.find((item) => item.id === route.id)?.name : null }[route.name];
  return page ? `${page}, Payload Portal` : "Payload Portal";
}

function loaderText(status: LoaderStatus, { state }: AppContext): string {
  const { loader, operation } = state;
  // Explains why nothing else can run after its dialog was closed.
  if (operation?.outcome === "working" && isIconWork(operation) && !hasDialog(operation)) return operation.kind === "add-icon" ? "Still adding the icon" : "Still removing the icon";
  switch (status.state) {
    case "not-set":
      return "Connect your PS5";
    case "checking":
      return "Looking for the loader";
    case "ready":
      return loader?.mode === "tab" && loader.target.kind === "remote" ? `PS5 at ${loader.target.host}` : "Loader ready";
    case "failed":
      return "Loader not found";
  }
}

/** Status is always on screen; button hints only where there is a controller to press them with. */
function createBar(context: AppContext, guide: Welcome): { element: HTMLElement; update(view: View | null): void } {
  const { state, actions } = context;
  const loader = h("span");
  // Outside the button, because a live region inside it would drop the state from the button's name.
  const announcement = h("p", { class: "visually-hidden", role: "status" });
  const firmware = h("span", { class: "dim" });
  const dot = h("i", { class: "shell-dot", "aria-hidden": "true" });
  const status = h("button", { class: "shell-status", type: "button", click: () => actions.navigate({ name: "connect" }) }, dot, loader, firmware);
  const secondary = h("span");
  const tertiary = h("span");
  const secondaryHint = h("span", null, glyph("triangle"), secondary);
  const tertiaryHint = h("span", null, glyph("square"), tertiary);
  const back = h("span");
  const backHint = h("span", null, glyph("circle"), back);
  const categoryHint = h("span", null, h("b", null, "L1"), h("b", null, "R1"), "Category");
  const hints = h("p", { class: "shell-hints", "aria-hidden": "true" }, categoryHint, h("span", null, glyph("cross"), "Select"), backHint, secondaryHint, tertiaryHint);
  hints.hidden = !state.onConsole;

  return {
    element: h("footer", { class: "shell-bar" }, status, announcement, hints),
    update(view) {
      setText(loader, loaderText(state.loaderStatus, context));
      setText(announcement, loader.textContent ?? "");
      setText(firmware, state.firmware ? `Firmware ${state.firmware}` : "Firmware not set");
      dot.dataset.state = state.loaderStatus.state;
      const { operation, route } = state;
      const canLeave = operation && hasDialog(operation) ? !holdsBack(operation) : state.welcome || route.name !== "browse" || route.category !== null || history.state?.inApp;
      backHint.hidden = !canLeave;
      setText(back, view === guide ? guide.backLabel : "Back");
      categoryHint.hidden = state.welcome || route.name !== "browse" || (operation !== null && hasDialog(operation));
      secondaryHint.hidden = !view?.secondary;
      tertiaryHint.hidden = !view?.tertiary;
      setText(secondary, view?.secondary?.label ?? "");
      setText(tertiary, view?.tertiary?.label ?? "");
    },
  };
}
