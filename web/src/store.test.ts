import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createMock, type Mock } from "../../tools/mock-loader";
import { fallbackItem } from "./firmware";
import { createLoader } from "./loader";
import { operationMessage } from "./messages";
import { trackMetrics } from "./metrics";
import { createStore, hasDialog, isIconIdTaken, neighbourCategory, operationItem, parseRoute } from "./store";
import type { CatalogItem, Loader, Result, RunOptions, SavedPayload } from "./types";

const BYTES = new TextEncoder().encode("hello from the saved copy");
const ITEM: CatalogItem = {
  id: "demo",
  name: "Demo",
  description: "",
  category: "files",
  source: "https://example.com",
  license: null,
  release: { version: "v1", url: "https://example.com/demo.elf", size: BYTES.length, sha256: createHash("sha256").update(BYTES).digest("hex") },
  firmware: [],
  file: "demo.elf",
};

const realFetch = globalThis.fetch;
const stubs = ["location", "localStorage", "history", "addEventListener", "requestAnimationFrame", "navigator", "window"] as const;
const before = stubs.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
let mock: Mock;
/** The newest store's window listeners. */
const listeners = new Map<string, (event: unknown) => void>();
/** Stands in for the server a payload starts on the console. */
let pageIsUp = false;
let pageQuestions = 0;
let openTab: () => { opener: unknown } | null = () => null;

beforeAll(() => {
  mock = createMock({ port: 0, files: { "demo.elf": BYTES } });
  const stored = new Map<string, string>();
  const values: Record<(typeof stubs)[number], unknown> = {
    location: { hash: "", hostname: "127.0.0.1", host: `127.0.0.1:${mock.port}`, origin: `http://127.0.0.1:${mock.port}`, replace() {} },
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
    history: { state: null, pushState() {} },
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    window: { open: () => openTab() },
    requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
    navigator: { userAgent: "Mozilla/5.0 (PlayStation; PlayStation 5/14.00) AppleWebKit/605.1.15" },
  };
  for (const name of stubs) Object.defineProperty(globalThis, name, { value: values[name], configurable: true, writable: true });
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input === "/catalog.json") return Response.json([ITEM, SERVER, ...SET]);
    if (input === WEB_PAGE) {
      pageQuestions++;
      if (!pageIsUp) throw new TypeError("Failed to fetch");
      return new Response("");
    }
    if (input === "/api/reports") return new Response("", { status: 503 });
    return realFetch(input.replace(":9021/", `:${mock.port}/`), init);
  }) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  stubs.forEach((name, i) => {
    const descriptor = before[i];
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  });
  mock.stop();
});

test("a saved copy starts from the console's own file, and missing reports are flagged", async () => {
  const { context, start } = createStore();
  const { state, actions } = context;
  await start();

  await actions.save(ITEM);
  expect(state.operation?.outcome).toBe("finished");
  await actions.refreshSaved();
  expect(state.saved).toEqual([{ id: "demo", version: "v1", sha256: ITEM.release.sha256, size: BYTES.length }]);
  actions.dismissOperation();

  await actions.runSaved(state.saved![0]);
  expect(state.operation).toMatchObject({ kind: "run-saved", outcome: "finished" });
  expect(state.operation?.output).toContain("demo@v1.elf");
  expect(state.operation?.output).toContain("hello from the saved copy");
  expect(state.launched).toEqual(["demo@v1"]);
  expect(state.reportsFailed).toBe(true);
});

test("starting a copy that is gone from the console reports the loader's error and isn't counted as launched", async () => {
  const { context, start } = createStore();
  const { state, actions } = context;
  await start();
  await actions.runSaved({ id: "gone", version: "v1", sha256: ITEM.release.sha256, size: 1 });
  expect(state.operation).toMatchObject({ outcome: "failed", reason: "loader-error" });
  expect(state.launched).not.toContain("gone@v1");
});

const SERVER: CatalogItem = { ...ITEM, id: "server", name: "Server", webPort: 8099 };
const WEB_PAGE = "http://127.0.0.1:8099/";

const COPY: SavedPayload = { id: "demo", version: "v1", sha256: ITEM.release.sha256, size: BYTES.length };
const LOST: Result<never> = { ok: false, reason: "connection-lost", detail: "dropped" };

/** A started store whose loader answers as told. */
async function storeWith(answers: Partial<Loader>) {
  const { context, start } = createStore();
  await start();
  // Lets the store's own first check and list finish, so they can't overwrite the state under test.
  await context.actions.refreshSaved();
  context.state.launched = [];
  localStorage.setItem("launched", "[]");
  context.state.loader = { ...context.state.loader!, mode: "fetch", ...answers };
  return context;
}

test("a silent run opens voting but says nothing about the loader", async () => {
  const { state, actions } = await storeWith({ run: async () => ({ ok: true, value: "silent" }) });
  state.loaderStatus = { state: "failed", reason: "unreachable", detail: "" };
  await actions.run(ITEM);
  expect(state.operation?.outcome).toBe("silent");
  expect(state.loaderStatus.state).toBe("failed");
  expect(state.launched).toEqual(["demo@v1"]);
  expect(operationMessage(state, state.operation!).text).toBe("No output yet, so we can't tell if it started.");
});

