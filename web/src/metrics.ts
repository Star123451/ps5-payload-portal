import type { AppState, Operation } from "./app-types";
import { apiUrl, servedByHelper } from "./home";
import { operationItem, type Store } from "./store";

// Anonymous counters only. Each row is one of a fixed set of shapes; nothing here identifies a person or a console.

export interface MetricsRow {
  event: string;
  device: string;
  firmware: string;
  payload: string;
  outcome: string;
  screen: string;
}

export interface MetricsOptions {
  send(row: MetricsRow): void;
  /** Remembers the UTC day of the last visit this browser reported. */
  storage: { getItem(key: string): string | null; setItem(key: string, value: string): void };
  /** Current UTC day as YYYY-MM-DD. */
  today(): string;
  /** Viewport bucket, e.g. "1540x700". */
  screen(): string;
  /** Calls back whenever this page is being left, and returns a function that stops doing so. */
  onLeave(fn: () => void): () => void;
}

const VISIT_KEY = "metrics-visit-day";
const PENDING_KEY = "metrics-pending";
const FIRMWARE_RE = /^\d{1,2}\.\d{2}$/;

/** A browser that asks not to be tracked is never counted, and neither is a local dev server. */
export function metricsDisabled(nav: { globalPrivacyControl?: boolean; doNotTrack?: string | null }, hostname: string): boolean {
  if (nav.globalPrivacyControl === true || nav.doNotTrack === "1") return true;
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** Rounds a viewport size to 20 px so the bucket stays coarse. Empty when the window has no size, as in a hidden tab. */
export function screenBucket(width: number, height: number): string {
  const [w, h] = [width, height].map((side) => Math.round(side / 20) * 20);
  return w > 0 && h > 0 && w < 10_000 && h < 10_000 ? `${w}x${h}` : "";
}

interface Tracked {
  /** "<id>@<version>", or "" for icon work and payloads we can't name. Read when the operation starts, because a finished delete takes the saved copy with it. */
  payload: string;
  ended: boolean;
  page: boolean;
}

function device(state: AppState): string {
  return state.onConsole ? "console" : "remote";
}

function firmwareOf(state: AppState): string {
  const fw = state.firmware ?? "";
  return FIRMWARE_RE.test(fw) ? fw : "";
}

function outcomeOf(op: Operation): string {
  if (op.outcome === "failed") return op.reason ? `failed:${op.reason}` : "";
  return op.outcome;
}

/** The version the operation's payload was at. Remove and run-saved read the saved copy; everything else what was started, which can be an older version. */
function versionOf(state: AppState, op: Operation): string | null {
  if (op.payloadId === null) return null;
  const saved = state.saved?.find((s) => s.id === op.payloadId)?.version ?? null;
  const catalog = operationItem(state, op)?.release.version ?? null;
  const fromSaved = op.kind === "remove" || op.kind === "run-saved";
  return fromSaved ? (saved ?? catalog) : (catalog ?? saved);
}

function payloadKey(state: AppState, op: Operation): string {
  if (op.payloadId === null) return "";
  const version = versionOf(state, op);
  return version === null ? "" : `${op.payloadId}@${version}`;
}

/**
 * Watches the store and reports each visit (once per UTC day per browser) and, once per operation, how it ended and whether its web page answered.
 * Returns the unsubscribe function.
 */
export function trackMetrics(store: Store, opts: MetricsOptions): () => void {
  // The store changes one object per operation, so the object is its identity.
  const known = new WeakMap<Operation, Tracked>();
  // A dismissed launch or a finished delete leaves the state before its result is in, so it is followed from here.
  const open = new Set<Operation>();
  let visitDone = false;

  function note(row: MetricsRow | null): void {
    try {
      opts.storage.setItem(PENDING_KEY, row ? JSON.stringify(row) : "");
    } catch {
      return;
    }
  }

  // The PS5 can kill this page without any event, so work that never ended is only found on the next visit.
  try {
    const cutOff = JSON.parse(opts.storage.getItem(PENDING_KEY) || "null") as MetricsRow | null;
    if (cutOff) {
      note(null);
      opts.send({ ...cutOff, outcome: "left" });
    }
  } catch {
    note(null);
  }

  function visit(): void {
    const { state } = store.context;
    if (visitDone || !state.catalog.length || state.loaderStatus.state === "checking") return;
    visitDone = true;
    try {
      const day = opts.today();
      if (opts.storage.getItem(VISIT_KEY) === day) return;
      opts.storage.setItem(VISIT_KEY, day);
    } catch {
      // A browser that can't remember the day would be counted again on every load.
      return;
    }
    opts.send({
      event: "visit",
      device: device(state),
      firmware: firmwareOf(state),
      payload: "",
      outcome: state.loaderStatus.state,
      screen: opts.screen(),
    });
  }

  function report(state: AppState, op: Operation, tracked: Tracked, leaving: boolean): void {
    if (op.outcome === "working" && !leaving) return;
    // An unnamed payload can't be counted.
    if (op.payloadId !== null && tracked.payload === "") return;
    const row = { device: "", firmware: firmwareOf(state), payload: tracked.payload, screen: "" };
    if (!tracked.ended) {
      tracked.ended = true;
      note(null);
      const outcome = op.outcome === "working" ? "left" : outcomeOf(op);
      if (outcome !== "") opts.send({ ...row, event: op.kind, outcome });
    }
    // Only after the launch ended: the store withdraws the answer when nothing was launched.
    if (!tracked.page && (op.webPage === "ready" || op.webPage === "no-answer")) {
      tracked.page = true;
      opts.send({ ...row, event: "web-page", outcome: op.webPage });
    }
  }

  /** Our page may never run again, so what is still going on is reported now. Coming back can't add a second report. */
  function leave(): void {
    for (const op of open) {
      const tracked = known.get(op);
      if (tracked) report(store.context.state, op, tracked, true);
    }
  }

  function check(): void {
    const { state } = store.context;
    // The store announces the catalog just before it connects to a remembered console, so "not-set" is only true after this turn.
    if (!visitDone) queueMicrotask(visit);
    const current = state.operation;
    if (current && !known.has(current)) {
      const payload = payloadKey(state, current);
      known.set(current, { payload, ended: false, page: false });
      if (current.payloadId === null || payload !== "") note({ event: current.kind, device: "", firmware: firmwareOf(state), payload, outcome: "", screen: "" });
    }
    if (current) open.add(current);
    for (const op of open) {
      const tracked = known.get(op);
      if (tracked) report(state, op, tracked, false);
      if (op !== current && op.outcome !== "working") open.delete(op);
    }
  }

  check();
  const unsubscribe = store.subscribe(check);
  const stopLeaving = opts.onLeave(leave);
  return () => {
    unsubscribe();
    stopLeaving();
  };
}

/** Starts tracking in the browser, unless the visitor opted out or this is a local dev server. */
export function startMetrics(store: Store): void {
  if (metricsDisabled(navigator, servedByHelper() ? "" : location.hostname)) return;
  trackMetrics(store, {
    send(row) {
      try {
        void fetch(apiUrl("/api/metrics"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(row),
          // Browsers may refuse to keep a request to another site alive. Work that a closing page cuts off is counted on the next visit.
          keepalive: !servedByHelper(),
          credentials: "omit",
        }).catch(() => {});
      } catch {
        // Metrics never break the page.
      }
    },
    // Looked up on use: where storage is blocked, even naming it throws.
    storage: { getItem: (key) => localStorage.getItem(key), setItem: (key, value) => localStorage.setItem(key, value) },
    today: () => new Date().toISOString().slice(0, 10),
    screen: () => screenBucket(innerWidth, innerHeight),
    onLeave(fn) {
      addEventListener("pagehide", fn);
      return () => removeEventListener("pagehide", fn);
    },
  });
}
