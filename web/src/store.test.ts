import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createMock, type Mock } from "../../tools/mock-loader";
import { operationMessage } from "./messages";
import { createStore, neighbourCategory, parseRoute } from "./store";
import type { CatalogItem, Loader, Result, SavedPayload } from "./types";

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
let openTab: () => { opener: unknown } | null = () => null;

beforeAll(() => {
  mock = createMock({ port: 0, files: { "demo.elf": BYTES } });
  const stored = new Map<string, string>();
  const values: Record<(typeof stubs)[number], unknown> = {
    location: { hash: "", hostname: "127.0.0.1", host: `127.0.0.1:${mock.port}`, origin: `http://127.0.0.1:${mock.port}` },
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
    history: { state: null, pushState() {} },
    addEventListener() {},
    window: { open: () => openTab() },
    requestAnimationFrame: (run: () => void) => setTimeout(run, 0),
    navigator: { userAgent: "Mozilla/5.0 (PlayStation; PlayStation 5/14.00) AppleWebKit/605.1.15" },
  };
  for (const name of stubs) Object.defineProperty(globalThis, name, { value: values[name], configurable: true, writable: true });
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input === "/catalog.json") return Response.json([ITEM]);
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

const COPY: SavedPayload = { id: "demo", version: "v1", sha256: ITEM.release.sha256, size: BYTES.length };
const LOST: Result<never> = { ok: false, reason: "connection-lost", detail: "dropped" };

/** A started store whose loader answers as told. */
async function storeWith(answers: Partial<Loader>) {
  const { context, start } = createStore();
  await start();
  // Lets the store's own first check and list finish, so they can't overwrite the state under test.
  await context.actions.refreshSaved();
  context.state.launched = [];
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