test("a run that lost contact is not called a failure to start", async () => {
  const { state, actions } = await storeWith({ run: async () => LOST });
  await actions.run(ITEM);
  const { title, text } = operationMessage(state, state.operation!);
  expect(title).toBe("Lost contact with Demo");
  expect(text).toContain("can't tell if it's running");
  expect(state.launched).toEqual([]);
});

test.each([
  ["the copy arrived", [COPY], "Demo is saved", "The saved list shows v1 with the published checksum."],
  ["an older copy is there", [{ ...COPY, version: "v0", sha256: "0".repeat(64) }], "Lost contact while saving Demo", "The saved list shows v0."],
  ["nothing is there", [], "Lost contact while saving Demo", "The saved list doesn't show it."],
  ["the list can't be read", null, "Lost contact while saving Demo", "The saved list couldn't be read"],
])("a save that lost contact reports what the list shows: %s", async (_, list, title, text) => {
  const { state, actions } = await storeWith({ save: async () => LOST, list: async () => (list ? { ok: true, value: list } : LOST) });
  await actions.save(ITEM);
  const message = operationMessage(state, state.operation!);
  expect(message.title).toBe(title);
  expect(message.text).toContain(text);
  expect(state.saved).toEqual(list);
});

test.each([
  ["it is gone", [], "Demo is deleted"],
  ["it is still there", [COPY], "Lost contact while deleting Demo"],
])("a delete that lost contact reports what the list shows: %s", async (_, list, title) => {
  const { state, actions } = await storeWith({ remove: async () => LOST, list: async () => ({ ok: true, value: list }) });
  await actions.remove("demo");
  expect(operationMessage(state, state.operation!).title).toBe(title);
});

test("only a tab that opened counts as launched", async () => {
  const { state, actions } = await storeWith({ mode: "tab" });
  openTab = () => null;
  await actions.run(ITEM);
  expect(state.launched).toEqual([]);
  expect(operationMessage(state, state.operation!).title).toBe("The browser blocked the new tab");
  actions.dismissOperation();

  const tab = { opener: "portal" as unknown };
  openTab = () => tab;
  await actions.run(ITEM);
  expect(tab.opener).toBeNull();
  expect(state.launched).toEqual(["demo@v1"]);
});

test("names every object has are not categories", () => {
  expect(parseRoute("#/constructor")).toEqual({ name: "browse", category: null });
  expect(parseRoute("#/files")).toEqual({ name: "browse", category: "files" });
});

test("stepping through categories visits all of them and returns to everything", () => {
  const seen = [];
  let category = neighbourCategory(null, 1);
  while (category) {
    seen.push(category);
    category = neighbourCategory(category, 1);
  }
  expect(seen).toEqual(["files", "games", "networking", "system", "utilities"]);
  expect(neighbourCategory(null, -1)).toBe("utilities");
});

const ICON_DETAIL = "icon removed, but files remain in /user/app/PPTL00001";

test("closing an overdue icon dialog keeps the work going and brings the result back", async () => {
  const icon = Promise.withResolvers<Result>();
  let runs = 0;
  const { state, actions } = await storeWith({
    addIcon: () => icon.promise,
    run: async () => {
      runs++;
      return { ok: true, value: "finished" };
    },
  });
  const adding = actions.addIcon();
  const operation = state.operation!;
  expect(hasDialog(operation)).toBe(true);

  actions.back();
  expect(hasDialog(operation)).toBe(true);
  actions.dismissOperation();
  expect(hasDialog(operation)).toBe(false);
  expect(state.operation).toBe(operation);

  // The console still takes only one request at a time.
  await actions.run(ITEM);
  expect(runs).toBe(0);
  expect(state.operation).toBe(operation);

  icon.resolve({ ok: true, value: undefined });
  await adding;
  expect(hasDialog(operation)).toBe(true);
  expect(operationMessage(state, operation).title).toBe("Icon added");
  actions.back();
  expect(state.operation).toBeNull();
});

test("the icon wait is described by how long it has taken", async () => {
  const { state } = await storeWith({});
  const text = (seconds: number) => operationMessage(state, { kind: "add-icon", payloadId: null, output: "", percent: 0, outcome: "working" }, seconds * 1000).text;
  expect(text(0)).toBe("This usually takes about 15 seconds.");
  expect(text(19)).toBe(text(0));
  expect(text(20)).toBe("Still working. Some consoles take longer.");
  expect(text(60)).toBe("This is taking unusually long. You can close this and check the home screen.");
});

test.each([
  ["removed with leftovers", { ok: false, reason: "helper-error", detail: ICON_DETAIL }, "Icon removed", "some files are still on the console in /user/app/PPTL00001"],
  ["refused", { ok: false, reason: "helper-error", detail: "uninstall returned 0x80990015, files kept" }, "The icon wasn't removed", "You can try again"],
  ["lost", LOST, "Lost contact while removing the icon", "Look at the home screen"],
  ["no answer", { ok: false, reason: "unreachable", detail: "" }, "The icon wasn't removed", "didn't answer"],
] as [string, Result, string, string][])("an icon removal that ended badly says what is known: %s", async (_, result, title, text) => {
  const { state, actions } = await storeWith({ removeIcon: async () => result });
  await actions.removeIcon();
  expect(hasDialog(state.operation!)).toBe(true);
  const message = operationMessage(state, state.operation!);
  expect(message.title).toBe(title);
  expect(message.text).toContain(text);
});

