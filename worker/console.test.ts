import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { nextRelease, releaseLines, signRelease, type ReleaseFile } from "../tools/release";
import { refreshRelease, serveConsole, withConsoleAccess, type ConsoleEnv } from "./console";
import { isSigned, parseRelease } from "./release-rules";

const pair = generateKeyPairSync("ed25519");
const KEY = String(pair.privateKey.export({ type: "pkcs8", format: "pem" }));
const PUBLIC = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
const STRANGER = String(generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }));
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const SOURCE = "https://raw.test/signed";
const realFetch = globalThis.fetch;

const PAYLOAD = { version: "v1", url: "https://github.com/a/tool/releases/download/v1/tool.elf", size: 9, sha256: "ab".repeat(32) };
const PAYLOAD_FILE = `tool-${PAYLOAD.sha256.slice(0, 16)}.elf`;
const catalog = [
  { id: "tool", name: "Tool", description: "A tool.", category: "utilities", source: "https://github.com/a/tool", license: "MIT", release: PAYLOAD, firmware: [], file: PAYLOAD_FILE },
  { id: "linked", name: "Linked", description: "Not ours to host.", category: "utilities", source: "https://github.com/a/tool", license: null, release: PAYLOAD, firmware: [], file: null },
];
const files = (page = "one"): ReleaseFile[] => [
  { kind: "site", name: "index.html", bytes: new TextEncoder().encode(page) },
  { kind: "helper", name: "portal.elf", bytes: new TextEncoder().encode("\x7fELF") },
];

let objects: Map<string, Uint8Array<ArrayBuffer>>;
let env: ConsoleEnv;
let served: Map<string, string | Uint8Array>;
let logs: ReturnType<typeof spyOn>;

beforeEach(() => {
  objects = new Map([[PAYLOAD_FILE, new Uint8Array(PAYLOAD.size)]]);
  served = new Map();
  env = {
    RELEASE_URL: SOURCE,
    DB: { prepare: () => ({ all: async () => ({ results: [{ sha256: "cd".repeat(32) }] }) }) } as unknown as ConsoleEnv["DB"],
    PAYLOADS: {
      async get(key) {
        const bytes = objects.get(key);
        return bytes ? { body: new Response(bytes).body!, size: bytes.length, httpEtag: "", text: async () => new TextDecoder().decode(bytes) } : null;
      },
      async head(key) {
        const bytes = objects.get(key);
        return bytes ? { size: bytes.length, httpEtag: "" } : null;
      },
      async put(key, value, options) {
        const bytes = new Uint8Array(await new Response(value).arrayBuffer());
        if (options?.sha256 && options.sha256 !== sha(bytes)) throw new Error("checksum mismatch");
        objects.set(key, bytes);
      },
    },
  };
  logs = spyOn(console, "log").mockImplementation(() => {});
  globalThis.fetch = (async (input: string) => {
    const body = served.get(input);
    return body === undefined ? new Response("gone", { status: 404 }) : new Response(body as string);
  }) as typeof fetch;
});
afterEach(() => {
  logs.mockRestore();
  globalThis.fetch = realFetch;
});

function publish(seq: number, { page = "one", key = KEY } = {}): string {
  const text = signRelease(releaseLines(files(page), catalog), seq, key);
  served.set(`${SOURCE}/release`, text);
  for (const { bytes } of files(page)) served.set(`${SOURCE}/files/${sha(bytes)}`, bytes);
  return text;
}
const live = () => {
  const bytes = objects.get("release");
  return bytes ? parseRelease(new TextDecoder().decode(bytes)).seq : null;
};

test("a release names every file and payload, and only its key signs it", async () => {
  const text = publish(7);
  expect(parseRelease(text)).toMatchObject({
    seq: 7,
    files: [{ name: "index.html", size: 3, sha256: sha("one") }, { name: "portal.elf" }],
    payloads: [{ url: `https://portal.mart.fyi/p/${PAYLOAD_FILE}` }, { url: PAYLOAD.url }],
  });
  expect(await isSigned(text, PUBLIC)).toBe(true);
  expect(await isSigned(text.replace("seq 7", "seq 8"), PUBLIC)).toBe(false);
  expect(await isSigned(publish(7, { key: STRANGER }), PUBLIC)).toBe(false);
});

