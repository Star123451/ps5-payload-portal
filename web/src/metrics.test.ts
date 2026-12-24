import { expect, spyOn, test } from "bun:test";
import { FAILURE_REASONS, normalize, validate } from "../../worker/metrics";
import type { AppState, Operation } from "./app-types";
import { metricsDisabled, screenBucket, startMetrics, trackMetrics, type MetricsRow } from "./metrics";
import type { Store } from "./store";

function state(patch: Partial<AppState> = {}): AppState {
  return {
    route: { name: "browse", category: null },
    catalog: [{ id: "demo", release: { version: "v1" } } as AppState["catalog"][number]],
    reports: {} as AppState["reports"],
    reportsFailed: false,
    firmware: "5.50",
    onConsole: true,
    loader: null,
    loaderStatus: { state: "ready" },
    saved: null,
    votes: {},
    operation: null,
    ...patch,
  } as AppState;
}

function fakeStore(initial: AppState) {
  let subs: Array<() => void> = [];
  const store = {
    context: { state: initial },
    subscribe(fn: () => void) {
      subs.push(fn);
      return () => {
        subs = subs.filter((f) => f !== fn);
      };
    },
  } as unknown as Store;
  return {
    store,
    set(next: AppState) {
      (store.context as { state: AppState }).state = next;
      for (const f of subs) f();
    },
  };
}

function harness(storageInit: Record<string, string> = {}) {
  const sent: MetricsRow[] = [];
  const leaving = new Set<() => void>();
  const data = { ...storageInit };
  return {
    sent,
    leave: () => leaving.forEach((fn) => fn()),
    opts: {
      send: (row: MetricsRow) => sent.push(row),
      storage: {
        getItem: (k: string) => data[k] ?? null,
        setItem: (k: string, v: string) => {
          data[k] = v;
        },
      },
      today: () => "2026-05-01",
      screen: () => "1540x700",
      onLeave(fn: () => void) {
        leaving.add(fn);
        return () => leaving.delete(fn);
      },
    },
  };
}

/** A visit is decided at the end of the turn. */
const turn = () => Promise.resolve();

const op = (patch: Partial<Operation>): Operation => ({ kind: "run", payloadId: "demo", output: "", percent: 0, outcome: "finished", ...patch });

test("reports one visit per browser per UTC day, after the loader check settles", async () => {
  const h = harness();
  const f = fakeStore(state({ loaderStatus: { state: "checking" } }));
  trackMetrics(f.store, h.opts);
  await turn();
  expect(h.sent).toEqual([]);
  f.set(state({ loaderStatus: { state: "ready" } }));
  f.set(state({ loaderStatus: { state: "ready" } }));
  await turn();
  f.set(state({ loaderStatus: { state: "failed", reason: "unreachable", detail: "" } }));
  await turn();
  expect(h.sent).toEqual([{ event: "visit", device: "console", firmware: "5.50", payload: "", outcome: "ready", screen: "1540x700" }]);
});

test("does not report a visit again on the same day, but does on the next", async () => {
  const h = harness({ "metrics-visit-day": "2026-05-01" });
  trackMetrics(fakeStore(state()).store, h.opts);
  await turn();
  expect(h.sent).toEqual([]);
  trackMetrics(fakeStore(state()).store, { ...h.opts, today: () => "2026-05-02" });
  await turn();
  expect(h.sent.map((r) => r.event)).toEqual(["visit"]);
});

test("waits for a remembered console before saying that no address is set", async () => {
  const h = harness();
  const f = fakeStore(state({ onConsole: false, catalog: [], loaderStatus: { state: "not-set" } }));
  trackMetrics(f.store, h.opts);
  await turn();
  expect(h.sent).toEqual([]);
  // The store announces the catalog and starts connecting in the same turn.
  f.set(state({ onConsole: false, loaderStatus: { state: "not-set" } }));
  f.set(state({ onConsole: false, loaderStatus: { state: "checking" } }));
  await turn();
  expect(h.sent).toEqual([]);
  f.set(state({ onConsole: false, loaderStatus: { state: "ready" } }));
  await turn();
  expect(h.sent.map((r) => [r.device, r.outcome])).toEqual([["remote", "ready"]]);
});

test("a visitor without a console address is counted as not-set", async () => {
  const h = harness();
  trackMetrics(fakeStore(state({ onConsole: false, loaderStatus: { state: "not-set" } })).store, h.opts);
  await turn();
  expect(h.sent.map((r) => [r.device, r.outcome])).toEqual([["remote", "not-set"]]);
});