test("the guide shows on the console until it is closed, and can be opened again", () => {
  const { state, actions } = createStore().context;
  expect(state.welcome).toBe(true);
  actions.closeWelcome();
  expect(state.welcome).toBe(false);
  expect(createStore().context.state.welcome).toBe(false);
  actions.openWelcome();
  expect(state.welcome).toBe(true);
});

test("the guide closes even when the browser refuses storage", () => {
  const storage = globalThis.localStorage;
  const refuse = () => {
    throw new Error("storage is blocked");
  };
  Object.defineProperty(globalThis, "localStorage", { value: { getItem: refuse, setItem: refuse }, configurable: true, writable: true });
  try {
    const { state, actions } = createStore().context;
    expect(state.welcome).toBe(true);
    actions.closeWelcome();
    expect(state.welcome).toBe(false);
  } finally {
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  }
});

test("phones and PCs never get the guide", () => {
  const console = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 (iPhone)" }, configurable: true, writable: true });
  try {
    const { state, actions } = createStore().context;
    expect(state.welcome).toBe(false);
    actions.openWelcome();
    expect(state.welcome).toBe(false);
  } finally {
    Object.defineProperty(globalThis, "navigator", { value: console, configurable: true, writable: true });
  }
});

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !condition(); i++) await Bun.sleep(10);
  expect(condition()).toBe(true);
}

/** Launches the web server payload, whose output ends once it is listened to for long enough. */
async function launchServer(run: Loader["run"] = async () => ({ ok: true, value: "running" })) {
  pageIsUp = false;
  const { state, actions } = await storeWith({ run });
  await actions.run(SERVER);
  return { state, actions, operation: state.operation! };
}

test("a launch says its web page isn't ready until it answers, also after the output ended", async () => {
  const { state, operation } = await launchServer();
  expect(operation).toMatchObject({ outcome: "running", webPage: "waiting" });
  expect(operationMessage(state, operation).text).toBe("Starting. Its web page isn't ready yet.");
  pageIsUp = true;
  await until(() => operation.webPage === "ready");
  expect(operationMessage(state, operation).text).toBe("Its web page is ready.");
  expect(state.votes).toEqual({});
});

test("closing the dialog keeps watching for the page without bringing the dialog back", async () => {
  const { state, actions, operation } = await launchServer();
  actions.dismissOperation();
  expect(hasDialog(operation)).toBe(false);
  expect(state.operation).toBe(operation);
  pageIsUp = true;
  await until(() => operation.webPage === "ready");
  expect(hasDialog(operation)).toBe(false);
});

test("a page that answers before the launch belongs to an older copy", async () => {
  const { state, actions } = await storeWith({ run: async () => ({ ok: true, value: "running" }) });
  pageIsUp = true;
  await actions.run(SERVER);
  expect(operationMessage(state, state.operation!).title).toBe("Server was already running");
});

test("a launch that failed is not said to be starting", async () => {
  const { state, operation } = await launchServer(async () => ({ ok: false, reason: "loader-error", detail: "" }));
  expect(operation.webPage).toBeUndefined();
  expect(operationMessage(state, operation).title).toBe("Server didn't start");
  const asked = pageQuestions;
  await Bun.sleep(1100);
  expect(pageQuestions).toBe(asked);
});

test("a new operation ends the wait of the one before", async () => {
  const { state, actions, operation } = await launchServer();
  actions.dismissOperation();
  await actions.run(ITEM);
  const asked = pageQuestions;
  pageIsUp = true;
  await Bun.sleep(1100);
  expect(pageQuestions).toBe(asked);
  expect(operation.webPage).toBe("waiting");
  expect(state.operation?.webPage).toBeUndefined();
});

test("coming back from the payload's own page shows the present, not the start", async () => {
  const { state, operation } = await launchServer();
  listeners.get("pagehide")!({});
  expect(operationMessage(state, operation).title).toBe("Server is running");
  expect(operationMessage(state, operation).text).not.toContain("Starting");
  pageIsUp = true;
  listeners.get("pageshow")!({ persisted: true });
  await until(() => operation.webPage === "ready");
});

test("a browser that opens the console in a tab can't check the page", async () => {
  openTab = () => ({ opener: null });
  const { state, actions } = await storeWith({ mode: "tab" });
  await actions.run(SERVER);
  expect(state.operation).toMatchObject({ outcome: "running" });
  expect(state.operation?.webPage).toBeUndefined();
});

test("a payload that replaces this page while it is listened to isn't reported as lost", async () => {
  pageIsUp = false;
  const { state, actions } = await storeWith({
    run: (_, options) =>
      new Promise((resolve) => {
        options!.onOutput!("starting\n");
        options!.signal!.addEventListener("abort", () => resolve({ ok: true, value: "running" }));
      }),
  });
  const running = actions.run(SERVER);
  await until(() => state.operation?.output !== "");
  listeners.get("beforeunload")!({});
  listeners.get("pagehide")!({});
  await running;
  expect(state.operation).toMatchObject({ outcome: "running" });
  expect(state.operation?.webPage).toBeUndefined();
  expect(state.launched).toEqual(["server@v1"]);
});

