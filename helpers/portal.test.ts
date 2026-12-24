import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { releaseLines, signRelease, type ReleaseFile } from "../tools/release";
import type { CatalogEntry } from "../worker/catalog-rules";

// Builds portal.c for this computer and runs it against a server that a test can make hostile.
const HERE = import.meta.dir;
const canBuild = Bun.which("clang") !== null && existsSync("/usr/include/curl/curl.h");
const it = test.skipIf(!canBuild);

const pem = (key: { export(options: { type: "pkcs8"; format: "pem" }): string | Buffer }) => String(key.export({ type: "pkcs8", format: "pem" }));
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const KEY = pem(privateKey);
const STRANGERS_KEY = pem(generateKeyPairSync("ed25519").privateKey);
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);
const elf = (name: string) => text(`\x7fELF ${name}`);

let port: number;
let root: string;
let data: string;
let program: string;
let server: ReturnType<typeof Bun.serve>;
let running: Bun.Subprocess | null = null;
/** What the server answers, by path. */
let served: Map<string, Uint8Array | string>;
let requested: string[];

const TOOL = elf("tool v2");
const OLD_TOOL = elf("tool v1");

function catalog(): CatalogEntry[] {
  const at = (version: string, bytes: Uint8Array) => ({ version, url: `https://github.com/a/tool/releases/download/${version}/tool.elf`, size: bytes.length, sha256: sha(bytes) });
  const file = (bytes: Uint8Array) => `tool-${sha(bytes).slice(0, 16)}.elf`;
  return [{
    id: "tool", name: "Tool", description: "A tool.", category: "utilities", source: "https://github.com/a/tool", license: "MIT",
    release: at("v2", TOOL), file: file(TOOL), fallback: { ...at("v1", OLD_TOOL), file: file(OLD_TOOL) }, firmware: [],
  }];
}

function publish(seq: number, { page = "<h1>one</h1>", key = KEY, blocked = [], listed = catalog() }: { page?: string; key?: string; blocked?: string[]; listed?: CatalogEntry[] } = {}): string {
  const files: ReleaseFile[] = [
    { kind: "site", name: "index.html", bytes: text(page) },
    { kind: "site", name: "app.js", bytes: text(`page(${JSON.stringify(page)})`) },
    { kind: "helper", name: "icon.elf", bytes: elf("icon") },
    { kind: "helper", name: "portal.elf", bytes: elf(`portal ${page}`) },
  ];
  for (const { bytes } of files) served.set(`/c/${sha(bytes)}`, bytes);
  const release = signRelease(releaseLines(files, listed, blocked).replaceAll("https://portal.mart.fyi", `https://x@127.0.0.1:${server.port}`).replaceAll("https://x@", "https://"), seq, key);
  served.set("/release", release);
  return release;
}

beforeAll(async () => {
  if (!canBuild) return;
  port = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as { port: number };
      probe.close(() => resolve(free));
    });
  });
  root = mkdtempSync(join(tmpdir(), "portal-test-"));
  data = join(root, "data/payload-portal");
  const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem"), "-days", "2", "-subj", "/CN=attacker"]);
  if (made.exitCode) throw new Error(String(made.stderr));
  server = Bun.serve({
    port: 0,
    tls: { key: Bun.file(join(root, "key.pem")), cert: Bun.file(join(root, "cert.pem")) },
    fetch(request) {
      const { pathname } = new URL(request.url);
      requested.push(pathname);
      const body = served.get(pathname);
      return body === undefined ? new Response("gone", { status: 404 }) : new Response(body as string);
    },
  });
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  program = join(root, "portal");
  const build = Bun.spawnSync([
    "clang", "-std=c23", "-D_GNU_SOURCE", "-Wall", "-Werror", "-g", "-O1", "-fsanitize=address,undefined", "-fno-sanitize-recover=all",
    `-DPORT=${port}`, `-DSERVER="https://127.0.0.1:${server.port}"`, `-DDATA_ROOT="${join(root, "data")}"`, `-DRELEASE_KEY=((const uint8_t[]){${[...raw].join(",")}})`,
    "-o", program, "portal.c", "release.c", "files.c", "test/sce_http.c", "monocypher/monocypher.c", "monocypher/monocypher-ed25519.c", "-lcurl", "-lpthread",
  ], { cwd: HERE });
  if (build.exitCode) throw new Error(String(build.stderr));
}, 60_000);