test("a new or lifted block is a change worth signing", () => {
  const [a, b] = ["aa".repeat(32), "bb".repeat(32)];
  const first = nextRelease(releaseLines(files(), catalog, [b, a]), null, KEY, 5_000)!;
  expect(first).toContain(`\nblocked ${a}\nblocked ${b}\n`);
  expect(parseRelease(first).files).toHaveLength(2);
  expect(nextRelease(releaseLines(files(), catalog, [a, b]), first, KEY)).toBeNull();
  expect(nextRelease(releaseLines(files(), catalog, [a]), first, KEY)).not.toBeNull();
});

test("nothing is signed again without a change, and the number always grows", () => {
  const lines = releaseLines(files(), catalog);
  const first = nextRelease(lines, null, KEY, 5_000)!;
  expect(parseRelease(first).seq).toBe(5);
  expect(nextRelease(lines, first, KEY, 9_000)).toBeNull();
  // Even with a clock that runs backwards.
  expect(parseRelease(nextRelease(releaseLines(files("two"), catalog), first, KEY, 1_000)!).seq).toBe(6);
});

test("the Worker publishes a newer signed release and its files, and nothing else", async () => {
  publish(5);
  await refreshRelease(env, PUBLIC);
  expect(live()).toBe(5);
  expect(objects.has(`c/${sha("one")}`)).toBe(true);
  publish(4, { page: "older" });
  await refreshRelease(env, PUBLIC);
  expect(live()).toBe(5);
  publish(9, { page: "evil", key: STRANGER });
  await expect(refreshRelease(env, PUBLIC)).rejects.toThrow("isn't signed");
  publish(6, { page: "two" });
  served.set(`${SOURCE}/files/${sha("two")}`, "bad");
  await expect(refreshRelease(env, PUBLIC)).rejects.toThrow("checksum");
  expect(live()).toBe(5);
});

test("a release waits until the payloads it names can be downloaded", async () => {
  publish(5);
  objects.delete(PAYLOAD_FILE);
  await expect(refreshRelease(env, PUBLIC, 60_000)).rejects.toThrow("isn't stored yet");
  expect(live()).toBeNull();
  // But a payload that never arrives must not stop updates for good.
  const errors = spyOn(console, "error").mockImplementation(() => {});
  await refreshRelease(env, PUBLIC, 2 * 3_600_000);
  errors.mockRestore();
  expect(live()).toBe(5);
});

test("consoles get exact lengths, and the block list is never empty", async () => {
  publish(5);
  expect((await serveConsole("/release", env))!.status).toBe(404);
  await refreshRelease(env, PUBLIC);
  const file = (await serveConsole(`/c/${sha("one")}`, env))!;
  expect(file.headers.get("content-length")).toBe("3");
  expect(await file.text()).toBe("one");
  expect(await (await serveConsole("/blocked", env))!.text()).toBe(`${"cd".repeat(32)}\n`);
  env.DB = { prepare: () => ({ all: async () => ({ results: [] }) }) } as unknown as ConsoleEnv["DB"];
  expect((await serveConsole("/blocked", env))!.headers.get("content-length")).toBe("1");
  expect((await serveConsole(`/c/${"0".repeat(64)}`, env))!.status).toBe(404);
  expect(await serveConsole("/c/../release", env)).toBeNull();
});

test("only the console's own page may read the API from another origin", async () => {
  const ask = (origin: string | null, method = "GET") =>
    withConsoleAccess(new Request("https://portal.test/api/reports", { method, headers: origin ? { origin } : {} }), async () => new Response("{}"));
  expect((await ask("http://127.0.0.1:9040")).headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:9040");
  const preflight = await ask("http://127.0.0.1:9040", "OPTIONS");
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type");
  for (const origin of ["https://evil.test", "http://127.0.0.1:8080", null]) expect((await ask(origin)).headers.get("access-control-allow-origin")).toBeNull();
});