test("a payload that opens its own page before printing anything can still be voted on", async () => {
  pageIsUp = false;
  let requested = false;
  const { state, actions } = await storeWith({
    run: () => {
      requested = true;
      return new Promise(() => {});
    },
  });
  void actions.run(SERVER);
  await until(() => requested);
  expect(state.launched).toEqual([]);

  // The PS5 kills the page without any event, so only what was already stored survives.
  const back = createStore().context.state;
  expect(back.launched).toEqual(["server@v1"]);
  expect(back.route).toEqual({ name: "detail", id: "server" });
  expect(createStore().context.state.route).toEqual({ name: "browse", category: null });
});

test("a launch that ended normally isn't mistaken for one that was cut off", async () => {
  const { actions } = await storeWith({ run: async () => ({ ok: false, reason: "loader-error", detail: "x" }) });
  await actions.run(SERVER);
  const back = createStore().context.state;
  expect(back.launched).toEqual([]);
  expect(back.route).toEqual({ name: "browse", category: null });
});

/** Opens a page on a console whose loader is ready, and counts how often it is asked about the icon. */
async function iconPage(page: "connect" | "welcome" | "browse", iconInstalled: Loader["iconInstalled"], more: Partial<Loader> = {}) {
  let asked = 0;
  const context = await storeWith({
    check: async () => ({ ok: true, value: undefined }),
    list: async () => ({ ok: true, value: [] }),
    iconInstalled: () => {
      asked++;
      return iconInstalled();
    },
    ...more,
  });
  const { state } = context;
  state.iconInstalled = null;
  state.welcome = page === "welcome";
  state.route = page === "connect" ? { name: "connect" } : { name: "browse", category: null };
  // Not awaited: it lasts until the saved list is read, and that comes after the icon.
  void context.actions.connect();
  await Bun.sleep(5);
  return { ...context, asked: () => asked };
}
const YES: Loader["iconInstalled"] = async () => ({ ok: true, value: true });

test("the icon is looked up on the connection page and in the guide, and nowhere else", async () => {
  for (const [page, times] of [["connect", 1], ["welcome", 1], ["browse", 0]] as const) {
    const { state, asked, actions } = await iconPage(page, YES);
    await actions.connect();
    expect(asked()).toBe(times);
    expect(state.iconInstalled).toBe(times ? true : null);
    expect(state.operation).toBeNull();
  }
});

test("a run started during the icon lookup waits for it instead of failing", async () => {
  const answer = Promise.withResolvers<Result<boolean>>();
  const order: string[] = [];
  const { state, actions } = await iconPage("connect", () => {
    order.push("icon");
    return answer.promise;
  }, {
    run: async () => {
      order.push("run");
      return { ok: true, value: "finished" };
    },
  });
  const running = actions.run(ITEM);
  expect(state.operation?.outcome).toBe("working");
  await Bun.sleep(5);
  expect(order).toEqual(["icon"]);
  answer.resolve({ ok: true, value: false });
  await running;
  expect(order).toEqual(["icon", "run"]);
  expect(state.operation?.outcome).toBe("finished");
  expect(state.iconInstalled).toBe(false);
});

test("an icon lookup that fails leaves the answer open and the loader's status alone", async () => {
  const { state, asked, actions } = await iconPage("connect", async () => ({ ok: false, reason: "unreachable", detail: "" }));
  await actions.connect();
  expect(asked()).toBe(1);
  expect(state.iconInstalled).toBeNull();
  expect(isIconIdTaken(state)).toBe(false);
  expect(state.loaderStatus.state).toBe("ready");
});

test("an app ID used by other homebrew is unknown, with the reason kept", async () => {
  const { state } = await iconPage("connect", async () => ({ ok: false, reason: "helper-error", detail: "used by another app" }));
  expect(state.iconInstalled).toBeNull();
  expect(isIconIdTaken(state)).toBe(true);
});

test("adding and removing the icon settle the answer without asking", async () => {
  const { state, actions } = await storeWith({ addIcon: async () => ({ ok: true, value: undefined }), removeIcon: async () => ({ ok: false, reason: "helper-error", detail: ICON_DETAIL }) });
  await actions.addIcon();
  expect(state.iconInstalled).toBe(true);
  actions.dismissOperation();
  await actions.removeIcon();
  expect(state.iconInstalled).toBe(false);
});

test("a visit through the icon proves that it is installed, unless it is an old one that opens the website", () => {
  const { origin } = location;
  Object.assign(location, { search: "?from=icon" });
  expect(createStore().context.state).toMatchObject({ iconInstalled: null });
  Object.assign(location, { origin: "http://127.0.0.1:9040" });
  expect(createStore().context.state).toMatchObject({ iconInstalled: true, welcome: false });
  Object.assign(location, { origin });
  Object.assign(location, { search: "" });
  expect(createStore().context.state.iconInstalled).toBeNull();
});