test("work cut off without any event is counted as left on the next visit, once", () => {
  const cutOff = { event: "run", device: "", firmware: "14.00", payload: "ftpsrv@v0.23", outcome: "", screen: "" };
  const first = harness({ "metrics-pending": JSON.stringify(cutOff) });
  const f = fakeStore(state());
  trackMetrics(f.store, first.opts);
  trackMetrics(f.store, first.opts);
  expect(first.sent.filter((row) => row.event === "run")).toEqual([{ ...cutOff, outcome: "left" }]);
});
test("blocked storage sends no visit and breaks nothing", async () => {
  const h = harness();
  const blocked = () => {
    throw new Error("SecurityError");
  };
  const f = fakeStore(state());
  trackMetrics(f.store, { ...h.opts, storage: { getItem: blocked, setItem: blocked } });
  await turn();
  f.set(state({ operation: op({}) }));
  expect(h.sent.map((r) => r.event)).toEqual(["run"]);
});

test("reports a settled run once, with the catalog version and a failure reason", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  const failed = op({ outcome: "failed", reason: "connection-lost" });
  f.set(state({ operation: failed }));
  f.set(state({ operation: failed }));
  const runs = h.sent.filter((r) => r.event === "run");
  expect(runs).toEqual([{ event: "run", device: "", firmware: "5.50", payload: "demo@v1", outcome: "failed:connection-lost", screen: "" }]);
});

test("never reports a working operation", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  f.set(state({ operation: op({ outcome: "working" }) }));
  expect(h.sent.filter((r) => r.event === "run")).toEqual([]);
});

test("reads a remove's version from the saved copy", () => {
  const h = harness();
  const f = fakeStore(state({ saved: [{ id: "demo", version: "v0", sha256: "", size: 1 }] }));
  trackMetrics(f.store, h.opts);
  f.set(state({ saved: [{ id: "demo", version: "v0", sha256: "", size: 1 }], operation: op({ kind: "remove", outcome: "finished" }) }));
  expect(h.sent.find((r) => r.event === "remove")?.payload).toBe("demo@v0");
});

test("a finished delete counts once, although it has left the state and the list by then", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  const removal = op({ kind: "remove", outcome: "working" });
  f.set(state({ saved: [{ id: "demo", version: "v0", sha256: "", size: 1 }], operation: removal }));
  removal.outcome = "finished";
  f.set(state({ saved: [] }));
  f.set(state({ saved: [] }));
  expect(h.sent.map((r) => [r.event, r.payload, r.outcome])).toEqual([["remove", "demo@v0", "finished"]]);
});

test("a launch dismissed while listening counts once when its result comes in", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  const launch = op({ outcome: "working" });
  f.set(state({ operation: launch }));
  f.set(state());
  expect(h.sent).toEqual([]);
  launch.outcome = "running";
  f.set(state());
  f.set(state());
  expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([["run", "running"]]);
});

test("work cut off by leaving the page counts once as left, even when the page comes back and it settles", () => {
  for (const kind of ["run", "run-saved", "save", "remove", "add-icon", "remove-icon"] as const) {
    const h = harness();
    const f = fakeStore(state());
    trackMetrics(f.store, h.opts);
    const work = op({ kind, payloadId: kind.endsWith("icon") ? null : "demo", outcome: "working" });
    f.set(state({ operation: work }));
    h.leave();
    h.leave();
    f.set(state({ operation: work }));
    work.outcome = "finished";
    f.set(state({ operation: work }));
    h.leave();
    expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([[kind, "left"]]);
  }
});

test("leaving adds nothing to an operation that was already reported", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  f.set(state({ operation: op({ outcome: "running", webPage: "waiting" }) }));
  h.leave();
  expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([["run", "running"]]);
});

test("a web page still waiting when the page is left counts only if it answers after coming back", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  const launch = op({ outcome: "working", webPage: "waiting" });
  f.set(state({ operation: launch }));
  h.leave();
  expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([["run", "left"]]);
  launch.outcome = "silent";
  launch.webPage = "ready";
  f.set(state({ operation: launch }));
  h.leave();
  expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([["run", "left"], ["web-page", "ready"]]);
});

test("a dismissed launch still listening counts as left", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  f.set(state({ operation: op({ outcome: "working" }) }));
  f.set(state());
  h.leave();
  expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([["run", "left"]]);
});

test("two launches of the same payload count twice", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  f.set(state({ operation: op({}) }));
  f.set(state({ operation: op({}) }));
  expect(h.sent).toHaveLength(2);
});

test("reports icon operations with an empty payload", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  f.set(state({ operation: op({ kind: "add-icon", payloadId: null, outcome: "finished" }) }));
  expect(h.sent.find((r) => r.event === "add-icon")).toEqual({ event: "add-icon", device: "", firmware: "5.50", payload: "", outcome: "finished", screen: "" });
});

test("drops an operation whose payload is not in the catalog", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  f.set(state({ operation: op({ payloadId: "gone", outcome: "finished" }) }));
  expect(h.sent.filter((r) => r.event === "run")).toEqual([]);
});

test("reports a web-page check once it settles", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  // The store mutates one operation object per run, so the check reads the same object each time.
  const page = op({ outcome: "running", webPage: "waiting" });
  f.set(state({ operation: page }));
  expect(h.sent.map((r) => r.event)).toEqual(["run"]);
  page.webPage = "ready";
  f.set(state({ operation: page }));
  f.set(state({ operation: page }));
  expect(h.sent.map((r) => r.event)).toEqual(["run", "web-page"]);
  expect(h.sent.filter((r) => r.event === "web-page")).toEqual([{ event: "web-page", device: "", firmware: "5.50", payload: "demo@v1", outcome: "ready", screen: "" }]);
});