beforeEach(async () => {
  if (!canBuild) return;
  await stop();
  served = new Map<string, Uint8Array | string>([["/blocked", "\n"]]);
  requested = [];
  for (const bytes of [TOOL, OLD_TOOL]) served.set(`/p/tool-${sha(bytes).slice(0, 16)}.elf`, bytes);
  rmSync(join(root, "data"), { recursive: true, force: true });
  Bun.spawnSync(["mkdir", "-p", join(root, "data")]);
});

afterAll(async () => {
  if (!canBuild) return;
  await stop();
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const base = () => `http://127.0.0.1:${port}`;
/** Bun sometimes reuses a connection that the program has already said it will close. */
const fetch = (url: string, init: RequestInit = {}) => globalThis.fetch(url, { ...init, keepalive: false });

async function stop(): Promise<void> {
  if (!running) return;
  running.kill();
  await running.exited;
  running = null;
}

/** Not spawnSync, which would also stop the server above from answering. */
async function runProgram(...args: string[]): Promise<{ code: number; output: string }> {
  const child = Bun.spawn([program, ...args], { stdout: "pipe", stderr: "pipe" });
  const output = (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join("");
  expect(output).not.toContain("Sanitizer");
  return { code: await child.exited, output };
}

async function install(): Promise<{ ok: boolean; output: string }> {
  const { code, output } = await runProgram("install");
  return { ok: code === 0 && output.includes("[portal] OK: installed"), output };
}

async function start(): Promise<string> {
  running = Bun.spawn([program], { stdout: "pipe", stderr: "inherit" });
  // The program lets go of its output once it listens.
  const output = await new Response(running.stdout as ReadableStream).text();
  return output;
}

const page = async () => (await fetch(`${base()}/`)).text();
const saver = async (args: string, headers: Record<string, string> = { "X-Payload-Portal": "1" }) =>
  (await fetch(`${base()}/saver?args=${encodeURIComponent(args)}`, { method: "POST", headers })).text();

it("installs a signed release and serves it, with its own copy of every file", async () => {
  publish(5);
  expect(await install()).toMatchObject({ ok: true });
  expect(readFileSync(join(data, "portal.elf"))).toEqual(Buffer.from(elf("portal <h1>one</h1>")));
  expect(readFileSync(join(data, "icon.elf"))).toEqual(Buffer.from(elf("icon")));
  expect(await start()).toContain("serving release 5");
  expect(await page()).toBe("<h1>one</h1>");
  const script = await fetch(`${base()}/app.js`);
  expect(script.headers.get("content-type")).toContain("javascript");
  expect((await fetch(`${base()}/ok.png`)).headers.get("content-type")).toBe("image/png");
  expect((await fetch(`${base()}/../release`)).status).toBe(404);
  expect((await fetch(`${base()}/portal.elf`)).status).toBe(404);
});

it("installs nothing from a stranger, a changed release, or a changed file", async () => {
  const good = publish(5);
  publish(5, { key: STRANGERS_KEY });
  expect((await install()).output).toContain("isn't signed by Payload Portal");
  for (const bad of [good.replace("tool v2", "tool v3"), good.replace(sha(TOOL), sha("evil")), good.replace("seq 5", "seq 6"), `${good}payload evil v1 5 ${sha("evil")} https://evil.test/x\n`, good.slice(0, -1), "sig", ""]) {
    served.set("/release", bad);
    expect(bad).not.toBe(good);
    expect((await install()).ok).toBe(false);
  }
  publish(5);
  served.set(`/c/${sha("<h1>one</h1>")}`, "<h1>evil</h1>");
  expect((await install()).output).toContain("hash mismatch");
  expect(existsSync(join(data, "release"))).toBe(false);
  expect(readdirSync(join(data, "site"))).not.toContain(sha("<h1>evil</h1>"));
});

it("updates when the portal is opened, but never backwards or to a stranger's release", async () => {
  publish(5);
  await install();
  publish(6, { page: "<h1>two</h1>" });
  await start();
  expect(await page()).toBe("<h1>two</h1>");
  await stop();

  publish(5, { page: "<h1>old but signed</h1>" });
  await start();
  expect(await page()).toBe("<h1>two</h1>");
  await stop();
  expect((await install()).output).toContain("older than the one on this console");
  publish(9, { page: "<h1>evil</h1>", key: STRANGERS_KEY });
  await start();
  expect(await page()).toBe("<h1>two</h1>");
});

it("opens without internet, and refuses files that changed on disk", async () => {
  publish(5);
  await install();
  served.clear();
  await start();
  expect(await page()).toBe("<h1>one</h1>");
  await stop();
  writeFileSync(join(data, "site", sha("<h1>one</h1>")), "<h1>evil</h1>");
  await start();
  const response = await fetch(`${base()}/`);
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("evil");
  await stop();
  // A damaged copy must not make an old release acceptable either.
  publish(4, { page: "<h1>old but signed</h1>" });
  await start();
  expect((await fetch(`${base()}/`)).status).toBe(503);
  await stop();
  publish(5);
  await start();
  expect(await page()).toBe("<h1>one</h1>");
});

it("saves and readies only what the signed list names", async () => {
  publish(5);
  await install();
  await start();
  await page();
  const file = `tool-${sha(TOOL).slice(0, 16)}.elf`;
  expect(await saver("ready tool v2")).toContain(`[saver] OK: ready file:${data}/run/${file}\n`);
  expect(readFileSync(join(data, "run", file))).toEqual(Buffer.from(TOOL));
  expect(await saver("ready tool v1")).toContain("OK: ready");
  expect(readdirSync(join(data, "run"))).toHaveLength(1);
  expect(await saver("save tool v2")).toContain("[saver] OK: saved tool v2");
  expect(await saver("ready tool v2")).toContain(`file:${data}/payloads/tool@v2.elf`);
  expect(await saver("list")).toContain(`[saver] item tool v2 ${sha(TOOL)} ${TOOL.length}\n`);
  expect(await saver("check tool v2")).toContain("OK: ready");
  for (const args of ["ready tool v3", "save evil v1", "ready ../release v1", "save tool v2 https://evil.test/x", "rm tool", ""]) expect(await saver(args)).toContain("ERROR");

  served.set(`/p/tool-${sha(OLD_TOOL).slice(0, 16)}.elf`, elf("evil"));
  expect(await saver("save tool v1")).toContain("hash mismatch");
  expect(await saver("list")).toContain("item tool v2");
  // A copy saved before this program was installed may have been swapped back then.
  writeFileSync(join(data, "payloads/tool@v2.elf"), elf("evil"));
  expect(await saver("check tool v2")).toContain("hash mismatch");
  expect(await saver("ready tool v2")).toContain(`file:${data}/run/${file}`);
  expect(await saver("delete tool")).toContain("[saver] OK: deleted tool");
});

it("refuses blocked files, even saved ones, and keeps the list when it can't be read", async () => {
  publish(5);
  await install();
  await start();
  await page();
  await saver("save tool v2");
  await stop();
  served.set("/blocked", `${sha(TOOL)}\nnonsense\n`);
  await start();
  await page();
  expect(await (await fetch(`${base()}/blocked.json`)).json()).toEqual([sha(TOOL)]);
  for (const command of ["ready", "save", "check"]) expect(await saver(`${command} tool v2`)).toContain("blocked");
  expect(await saver("ready tool v1")).toContain("OK: ready");
  await stop();
  // Neither silence nor an empty answer may lift a block, and a block arrives even when the release can't be read.
  for (const answer of [null, "\n"]) {
    if (answer === null) served.delete("/blocked");
    else served.set("/blocked", answer);
    await start();
    await page();
    expect(await saver("check tool v2")).toContain("blocked");
    await stop();
  }
  served.delete("/release");
  served.set("/blocked", `${sha(OLD_TOOL)}\n`);
  await start();
  await page();
  expect(await saver("ready tool v1")).toContain("blocked");
  await stop();

  // A newer signed release starts over, and its own blocks can't be hidden.
  served.set("/blocked", "\n");
  publish(6, { blocked: [sha(OLD_TOOL)] });
  await start();
  await page();
  expect(await saver("check tool v2")).toContain("OK: ready");
  expect(await saver("ready tool v1")).toContain("blocked");
  expect(await (await fetch(`${base()}/blocked.json`)).json()).toEqual([sha(OLD_TOOL)]);
});

it("keeps a saved copy usable after its version leaves the list, but only one it has checked", async () => {
  publish(5);
  await install();
  await start();
  await page();
  await saver("save tool v1");
  await stop();
  const [{ fallback: _, ...current }] = catalog();
  publish(6, { listed: [current] });
  await start();
  await page();
  expect(await saver("ready tool v1")).toContain("isn't in the signed list");
  expect(await saver("check tool v1")).toContain("OK: ready");
  writeFileSync(join(data, "payloads/tool@v1.elf"), elf("evil"));
  expect(await saver("check tool v1")).toContain("never checked");
  writeFileSync(join(data, "payloads/other@v9.elf"), elf("evil"));
  expect(await saver("check other v9")).toContain("never checked");
});

it("takes orders only from its own page", async () => {
  publish(5);
  await install();
  await start();
  await page();
  expect(await saver("list", {})).toContain("not from Payload Portal");
  expect((await fetch(`${base()}/quit`, { method: "POST" })).status).toBe(403);
  // A website can send any body without asking first, so nothing in it may count as a header.
  for (const body of ["\r\nX-Payload-Portal: 1\r\n", "X-Payload-Portal: 1\r\n\r\n", `a\r\nHost: 127.0.0.1:${port}\r\nX-Payload-Portal: 1\r\n\r\n`]) {
    expect((await fetch(`${base()}/quit`, { method: "POST", body, headers: { Origin: "http://evil.test" } })).status).toBe(403);
    expect((await fetch(`${base()}/quit`, { method: "POST", body })).status).toBe(403);
  }
  expect(await saver("list", { "X-Payload-Portal": "1", Origin: "http://evil.test" })).toContain("not from Payload Portal");
  expect(await saver("list", { "X-Payload-Portal": "1", Origin: base() })).toContain("OK: listed");
  const preflight = await fetch(`${base()}/saver?args=list`, { method: "OPTIONS", headers: { Origin: "https://evil.test", "Access-Control-Request-Headers": "x-payload-portal" } });
  expect(preflight.status).toBe(405);
  expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  // A site that points its own name at 127.0.0.1 would otherwise count as this page.
  for (const path of ["/", "/ok.png", "/saver?args=list"]) {
    expect((await fetch(`${base()}${path}`, { method: path.startsWith("/saver") ? "POST" : "GET", headers: { Host: "evil.test", "X-Payload-Portal": "1" } })).status).toBe(403);
  }
  const listening = String(Bun.spawnSync(["ss", "-ltnH", `sport = :${port}`]).stdout);
  expect(listening).toContain(`127.0.0.1:${port}`);
  expect(listening).not.toContain("0.0.0.0:" + port);
});

it("a second start leaves the first one running, and an install replaces it", async () => {
  publish(5);
  await install();
  await start();
  expect((await runProgram()).output).toContain("already running");
  expect(await page()).toBe("<h1>one</h1>");
  publish(6, { page: "<h1>two</h1>" });
  expect((await install()).ok).toBe(true);
  expect(await running!.exited).toBe(0);
  running = null;
  await start();
  expect(await page()).toBe("<h1>two</h1>");
});

it("a full or read-only disk changes nothing", async () => {
  publish(5);
  await install();
  publish(6, { page: "<h1>two</h1>" });
  chmodSync(join(data, "site"), 0o500);
  try {
    expect((await install()).ok).toBe(false);
    await start();
    expect(await page()).toBe("<h1>one</h1>");
  } finally {
    chmodSync(join(data, "site"), 0o755);
  }
});