test("running the version before records the launch and the vote under that version", async () => {
  const updated: CatalogItem = { ...ITEM, release: { ...ITEM.release, version: "v2", sha256: "b".repeat(64) }, file: "new.elf", fallback: { ...ITEM.release, file: "demo.elf" } };
  const { state, actions } = await storeWith({});
  state.catalog = [updated];
  await actions.run(fallbackItem(updated)!);
  // The mock has only the older file, so this also proves which one was started.
  expect(state.operation).toMatchObject({ outcome: "finished", payloadId: "demo" });
  expect(state.operation?.output).toContain("hello from the saved copy");
  expect(state.launched).toEqual(["demo@v1"]);
  expect(operationItem(state, state.operation!)?.release.version).toBe("v1");

  const fetchBefore = globalThis.fetch;
  let sent = "";
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (init?.method !== "POST") return fetchBefore(input, init);
    sent = String(init.body);
    return Response.json({ ok: true });
  }) as typeof fetch;
  expect(await actions.vote(fallbackItem(updated)!, "works")).toBeNull();
  globalThis.fetch = fetchBefore;
  expect(JSON.parse(sent)).toEqual({ payload: "demo", version: "v1", firmware: "14.00", result: "works" });
  expect(state.votes["demo@v1 14.00"]).toBe("works");
  expect(state.votes["demo@v2 14.00"]).toBeUndefined();
});

test("metrics name the version that was started", async () => {
  const updated: CatalogItem = { ...ITEM, release: { ...ITEM.release, version: "v2" }, fallback: { ...ITEM.release, file: "demo.elf" } };
  const store = createStore();
  await store.start();
  await store.context.actions.refreshSaved();
  store.context.state.catalog = [updated];
  const rows: { event: string; payload: string }[] = [];
  const stop = trackMetrics(store, { send: (row) => rows.push(row), storage: { getItem: () => null, setItem() {} }, today: () => "2026-12-24", screen: () => "", onLeave: () => () => {} });
  await store.context.actions.run(fallbackItem(updated)!);
  stop();
  expect(rows.filter((row) => row.event === "run").map((row) => row.payload)).toEqual(["demo@v1"]);
});

const SET: CatalogItem[] = ["aniketoshen", "ftpsrv", "web-file-manager"].map((id) => ({ ...ITEM, id, name: id }));
type Ending = Result<"finished" | "running" | "silent">;
const RUNNING: Ending = { ok: true, value: "running" };
const REFUSED: Result<never> = { ok: false, reason: "loader-error", detail: "" };
const NO_ANSWER: Result<never> = { ok: false, reason: "unreachable", detail: "" };

function forgetSequences(): void {
  for (const key of ["sent", "sequence", "pending", "launched", "welcomed"]) localStorage.setItem(key, "null");
}

/** Opens the page and gives it a loader that starts everything, unless told otherwise. The log lists what the loader was asked. */
async function visit(answers: { run?(id: string, options: RunOptions): Ending | Promise<Ending>; check?(): Result | Promise<Result> } = {}) {
  const store = createStore();
  const { state, actions } = store.context;
  await store.start();
  await actions.refreshSaved();
  const log: string[] = [];
  state.loader = {
    ...state.loader!,
    async check() {
      log.push("check");
      return answers.check?.() ?? { ok: true, value: undefined };
    },
    async run(item, options) {
      log.push(item.id);
      return answers.run?.(item.id, options!) ?? RUNNING;
    },
  };
  return { store, state, actions, log, sent: () => log.filter((entry) => entry !== "check") };
}

/** The first visit of a console that just started, with a preset under review. */
async function review(answers?: Parameters<typeof visit>[0], preset = "copy-files") {
  forgetSequences();
  const page = await visit(answers);
  page.actions.openPreset(preset);
  return page;
}

type Page = Awaited<ReturnType<typeof visit>>;
const statuses = ({ state }: Page) => state.sequence!.steps.map(({ status }) => status);
const settled = ({ state }: Page) => until(() => state.sequence?.phase.name !== "running");
/** Listens until it is told to stop, like a server payload. */
const listens = (_: string, { signal }: RunOptions) => new Promise<Ending>((resolve) => signal!.addEventListener("abort", () => resolve(RUNNING)));

test("a preset goes out one payload at a time, each after the loader said it is free", async () => {
  const first = Promise.withResolvers<Ending>();
  const page = await review({ run: (id) => (id === "ftpsrv" ? first.promise : RUNNING) });
  const { store, state, actions, log } = page;
  const dialogs: boolean[] = [];
  store.subscribe(() => state.operation && dialogs.push(hasDialog(state.operation)));
  actions.startSequence();
  await until(() => log.length === 2);
  await Bun.sleep(5);
  expect(log).toEqual(["check", "ftpsrv"]);
  expect(statuses(page)).toEqual(["sending", "waiting"]);

  first.resolve(RUNNING);
  await settled(page);
  expect(log).toEqual(["check", "ftpsrv", "check", "web-file-manager"]);
  expect(statuses(page)).toEqual(["running", "running"]);
  expect(state.sequence!.phase).toEqual({ name: "done" });
  expect(state.launched).toEqual(["ftpsrv@v1", "web-file-manager@v1"]);
  expect(dialogs.length).toBeGreaterThan(0);
  expect(dialogs).not.toContain(true);
});