test("a page that answered before a launch failed is not counted", () => {
  const h = harness();
  const f = fakeStore(state());
  trackMetrics(f.store, h.opts);
  const launch = op({ outcome: "working", webPage: "ready" });
  f.set(state({ operation: launch }));
  launch.outcome = "failed";
  launch.reason = "loader-error";
  delete launch.webPage;
  f.set(state({ operation: launch }));
  expect(h.sent.map((r) => [r.event, r.outcome])).toEqual([["run", "failed:loader-error"]]);
});

test("the server accepts every row the page sends", async () => {
  const h = harness();
  const saved = [{ id: "demo", version: "v0", sha256: "", size: 1 }];
  const f = fakeStore(state({ saved }));
  trackMetrics(f.store, h.opts);
  await turn();
  const outcomes: Partial<Operation>[] = [{ outcome: "finished" }, ...Object.keys(FAILURE_REASONS).map((reason) => ({ outcome: "failed", reason }) as Partial<Operation>)];
  for (const kind of ["run", "run-saved", "save", "remove", "add-icon", "remove-icon"] as const) {
    const payloadId = kind.endsWith("icon") ? null : "demo";
    for (const outcome of outcomes) f.set(state({ saved, operation: op({ kind, payloadId, ...outcome }) }));
    f.set(state({ saved, operation: op({ kind, payloadId, outcome: "working" }) }));
    h.leave();
  }
  for (const kind of ["run", "run-saved"] as const) {
    f.set(state({ saved, operation: op({ kind, outcome: "running", webPage: "ready" }) }));
    f.set(state({ saved, operation: op({ kind, outcome: "silent", webPage: "no-answer" }) }));
  }
  expect(h.sent).toHaveLength(1 + 6 * (outcomes.length + 1) + 8);
  const catalog = { keys: new Set(["demo@v1"]), ids: new Set(["demo"]) };
  const refused = h.sent.filter((sent) => {
    const row = normalize(JSON.parse(JSON.stringify(sent)));
    return !row || !validate(row, catalog);
  });
  expect(refused).toEqual([]);
});

test("a browser that opted out, or a local server, sends nothing", async () => {
  const names = ["navigator", "location", "localStorage", "innerWidth", "innerHeight"] as const;
  const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const calls: [string, RequestInit][] = [];
  const fetched = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    calls.push([url, init]);
    throw new Error("offline");
  }) as unknown as typeof fetch);
  try {
    const visit = async (nav: object, hostname: string) => {
      const data: Record<string, string> = {};
      define("navigator", nav);
      define("location", { hostname });
      define("localStorage", { getItem: (key: string) => data[key] ?? null, setItem: (key: string, value: string) => void (data[key] = value) });
      define("innerWidth", 1543);
      define("innerHeight", 701);
      const f = fakeStore(state());
      startMetrics(f.store);
      f.set(state({ operation: op({}) }));
      await turn();
      return Object.keys(data);
    };
    expect(await visit({ globalPrivacyControl: true }, "portal.example")).toEqual([]);
    expect(await visit({ doNotTrack: "1" }, "portal.example")).toEqual([]);
    expect(await visit({}, "localhost")).toEqual([]);
    expect(await visit({}, "127.0.0.1")).toEqual([]);
    expect(calls).toEqual([]);
    await visit({ doNotTrack: "0" }, "portal.example");
    expect(calls.map(([url, init]) => [url, init.method, init.credentials, JSON.parse(String(init.body)).event])).toEqual([
      ["/api/metrics", "POST", "omit", "run"],
      ["/api/metrics", "POST", "omit", "visit"],
    ]);
  } finally {
    fetched.mockRestore();
    names.forEach((name, i) => {
      const descriptor = before[i];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    });
  }
});

test("blanks firmware that does not match the expected shape", async () => {
  const h = harness();
  trackMetrics(fakeStore(state({ firmware: "garbage" })).store, h.opts);
  await turn();
  expect(h.sent.map((r) => r.firmware)).toEqual([""]);
});

test("honours Do Not Track, Global Privacy Control and local hosts", () => {
  expect(metricsDisabled({ doNotTrack: "1" }, "example.com")).toBe(true);
  expect(metricsDisabled({ globalPrivacyControl: true }, "example.com")).toBe(true);
  expect(metricsDisabled({}, "localhost")).toBe(true);
  expect(metricsDisabled({}, "127.0.0.1")).toBe(true);
  expect(metricsDisabled({}, "app.example.com")).toBe(false);
});

test("buckets the viewport to 20 px", () => {
  expect(screenBucket(1543, 701)).toBe("1540x700");
  expect(screenBucket(0, 0)).toBe("");
});
