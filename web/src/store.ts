import type { Actions, AppContext, AppState, Category, Operation, OperationKind, Route } from "./app-types";
import { withoutBlocked } from "../../worker/blocks";
import { preferTested } from "./firmware";
import { apiUrl, servedByHelper } from "./home";
import { createLoader, detectConsole, isPrivateAddress, ICON_ID_TAKEN } from "./loader";
import { iconLeftovers } from "./messages";
import { offeredPresets } from "./presets";
import { createReportsFeed } from "./reports";
import { createSequencer, restoreSequence, type Launch, type Ledger, type SequenceRecord } from "./sequence";
import { pageAnswers, watchWebPage, webPageUrl } from "./web-page";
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

/** Operations whose dialog the person closed before everything about them was known. */
const putAway = new WeakSet<Operation>();
/** Launches that found the payload's web page already answering, so an earlier copy was running. */
const olderCopy = new WeakSet<Operation>();

/** Launches that belong to a sequence, which reports on them itself. */
const inSequence = new WeakSet<Operation>();

/** Stores whose console has other homebrew under our app ID, so we can neither add nor remove an icon. */
const takenId = new WeakSet<AppState>();

export const isIconIdTaken = (state: AppState) => takenId.has(state);

/** What a run was started with, which is not always the version the catalog lists. */
const launchedItems = new WeakMap<Operation, CatalogItem>();

export function operationItem(state: AppState, operation: Operation): CatalogItem | undefined {
  return launchedItems.get(operation) ?? state.catalog.find((entry) => entry.id === operation.payloadId);
}

export const hadOlderCopy = (operation: Operation) => olderCopy.has(operation);

/** A delete shows on its row, so only a failed one needs a dialog. */
export function hasDialog(operation: Operation): boolean {
  if (inSequence.has(operation)) return false;
  if (operation.kind === "remove") return operation.outcome === "failed";
  // An icon result was asked for and comes back. A payload that is merely starting its web page doesn't interrupt again.
  return !putAway.has(operation) || (isIconWork(operation) && operation.outcome !== "working");
}

export function isIconWork({ kind }: Operation): boolean {
  return kind === "add-icon" || kind === "remove-icon";
}

export function isLaunch({ kind }: Operation): boolean {
  return kind === "run" || kind === "run-saved";
}