test("starting a preset remembers the guide as seen but leaves it open", async () => {
  const page = await review();
  expect(localStorage.getItem("welcomed")).toBe("null");
  page.actions.startSequence();
  expect(localStorage.getItem("welcomed")).toBe("true");
  expect(page.state.welcome).toBe(true);
  await settled(page);
});

test("a silent payload doesn't hold up the next one and stays unknown", async () => {
  const page = await review({ run: (id) => (id === "ftpsrv" ? { ok: true, value: "silent" } : RUNNING) });
  page.actions.startSequence();
  await settled(page);
  expect(statuses(page)).toEqual(["silent", "running"]);
});

test("a loader that is still busy with a download is asked again before anything is sent", async () => {
  let asked = 0;
  const page = await review({ check: () => (++asked < 3 ? NO_ANSWER : { ok: true, value: undefined }) });
  page.actions.startSequence();
  await settled(page);
  expect(page.log).toEqual(["check", "check", "check", "ftpsrv", "check", "web-file-manager"]);
});

test("a loader that never answers pauses the preset with nothing sent", async () => {
  const page = await review({ check: () => NO_ANSWER });
  page.actions.startSequence();
  await settled(page);
  expect(page.log).toEqual(["check", "check", "check"]);
  expect(page.state.sequence!.phase).toEqual({ name: "paused", why: "loader", stepId: "ftpsrv" });
  expect(page.state.loaderStatus).toMatchObject({ state: "failed", reason: "unreachable" });
  expect(statuses(page)).toEqual(["waiting", "waiting"]);
  // Nothing was sent, so there is nothing to report on.
  page.actions.stopSequence();
  expect(page.state.sequence).toBeNull();
});

test.each([
  ["continue", ["ftpsrv", "web-file-manager"], ["failed", "running"]],
  ["retry", ["ftpsrv", "ftpsrv", "web-file-manager"], ["running", "running"]],
] as const)("a payload that didn't start pauses the preset: %s", async (choice, sent, ends) => {
  let refused = false;
  const page = await review({
    run() {
      if (refused) return RUNNING;
      refused = true;
      return REFUSED;
    },
  });
  page.actions.startSequence();
  await settled(page);
  expect(page.state.sequence!.phase).toEqual({ name: "paused", why: "failed", stepId: "ftpsrv" });
  expect(page.state.sequence!.steps[0].operation?.reason).toBe("loader-error");
  expect(JSON.parse(localStorage.getItem("sent")!)).toEqual({});
  page.actions.resumeSequence(choice);
  await settled(page);
  expect(page.sent()).toEqual([...sent]);
  expect(statuses(page)).toEqual([...ends]);
});

test.each([["connection-lost", LOST], ["unreachable", NO_ANSWER]] as const)("a launch that ends as %s may be running, so nothing more is sent without a choice", async (_, ending) => {
  const page = await review({ run: () => ending });
  page.actions.startSequence();
  await settled(page);
  await Bun.sleep(5);
  expect(page.sent()).toEqual(["ftpsrv"]);
  expect(page.state.sequence!.phase).toEqual({ name: "paused", why: "lost", stepId: "ftpsrv" });
  expect(statuses(page)).toEqual(["lost", "waiting"]);
  expect(JSON.parse(localStorage.getItem("sent")!)).toHaveProperty("ftpsrv");
});

test("Circle stops a running preset and stays on the page", async () => {
  const page = await review({ run: listens });
  page.actions.startSequence();
  await until(() => page.sent().length === 1);
  const { route } = page.state;
  page.actions.back();
  expect(page.state.sequence!.phase).toEqual({ name: "paused", why: "stopped", stepId: "ftpsrv" });
  await until(() => statuses(page)[0] !== "sending");
  await Bun.sleep(5);
  expect(page.sent()).toEqual(["ftpsrv"]);
  expect(page.state.route).toBe(route);
  page.actions.stopSequence();
  expect(page.state.sequence!.phase).toEqual({ name: "done" });
});

test("stopping during the loader check sends nothing", async () => {
  const check = Promise.withResolvers<Result>();
  const page = await review({ check: () => check.promise });
  page.actions.startSequence();
  await until(() => page.log.length === 1);
  page.actions.stopSequence();
  check.resolve({ ok: true, value: undefined });
  await Bun.sleep(5);
  expect(page.sent()).toEqual([]);
  expect(statuses(page)).toEqual(["waiting", "waiting"]);
});

test("stopping and continuing at once sends each payload exactly once", async () => {
  const page = await review({ run: (id, options) => (id === "ftpsrv" ? listens(id, options) : RUNNING) });
  page.actions.startSequence();
  await until(() => page.sent().length === 1);
  page.actions.stopSequence();
  page.actions.resumeSequence("retry");
  await settled(page);
  expect(page.sent()).toEqual(["ftpsrv", "web-file-manager"]);
});

