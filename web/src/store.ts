import type { Actions, AppContext, AppState, Category, Operation, OperationKind, Route } from "./app-types";
import { createLoader, detectConsole, isPrivateAddress } from "./loader";
import { createReportsFeed } from "./reports";
import type { CatalogItem, Loader, Result, SavedPayload, Vote, VoteRequest } from "./types";

const CATEGORIES: Record<Category, true> = { files: true, games: true, networking: true, system: true, utilities: true };
/** A chatty payload must not grow the page without limit; the newest output is what matters. */
const MAX_OUTPUT = 20_000;

export interface Store {
  context: AppContext;
  subscribe(fn: () => void): () => void;
  /** Loads the catalog and looks for the console. Rejects when the catalog can't be loaded; calling it again retries. */
  start(): Promise<void>;
}

export function parseRoute(hash: string): Route {
  const [first = "", second = ""] = hash.replace(/^#?\/?/, "").split("/");
  if (first === "saved") return { name: "saved" };
  if (first === "connect") return { name: "connect" };
  if (first === "p" && second) return { name: "detail", id: safeDecode(second) };
  return { name: "browse", category: Object.hasOwn(CATEGORIES, first) ? (first as Category) : null };
}

/** The category before or after this one, with "all" (null) between the last and the first. */
export function neighbourCategory(category: Category | null, step: 1 | -1): Category | null {
  const order = [null, ...(Object.keys(CATEGORIES) as Category[])];
  return order[(order.indexOf(category) + step + order.length) % order.length];
}

export function routeHash(route: Route): string {
  switch (route.name) {
    case "browse":
      return `#/${route.category ?? ""}`;
    case "detail":
      return `#/p/${encodeURIComponent(route.id)}`;
    default:
      return `#/${route.name}`;
  }
}

/** Deletes show on their row and icon work on the connection page, so of those only a failed delete needs a dialog. */
export function hasDialog({ kind, outcome }: Operation): boolean {
  if (kind === "remove") return outcome === "failed";
  return kind !== "add-icon" && kind !== "remove-icon";
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

export const payloadKey = (item: CatalogItem) => `${item.id}@${item.release.version}`;

/** Storage can be blocked or full; the site still works, it just forgets. */
function remember(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    return;
  }
}

function recall(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

function recallVotes(): Record<string, Vote> {
  const stored = recall("votes");
  if (typeof stored !== "object" || stored === null) return {};
  return Object.fromEntries(Object.entries(stored).filter(([, vote]) => vote === "works" || vote === "broken"));
}

function recallLaunched(): string[] {
  const stored = recall("launched");
  return Array.isArray(stored) ? stored.filter((key) => typeof key === "string") : [];
}

function makeLoader(host: string | null): Loader {
  // The console downloads payloads over HTTPS, except from a development server on this machine, which has no certificate.
  const local = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  const target = host === null ? ({ kind: "console" } as const) : ({ kind: "remote", host } as const);
  return createLoader(target, local ? { origin: location.origin } : {});
}

export function createStore(): Store {
  const listeners = new Set<() => void>();
  const ps5 = detectConsole(navigator.userAgent);
  const storedFirmware = recall("firmware");
  const storedHost = recall("host");
  const state: AppState = {
    route: parseRoute(location.hash),
    catalog: [],
    reports: {},
    reportsFailed: false,
    firmware: ps5?.firmware ?? (typeof storedFirmware === "string" ? storedFirmware : null),
    onConsole: ps5 !== null,
    loader: ps5 ? makeLoader(null) : null,
    loaderStatus: ps5 ? { state: "checking" } : { state: "not-set" },
    saved: null,
    votes: recallVotes(),
    launched: recallLaunched(),
    operation: null,
  };

  let stopListening: AbortController | null = null;
  /** The loader takes one request at a time, so what the user asks for waits for our own checks instead of failing as busy. */
  let background: Promise<unknown> = Promise.resolve();
  let frame = 0;

  const emit = () => {
    for (const listener of listeners) listener();
  };
  /** Output can arrive in thousands of small pieces; one repaint per frame is enough. */
  const emitSoon = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      emit();
    });
  };

  function inBackground<T>(task: () => Promise<T>): Promise<T> {
    const next = background.then(task);
    background = next.catch(() => undefined);
    return next;
  }

  function noteFailure(result: Result<unknown>): void {
    if (result.ok) {
      // Silence proves nothing about the loader.
      if (result.value !== "silent") state.loaderStatus = { state: "ready" };
    }
    else if (result.reason === "unreachable" || result.reason === "not-a-loader") {
      state.loaderStatus = { state: "failed", reason: result.reason, detail: result.detail };
    }
  }

  /** Shows the operation, runs it, and records how it ended. Returns null when it could not start. */
  async function operate<T>(kind: OperationKind, payloadId: string | null, task: (loader: Loader, operation: Operation) => Promise<Result<T>>): Promise<Result<T> | null> {
    const { loader } = state;
    if (!loader) {
      actions.navigate({ name: "connect" });
      return null;
    }
    if (state.operation?.outcome === "working") return null;
    const operation: Operation = { kind, payloadId, output: "", percent: 0, outcome: "working" };
    state.operation = operation;
    emit();
    const result = await inBackground(() => task(loader, operation));
    noteFailure(result);
    // Settled only once the list is known, so the message can say what is really on the console.
    if (!result.ok && (kind === "save" || kind === "remove") && !(await readSaved())) state.saved = null;
    if (result.ok) {
      const ending: unknown = result.value;
      operation.outcome = ending === "running" || ending === "silent" ? ending : "finished";
    } else {
      operation.outcome = "failed";
      operation.reason = result.reason;
      operation.detail = result.detail;
    }
    return result;
  }

  /** Resolves to false when the console's list couldn't be read. */
  async function readSaved(): Promise<boolean> {
    const { loader } = state;
    if (!loader || loader.mode === "tab") return false;
    const result = await inBackground(() => loader.list());
    if (state.loader !== loader) return false;
    noteFailure(result);
    if (result.ok) state.saved = result.value;
    return result.ok;
  }

  function markLaunched(key: string): void {
    if (!state.launched.includes(key)) state.launched = [...state.launched, key];
    remember("launched", state.launched);
  }

  async function launch(kind: "run" | "run-saved", id: string, key: string, start: (loader: Loader, options: { onOutput: (text: string) => void; signal: AbortSignal }) => Promise<Result<"finished" | "running" | "silent">>): Promise<void> {
    const controller = new AbortController();
    let heard = false;
    if (state.loader && state.operation?.outcome !== "working") stopListening = controller;
    const result = await operate(kind, id, (loader, operation) => {
      return start(loader, {
        signal: controller.signal,
        onOutput(text) {
          heard = true;
          operation.output = (operation.output + text).slice(-MAX_OUTPUT);
          emitSoon();
        },
      });
    });
    if (stopListening === controller) stopListening = null;
    // Leaving before the request went out means nothing was launched.
    const sent = result?.ok ? heard || !controller.signal.aborted : result?.reason === "connection-lost" && heard;
    if (sent) markLaunched(key);
    emit();
  }

  const reportsFeed = createReportsFeed(
    (reports) => {
      state.reports = reports;
      state.reportsFailed = false;
      emit();
    },
    () => {
      state.reportsFailed = true;
      emit();
    },
  );

  const actions: Actions = {
    navigate(route) {
      const hash = routeHash(route);
      if (hash === routeHash(state.route)) return;
      // The marker lets Back tell pages opened here from a shared link, so it never leaves the site.
      // Stepping through categories keeps one entry, so Back returns to all payloads and not through every filter.
      const from = state.route;
      if (from.name === "browse" && route.name === "browse" && from.category && route.category) history.replaceState(history.state, "", hash);
      else history.pushState({ inApp: true }, "", hash);
      follow();
    },

    back() {
      if (state.operation && hasDialog(state.operation)) {
        actions.dismissOperation();
      } else if (history.state?.inApp) {
        history.back();
      } else if (state.route.name !== "browse" || state.route.category !== null) {
        location.replace(routeHash({ name: "browse", category: null }));
      }
    },

    async connect(host) {
      if (host !== undefined && !state.onConsole) {
        if (!isPrivateAddress(host)) {
          state.loader = null;
          state.loaderStatus = { state: "failed", reason: "unreachable", detail: "That isn't an address on your home network. It looks like 192.168.1.20." };
          emit();
          return;
        }
        remember("host", host);
        state.loader = makeLoader(host);
        state.saved = null;
      }
      const { loader } = state;
      if (!loader) return;
      // Browsers that open the console in a new tab can't check anything, so the address is taken as given.
      if (loader.mode === "tab") {
        state.loaderStatus = { state: "ready" };
        emit();
        return;
      }
      state.loaderStatus = { state: "checking" };
      emit();
      const result = await inBackground(() => loader.check());
      if (state.loader !== loader) return;
      noteFailure(result);
      if (!result.ok && state.loaderStatus.state === "checking") {
        state.loaderStatus = { state: "failed", reason: result.reason, detail: result.detail };
      }
      emit();
      if (result.ok) await actions.refreshSaved();
    },

    setFirmware(firmware) {
      state.firmware = firmware;
      remember("firmware", firmware);
      emit();
    },

    async run(item) {
      const { loader } = state;
      if (loader?.mode === "tab") {
        // With "noopener" the return value is always null, which would hide a blocked pop-up.
        const tab = window.open(loader.runUrl(item), "_blank");
        if (tab) {
          tab.opener = null;
          markLaunched(payloadKey(item));
        }
        state.operation = { kind: "run", payloadId: item.id, output: "", percent: 0, outcome: tab ? "running" : "failed" };
        emit();
        return;
      }
      await launch("run", item.id, payloadKey(item), (target, options) => target.run(item, options));
    },

    async runSaved(saved) {
      const item = state.catalog.find((entry) => entry.id === saved.id);
      await launch("run-saved", saved.id, `${saved.id}@${saved.version}`, (loader, options) => loader.runSaved(saved, item, options));
    },

    async save(item) {
      const result = await operate("save", item.id, (loader, operation) =>
        loader.save(item, (percent) => {
          operation.percent = percent;
          emit();
        }),
      );
      if (result?.ok) {
        const copy: SavedPayload = { id: item.id, version: item.release.version, sha256: item.release.sha256, size: item.release.size };
        // An unread list stays unread: showing only this copy would hide the others.
        if (state.saved) state.saved = [...state.saved.filter((entry) => entry.id !== item.id), copy];
        else void actions.refreshSaved();
      }
      emit();
    },

    async remove(id) {
      const result = await operate("remove", id, (loader) => loader.remove(id));
      if (result?.ok) {
        state.saved = state.saved?.filter((entry) => entry.id !== id) ?? null;
        state.operation = null;
      }
      emit();
    },

    async refreshSaved() {
      await readSaved();
      emit();
    },

    async addIcon() {
      await operate("add-icon", null, (loader) => loader.addIcon());
      emit();
    },

    async removeIcon() {
      await operate("remove-icon", null, (loader) => loader.removeIcon());
      emit();
    },

    async vote(item, result) {
      const { firmware } = state;
      if (!firmware) return "Choose your firmware first.";
      const body: VoteRequest = { payload: item.id, version: item.release.version, firmware, result };
      const response = await fetch("/api/reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
      if (!response) return "Your report wasn't sent. Check the internet connection and try again.";
      if (response.status === 429) return "Too many reports came from your network. Try again in an hour.";
      if (!response.ok) return "Your report wasn't counted. Reload the page and try again.";
      const key = `${payloadKey(item)} ${firmware}`;
      const { [key]: _, ...others } = state.votes;
      state.votes = result ? { ...others, [key]: result } : others;
      remember("votes", state.votes);
      emit();
      void reportsFeed.refresh();
      return null;
    },

    dismissOperation() {
      const { operation } = state;
      if (!operation) return;
      if (operation.outcome === "working") {
        // Only listening can be stopped. A download or delete carries on, so its result has to stay on screen.
        if (operation.kind !== "run" && operation.kind !== "run-saved") return;
        stopListening?.abort();
      }
      state.operation = null;
      emit();
    },
  };

  function follow(): void {
    state.route = parseRoute(location.hash);
    // Icon results stay on the connection page, also when they arrive while another page is open.
    if (state.operation && hasDialog(state.operation)) actions.dismissOperation();
    emit();
  }
  addEventListener("popstate", follow);

  return {
    context: { state, actions },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async start() {
      const response = await fetch("/catalog.json");
      if (!response.ok) throw new Error(`catalog answered with HTTP ${response.status}`);
      state.catalog = (await response.json()) as CatalogItem[];
      emit();
      void reportsFeed.refresh();
      if (state.onConsole) void actions.connect();
      else if (typeof storedHost === "string") void actions.connect(storedHost);
    },
  };
}