/** Listening to a payload can stop at any time. A download or an icon can't be called off, so Back does nothing. */
export function holdsBack(operation: Operation): boolean {
  return operation.outcome === "working" && !isLaunch(operation);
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

function recallSent(): Record<string, number> {
  const stored = recall("sent");
  if (typeof stored !== "object" || stored === null) return {};
  return Object.fromEntries(Object.entries(stored).filter(([, at]) => typeof at === "number"));
}

function makeLoader(host: string | null): Loader {
  if (servedByHelper()) return createLoader({ kind: "console" }, { helper: location.origin });
  // The console downloads payloads over HTTPS, except from a development server on this machine, which has no certificate.
  const local = location.hostname === "127.0.0.1" || location.hostname === "localhost";
  const target = host === null ? ({ kind: "console" } as const) : ({ kind: "remote", host } as const);
  return createLoader(target, local ? { origin: location.origin } : {});
}

/** How long after a launch a visitor still counts as coming back from it. */
const COMING_BACK_MS = 30 * 60_000;

/** The launch that was under way when this browser last vanished, if any. */
function recallPending(): { id: string; key: string; at: number } | null {
  const stored = recall("pending") as { id?: unknown; key?: unknown; at?: unknown } | null;
  if (typeof stored?.id !== "string" || typeof stored.key !== "string" || typeof stored.at !== "number") return null;
  return { id: stored.id, key: stored.key, at: stored.at };
}

/** The sequence this browser was showing when it was last closed, if the visitor still counts as coming back to it. */
function recallSequence(): SequenceRecord | null {
  const stored = recall("sequence") as Partial<SequenceRecord> | null;
  if (typeof stored?.at !== "number" || !Array.isArray(stored.steps)) return null;
  return Date.now() - stored.at < COMING_BACK_MS ? (stored as SequenceRecord) : null;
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
    // The icon's link carries this mark, so a visit through it is proof enough. Icons from before the signed copy open the HTTP site.
    iconInstalled: servedByHelper() && new URLSearchParams(location.search).get("from") === "icon" ? true : null,
    // Whoever set up the signed copy has been through the guide on the website.
    welcome: ps5 !== null && !servedByHelper() && recall("welcomed") !== true,
    sequence: null,
  };
  let interrupted = ps5 ? recallSequence() : null;

  const pending = recallPending();
  if (pending) {
    remember("pending", null);
    markLaunched(pending.key);
    // An interrupted sequence asks about its payloads itself.
    if (!interrupted) showPending();
  }

  /** They left for the payload's own page, so the question they couldn't be asked comes first now. */
  function showPending(): void {
    if (!pending || !ps5 || location.hash.slice(2) || Date.now() - pending.at >= COMING_BACK_MS) return;
    location.replace(routeHash({ name: "detail", id: pending.id }));
    state.route = { name: "detail", id: pending.id };
  }

  let sentTimes = recallSent();
  const sentHere = new Set<string>();
  /** Unlike state.launched, this is about what may be running now, so a restart of the console ends it. */
  const ledger: Ledger = {
    sentAt: (id) => sentTimes[id],
    sentHere: (id) => sentHere.has(id),
    add(id) {
      sentHere.add(id);
      sentTimes[id] = Date.now();
      remember("sent", sentTimes);
    },
    clear(which) {
      if (which === "all") sentHere.clear();
      sentTimes = Object.fromEntries(Object.entries(sentTimes).filter(([id]) => sentHere.has(id)));
      remember("sent", sentTimes);
    },
  };

  /** Adds a launch to the ledger and returns a function that takes it back, leaving what an earlier launch of it had noted. */
  function noteSent(id: string): () => void {
    const at = sentTimes[id];
    const here = sentHere.has(id);
    ledger.add(id);
    return () => {
      if (!here) sentHere.delete(id);
      if (at === undefined) delete sentTimes[id];
      else sentTimes[id] = at;
      remember("sent", sentTimes);
    };
  }

  /** Leaving stops our listening too, but unlike Stop listening it says nothing about whether the launch went out. */
  let leaving = false;
  let stopListening: AbortController | null = null;
  let stopWatching: (() => void) | null = null;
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

  const iconMatters = () => state.onConsole && state.iconInstalled === null && state.loaderStatus.state === "ready" && (state.welcome || state.route.name === "connect");
  let iconAsked = false;

  /**
   * Finds out whether the icon is there, once each time the guide or the connection page opens. It runs a helper on the console,
   * so it stays off other pages, and it is no operation: whatever the person starts meanwhile simply comes after it.
   */
  async function askAboutIcon(): Promise<void> {
    if (iconAsked || !iconMatters() || state.operation?.outcome === "working") return;
    iconAsked = true;
    const { loader } = state;
    const result = await inBackground(async () => (loader && iconMatters() ? loader.iconInstalled() : null));
    if (!result || state.loader !== loader || state.iconInstalled !== null) return;
    if (result.ok) state.iconInstalled = result.value;
    else if (result.detail === ICON_ID_TAKEN) takenId.add(state);
    else return;
    emit();
  }

  /** Shows the operation, runs it, and records how it ended. Returns null when it could not start. */
  async function operate<T>(kind: OperationKind, payloadId: string | null, task: (loader: Loader, operation: Operation) => Promise<Result<T>>, awaitsPage = false, item?: CatalogItem, quiet = false): Promise<Result<T> | null> {
    const { loader } = state;
    if (!loader) {
      actions.navigate({ name: "connect" });
      return null;
    }
    if (state.operation?.outcome === "working") return null;
    const operation: Operation = { kind, payloadId, output: "", percent: 0, outcome: "working" };
    if (awaitsPage) operation.webPage = "waiting";
    if (item) launchedItems.set(operation, item);
    if (quiet) inSequence.add(operation);
    stopWatching?.();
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

  /** Nothing is starting any more, so nothing may say that it is. */
  function forgetWebPage(operation: Operation): void {
    if (state.operation === operation) stopWatching?.();
    delete operation.webPage;
    if (putAway.has(operation) && state.operation === operation) state.operation = null;
  }

  /** Our launch comes after this, so a page that answers already belongs to a copy started earlier. */
  async function followWebPage(operation: Operation, url: string, key: string): Promise<void> {
    const answers = () => pageAnswers(url, !state.onConsole);
    if (await answers()) {
      olderCopy.add(operation);
      operation.webPage = "ready";
      emit();
      return;
    }
    // Leaving the page or starting something else during the first question already ended the wait.
    if (state.operation !== operation || operation.webPage !== "waiting") return;
    stopWatching = watchWebPage(answers, (answered) => {
      operation.webPage = answered ? "ready" : "no-answer";
      if (answered) markLaunched(key);
      emit();
    });
  }

  /** Quiet launches show no dialog. Returns null when it could not start. */
  async function launch(kind: "run" | "run-saved", id: string, key: string, start: (loader: Loader, options: { onOutput: (text: string) => void; signal: AbortSignal }) => Promise<Result<"finished" | "running" | "silent">>, started?: CatalogItem, quiet = false): Promise<Launch | null> {
    const controller = new AbortController();
    let heard = false;
    let takeBack: (() => void) | null = null;
    const item = started ?? state.catalog.find((entry) => entry.id === id);
    const url = state.loader?.mode === "fetch" ? webPageUrl(state.loader, item) : null;
    let launched: Operation | null = null;
    if (state.loader && state.operation?.outcome !== "working") stopListening = controller;
    const result = await operate(kind, id, async (loader, operation) => {
      launched = operation;
      if (url) await followWebPage(operation, url, key);
      // Stopped while its web page was being asked, so nothing has to be sent any more.
      if (controller.signal.aborted) return { ok: true, value: "silent" };
      // A payload that opens its own page makes the PS5 kill this one without any event, so this is written down first.
      remember("pending", { id, key, at: Date.now() });
      takeBack = noteSent(id);
      return start(loader, {
        signal: controller.signal,
        onOutput(text) {
          heard = true;
          operation.output = (operation.output + text).slice(-MAX_OUTPUT);
          emitSoon();
        },
      });
    }, url !== null, started, quiet);
    const requested = takeBack !== null;
    if (launched) remember("pending", null);
    if (result && !result.ok && result.reason !== "connection-lost") (takeBack as (() => void) | null)?.();
    if (stopListening === controller) stopListening = null;
    // Leaving before the request went out means nothing was launched.
    const sent = result?.ok ? requested && (heard || leaving || !controller.signal.aborted) : result?.reason === "connection-lost" && heard;
    if (sent) markLaunched(key);
    if (launched && (!result?.ok || !sent)) forgetWebPage(launched);
    emit();
    return launched && { operation: launched, requested };
  }

  const sequencer = createSequencer({
    state,
    ledger,
    emit,
    store: (record) => remember("sequence", record),
    check: () => inBackground(async () => state.loader!.check()),
    noteCheck: noteFailure,
    async pageAnswers(item) {
      const url = webPageUrl(state.loader, item);
      return url !== null && (await pageAnswers(url, !state.onConsole));
    },
    launch: (item) => launch("run", item.id, payloadKey(item), (loader, options) => loader.run(item, options), item, true),
    stopListening: () => stopListening?.abort(),
  });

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
      // Leaving the page would let payloads keep going out behind it.
      if (state.sequence?.phase.name === "running") {
        sequencer.stop();
      } else if (state.operation && hasDialog(state.operation)) {
        if (!holdsBack(state.operation)) actions.dismissOperation();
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
      if (!result.ok) return;
      void askAboutIcon();
      await actions.refreshSaved();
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
        const operation: Operation = { kind: "run", payloadId: item.id, output: "", percent: 0, outcome: tab ? "running" : "failed" };
        launchedItems.set(operation, item);
        state.operation = operation;
        emit();
        return;
      }
      await launch("run", item.id, payloadKey(item), (target, options) => target.run(item, options), item);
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
      const result = await operate("add-icon", null, (loader) => loader.addIcon());
      if (result) state.iconInstalled = result.ok ? true : null;
      iconAsked = false;
      emit();
    },

    async removeIcon() {
      const result = await operate("remove-icon", null, (loader) => loader.removeIcon());
      if (result) state.iconInstalled = result.ok || (state.operation && iconLeftovers(state.operation)) ? false : null;
      iconAsked = false;
      emit();
    },

    async vote(item, result) {
      const { firmware } = state;
      if (!firmware) return "Choose your firmware first.";
      const body: VoteRequest = { payload: item.id, version: item.release.version, firmware, result };
      const response = await fetch(apiUrl("/api/reports"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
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

    openWelcome() {
      if (!state.onConsole) return;
      state.welcome = true;
      iconAsked = false;
      emit();
      void askAboutIcon();
    },

    closeWelcome() {
      state.welcome = false;
      remember("welcomed", true);
      sequencer.close();
    },

    openPreset(id) {
      if (!state.onConsole || state.loader?.mode !== "fetch" || state.sequence?.phase.name === "running") return;
      const offer = offeredPresets(state).find(({ preset }) => preset.id === id);
      if (offer) sequencer.open(offer);
    },

    answerRestart: sequencer.answerRestart,

    startSequence() {
      sequencer.start();
      // The PS5 may close the page from here on, and the guide must not start over when they come back later.
      if (state.sequence?.phase.name === "running") remember("welcomed", true);
    },

    stopSequence: sequencer.stop,
    resumeSequence: sequencer.resume,

    async answerStep(payloadId, answer) {
      const step = state.sequence?.steps.find(({ item }) => item.id === payloadId);
      if (!step) return null;
      sequencer.answer(step, answer);
      return actions.vote(step.item, answer);
    },

    closeSequence: sequencer.close,

    dismissOperation() {
      const { operation } = state;
      if (!operation) return;
      if (operation.outcome === "working") {
        if (isIconWork(operation)) {
          putAway.add(operation);
          emit();
          return;
        }
        if (holdsBack(operation)) return;
        stopListening?.abort();
      }
      // The detail page still needs to know that the web page isn't up yet.
      if (operation.webPage === "waiting") {
        putAway.add(operation);
        emit();
        return;
      }
      state.operation = null;
      emit();
      void askAboutIcon();
    },
  };

  function follow(): void {
    state.route = parseRoute(location.hash);
    iconAsked = false;
    if (state.operation && hasDialog(state.operation)) actions.dismissOperation();
    emit();
    void askAboutIcon();
  }
  addEventListener("popstate", follow);

  // Opening a payload's page replaces ours, and some payloads open theirs by themselves. The browser may bring this page back as it was.
  // Stopping has to come before the browser cuts the connection, which would look like a console that dropped out.
  addEventListener("beforeunload", () => {
    leaving = true;
    // Before the abort, which ends the launch as if it were done and would let the next payload go out.
    sequencer.leave();
    stopListening?.abort();
  });
  addEventListener("pagehide", () => {
    stopWatching?.();
    if (state.operation?.webPage === "waiting") delete state.operation.webPage;
  });
  addEventListener("pageshow", (event) => {
    leaving = false;
    const { operation, loader } = state;
    if (!event.persisted || !operation || !isLaunch(operation) || operation.webPage || loader?.mode !== "fetch") return;
    emit();
    const url = webPageUrl(loader, operationItem(state, operation));
    if (!url || operation.outcome === "failed") return;
    void pageAnswers(url, !state.onConsole).then((answered) => {
      if (!answered || state.operation !== operation) return;
      operation.webPage = "ready";
      emit();
    });
  });

  return {
    context: { state, actions },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async start() {
      const response = await fetch("/catalog.json");
      if (!response.ok) throw new Error(`catalog answered with HTTP ${response.status}`);
      let catalog = (await response.json()) as CatalogItem[];
      // The website leaves blocked files out itself, but the console's list is signed as a whole and can't be changed.
      if (servedByHelper()) catalog = withoutBlocked(catalog, new Set((await (await fetch("/blocked.json")).json()) as string[]));
      state.catalog = catalog.map(preferTested);
      if (interrupted) {
        state.sequence = restoreSequence(interrupted, state.catalog, ledger.sentAt);
        interrupted = null;
        if (state.sequence) state.welcome = true;
        else showPending();
      }
      emit();
      void reportsFeed.refresh();
      if (state.onConsole) void actions.connect();
      else if (typeof storedHost === "string") void actions.connect(storedHost);
    },
  };
}