test("a payload stopped before its request went out isn't remembered as sent", async () => {
  const page = await review();
  page.state.catalog = SET.map((item) => (item.id === "ftpsrv" ? { ...item, webPort: SERVER.webPort } : item));
  page.actions.openPreset("copy-files");
  const fetchBefore = globalThis.fetch;
  let questions = 0;
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input !== WEB_PAGE) return fetchBefore(input, init);
    // The first question comes before the launch, the second is part of it.
    if (++questions === 2) page.actions.stopSequence();
    throw new TypeError("Failed to fetch");
  }) as typeof fetch;
  try {
    page.actions.startSequence();
    await until(() => questions >= 2 && statuses(page)[0] !== "sending");
  } finally {
    globalThis.fetch = fetchBefore;
    listeners.get("pagehide")!({});
  }
  expect(page.sent()).toEqual([]);
  expect(statuses(page)).toEqual(["waiting", "waiting"]);
  expect(page.state.launched).toEqual([]);
  expect(recalled("sent")).toBeNull();
});

const recalled = (key: string) => JSON.parse(localStorage.getItem(key)!);

test("leaving the page pauses the preset instead of sending the next payload", async () => {
  const page = await review({ run: listens });
  page.actions.startSequence();
  await until(() => page.sent().length === 1);
  listeners.get("beforeunload")!({});
  await until(() => statuses(page)[0] === "running");
  listeners.get("pageshow")!({ persisted: true });
  await Bun.sleep(5);
  expect(page.sent()).toEqual(["ftpsrv"]);
  expect(page.state.sequence!.phase).toEqual({ name: "paused", why: "returned", stepId: "ftpsrv" });
});

/** The PS5 kills the page without any event while it listens to the first payload. */
async function killed() {
  const page = await review({ run: () => new Promise(() => {}) });
  page.actions.startSequence();
  await until(() => page.sent().length === 1);
}

test("a page that was killed comes back to its preset, and only what wasn't sent goes out", async () => {
  await killed();
  const back = await visit();
  expect(back.state.welcome).toBe(true);
  expect(back.state.route).toEqual({ name: "browse", category: null });
  expect(back.state.launched).toEqual(["ftpsrv@v1"]);
  expect(back.state.sequence!.phase).toEqual({ name: "paused", why: "returned", stepId: "ftpsrv" });
  expect(statuses(back)).toEqual(["cut-off", "waiting"]);
  await Bun.sleep(5);
  expect(back.sent()).toEqual([]);

  back.actions.resumeSequence("continue");
  await settled(back);
  expect(back.sent()).toEqual(["web-file-manager"]);
  expect(statuses(back)).toEqual(["cut-off", "running"]);
});

test("a page killed during the loader check knows that nothing was sent", async () => {
  const page = await review({ check: () => new Promise(() => {}) });
  page.actions.startSequence();
  await until(() => page.log.length === 1);
  expect(statuses(await visit())).toEqual(["waiting", "waiting"]);
});

test("a restart after coming back sends everything again", async () => {
  await killed();
  const back = await visit();
  back.actions.answerRestart(true);
  expect(back.state.sequence!.phase).toEqual({ name: "review", askRestart: false });
  back.actions.startSequence();
  await settled(back);
  expect(back.sent()).toEqual(["ftpsrv", "web-file-manager"]);
});

test("coming back from a payload's page reopens the results until the guide is closed", async () => {
  const page = await review();
  page.actions.startSequence();
  await settled(page);
  expect(await page.actions.answerStep("ftpsrv", "works")).toBe("Your report wasn't counted. Reload the page and try again.");

  const back = await visit();
  expect(back.state.welcome).toBe(true);
  expect(back.state.sequence!.phase).toEqual({ name: "done" });
  expect(statuses(back)).toEqual(["running", "running"]);
  expect(back.state.sequence!.steps.map(({ answer }) => answer)).toEqual(["works", null]);
  back.actions.closeWelcome();
  expect(back.state.sequence).toBeNull();

  const later = await visit();
  expect(later.state.sequence).toBeNull();
  expect(later.state.welcome).toBe(false);
});

test("a preset interrupted long ago is dropped, but its payloads are still asked about", async () => {
  await killed();
  localStorage.setItem("sequence", JSON.stringify({ ...recalled("sequence"), at: Date.now() - 31 * 60_000 }));
  const back = await visit();
  expect(back.state.sequence).toBeNull();
  expect(back.state.route).toEqual({ name: "detail", id: "ftpsrv" });
  back.actions.openPreset("copy-files");
  expect(back.state.sequence!.phase).toEqual({ name: "review", askRestart: true });
});

test("a preset whose payload was updated meanwhile isn't resumed", async () => {
  await killed();
  const record = recalled("sequence");
  record.steps[1].version = "v0";
  localStorage.setItem("sequence", JSON.stringify(record));
  const back = await visit();
  expect(back.state.sequence).toBeNull();
  // The question about the payload that was under way comes first instead.
  expect(back.state.route).toEqual({ name: "detail", id: "ftpsrv" });
});

test.each([
  [true, ["ftpsrv", "web-file-manager"], ["running", "running"]],
  [false, ["web-file-manager"], ["sent-before", "running"]],
] as const)("what an earlier visit sent waits for an answer about a restart: %s", async (restarted, sent, ends) => {
  forgetSequences();
  await (await visit()).actions.run(SET[1]);
  const page = await visit();
  page.actions.openPreset("copy-files");
  page.actions.startSequence();
  expect(page.state.sequence!.phase).toEqual({ name: "review", askRestart: true });
  page.actions.answerRestart(restarted);
  page.actions.startSequence();
  await settled(page);
  expect(page.sent()).toEqual([...sent]);
  expect(statuses(page)).toEqual([...ends]);
});

test("what this page sent is skipped without a question", async () => {
  forgetSequences();
  const page = await visit();
  await page.actions.run(SET[1]);
  page.actions.openPreset("copy-files");
  expect(page.state.sequence!.phase).toEqual({ name: "review", askRestart: false });
  expect(statuses(page)).toEqual(["sent-before", "waiting"]);
});

test("a second launch that fails doesn't hide that the first may still be running", async () => {
  forgetSequences();
  let launches = 0;
  const page = await visit({ run: () => (++launches === 1 ? RUNNING : REFUSED) });
  await page.actions.run(SET[1]);
  await page.actions.run(SET[1]);
  page.actions.openPreset("copy-files");
  expect(statuses(page)).toEqual(["sent-before", "waiting"]);
});

test("a payload launched on some earlier day is sent, since only what may still run is skipped", async () => {
  forgetSequences();
  localStorage.setItem("launched", JSON.stringify(["ftpsrv@v1"]));
  const page = await visit();
  page.actions.openPreset("copy-files");
  expect(page.state.sequence!.phase).toEqual({ name: "review", askRestart: false });
  expect(statuses(page)).toEqual(["waiting", "waiting"]);
});

test("AniketosHEN isn't sent beside another kstuff", async () => {
  forgetSequences();
  const page = await visit();
  await page.actions.run({ ...ITEM, id: "kstuff-ng" });
  page.actions.openPreset("home-tools");
  expect(statuses(page)).toEqual(["clash"]);
  page.actions.startSequence();
  await settled(page);
  expect(page.sent()).toEqual(["kstuff-ng"]);
});

test("a payload whose web page already answers isn't started a second time", async () => {
  const page = await review();
  page.state.catalog = SET.map((item) => (item.id === "web-file-manager" ? { ...item, webPort: SERVER.webPort } : item));
  page.actions.openPreset("copy-files");
  pageIsUp = true;
  page.actions.startSequence();
  await settled(page);
  expect(page.sent()).toEqual(["ftpsrv"]);
  expect(statuses(page)).toEqual(["running", "page-answers"]);
});

test("a preset doesn't start while a closed icon dialog's work goes on", async () => {
  const icon = Promise.withResolvers<Result>();
  const page = await review();
  page.state.loader = { ...page.state.loader!, addIcon: () => icon.promise };
  const adding = page.actions.addIcon();
  page.actions.dismissOperation();
  page.actions.startSequence();
  expect(page.state.sequence!.phase.name).toBe("review");
  icon.resolve({ ok: true, value: undefined });
  await adding;
  expect(page.log).toEqual([]);
});

test("closing the guide while a preset runs sends nothing more and forgets it", async () => {
  const page = await review({ run: listens });
  page.actions.startSequence();
  await until(() => page.sent().length === 1);
  page.actions.closeWelcome();
  await until(() => page.state.operation?.outcome !== "working");
  await Bun.sleep(5);
  expect(page.sent()).toEqual(["ftpsrv"]);
  expect(page.state.sequence).toBeNull();
  expect(recalled("sequence")).toBeNull();
});

test("a preset loads even when the browser refuses storage", async () => {
  const storage = globalThis.localStorage;
  const refuse = () => {
    throw new Error("storage is blocked");
  };
  Object.defineProperty(globalThis, "localStorage", { value: { getItem: refuse, setItem: refuse }, configurable: true, writable: true });
  try {
    const page = await visit();
    page.actions.openPreset("copy-files");
    page.actions.startSequence();
    await settled(page);
    expect(statuses(page)).toEqual(["running", "running"]);
  } finally {
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  }
});

test("each payload of a preset is counted with its own outcome", async () => {
  const page = await review({ run: (id) => ({ ok: true, value: id === "ftpsrv" ? "running" : "silent" }) });
  const rows: { event: string; payload: string; outcome: string }[] = [];
  const stop = trackMetrics(page.store, { send: (row) => rows.push(row), storage: { getItem: () => null, setItem() {} }, today: () => "2026-12-24", screen: () => "", onLeave: () => () => {} });
  page.actions.startSequence();
  await settled(page);
  stop();
  expect(rows.filter((row) => row.event === "run").map(({ payload, outcome }) => [payload, outcome])).toEqual([["ftpsrv@v1", "running"], ["web-file-manager@v1", "silent"]]);
});

test("the loader answers a check only after the download before it", async () => {
  const slow = createMock({ port: 0, files: { "demo.elf": BYTES }, downloadMs: 400 });
  try {
    const origin = `http://127.0.0.1:${slow.port}`;
    const impatient = createLoader({ kind: "console" }, { origin, port: slow.port, listenMs: 50 });
    expect(await impatient.run(ITEM)).toEqual({ ok: true, value: "silent" });
    expect(await impatient.check()).toMatchObject({ ok: false, reason: "unreachable" });
    expect(await createLoader({ kind: "console" }, { origin, port: slow.port, listenMs: 5_000 }).check()).toEqual({ ok: true, value: undefined });
  } finally {
    slow.stop();
  }
});
