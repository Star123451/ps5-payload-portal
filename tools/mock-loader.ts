/**
 * Local stand-in for elfldr plus the portal's saver and icon helpers, so the web app can be
 * exercised without a PS5. Speaks the same GET /?uri= protocol and the same log lines.
 *
 * Usage: bun tools/mock-loader.ts [--port N] [--slow] [--fail] [--download-ms N] [--icon-delay SECONDS] [--icon STATUS] [--files DIR]
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";

// The real elfldr allows any origin, which is the only reason a web page can read its answers.
const ELFLDR_HEADERS = { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" };

export interface PayloadOutput {
  /** Written in place of the payload's raw bytes, so the output panel shows text. */
  text: string;
  /** Leaves the stream open, as a server payload does. */
  keepsRunning: boolean;
}

export interface MockOptions {
  /** Defaults to 9021, the elfldr port. Use 0 for a random free port. */
  port?: number;
  /** Delay each streamed chunk by 50 ms, to exercise progress and cancel paths. */
  slow?: boolean;
  /** Answer every non-helper payload, or those whose file name matches, with a fetch error, as a failing elfldr would. */
  fail?: boolean | ((fileName: string) => boolean);
  /** How long each payload that isn't a helper takes to download. Later requests wait for it, as on a real console. Default 0. */
  downloadMs?: number;
  /** How long icon.elf works before it reports back. A real console takes about 15 s. Default 0. */
  iconDelayMs?: number;
  /** What icon.elf's status command answers first; installing and removing change it. "old" is a helper without that command. */
  icon?: "installed" | "not installed" | "used by another app" | "old";
  /** Files served from /p/<name>, standing in for the portal's hosted payloads. */
  files?: Record<string, Uint8Array>;
  /** Replaces a run's raw output with custom text, keyed by the payload file name (e.g. "hello.elf"). */
  output?: (fileName: string) => PayloadOutput | undefined;
}

export interface Mock {
  port: number;
  stop(): void;
}

interface Saved {
  id: string;
  version: string;
  sha256: string;
  bytes: Uint8Array;
}

interface Sink {
  /** Returns false once the client has gone, so producers can stop early. */
  write(chunk: string | Uint8Array): boolean;
  close(): void;
}

const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_ID = 64;
const MAX_VERSION = 32;
const MAX_SIZE = 256 * 1024 * 1024;
const CONNECTION_TEST = "file:/payload-portal-connection-test";
const CHUNK = 7;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function text(body: string): Response {
  return new Response(body, { headers: ELFLDR_HEADERS });
}

/** Streams a task's output. The task runs without being awaited, and also when the client has gone. */
function streamed(task: (sink: Sink) => Promise<void>): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const sink: Sink = {
        write(chunk) {
          if (cancelled) return false;
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
          return true;
        },
        close() {
          if (!cancelled) controller.close();
        },
      };
      task(sink).catch((error) => console.error(error));
    },
    cancel() {
      cancelled = true;
    },
  });
  return new Response(body, { headers: ELFLDR_HEADERS });
}

export function createMock(options: MockOptions = {}): Mock {
  const files = options.files ?? {};
  const saved = new Map<string, Saved>();
  let iconStatus = options.icon ?? "not installed";
  const slowMs = options.slow ? 50 : 0;

  /** Streams bytes in small chunks so UTF-8 and NUL bytes can split across reads. */
  async function emit(bytes: Uint8Array, sink: Sink): Promise<boolean> {
    for (let i = 0; i < bytes.length; i += CHUNK) {
      if (slowMs) await sleep(slowMs);
      if (!sink.write(bytes.subarray(i, i + CHUNK))) return false;
    }
    return true;
  }

  function savedKeyFor(id: string): string | undefined {
    for (const key of saved.keys()) if (key.startsWith(`${id}@`)) return key;
    return undefined;
  }

  async function saver(argv: string[], sink: Sink): Promise<void> {
    const fail = (message: string) => sink.write(`[saver] ERROR: ${message} (0x00000000)\n`);
    const [command, id, version, sha256, url] = argv;

    if (command === "save") {
      if (!id || id.length > MAX_ID || !NAME.test(id)) return void fail("invalid id");
      if (!version || version.length > MAX_VERSION || !NAME.test(version)) {
        return void fail("invalid version");
      }
      if (!sha256 || !SHA256.test(sha256)) return void fail("invalid sha256");
      const response = await fetch(url ?? "").catch(() => null);
      if (!response?.ok) return void fail("not saved");
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > MAX_SIZE) return void fail("not saved");
      for (const pct of [25, 50, 75, 100]) sink.write(`[saver] downloaded ${pct}%\n`);
      const got = createHash("sha256").update(bytes).digest("hex");
      if (got !== sha256) {
        sink.write(`[saver] ERROR: hash mismatch, got ${got}\n`);
        return;
      }
      // Only the newest version of each id is kept, matching the real saver.
      const previous = savedKeyFor(id);
      if (previous) saved.delete(previous);
      saved.set(`${id}@${version}`, { id, version, sha256, bytes });
      sink.write(`[saver] OK: saved ${id} ${version}\n`);
      return;
    }

    if (command === "list") {
      for (const item of saved.values()) {
        sink.write(`[saver] item ${item.id} ${item.version} ${item.sha256} ${item.bytes.length}\n`);
      }
      sink.write("[saver] OK: listed\n");
      return;
    }

    if (command === "delete") {
      const key = id ? savedKeyFor(id) : undefined;
      if (!key) return void fail("not saved");
      saved.delete(key);
      sink.write(`[saver] OK: deleted ${id}\n`);
      return;
    }

    sink.write(`[saver] ERROR: expected save, list or delete (${argv.length})\n`);
  }

  async function icon(argv: string[], sink: Sink): Promise<void> {
    const [command] = argv;
    if (command === "install") {
      sink.write("[icon] step: write files\n");
      if (options.iconDelayMs) await sleep(options.iconDelayMs);
      if (iconStatus !== "old") iconStatus = "installed";
      sink.write("[icon] OK: install accepted\n");
    } else if (command === "remove") {
      if (options.iconDelayMs) await sleep(options.iconDelayMs);
      if (iconStatus !== "old") iconStatus = "not installed";
      sink.write("[icon] OK: icon removed\n");
    } else if (command === "status" && iconStatus !== "old") {
      sink.write(`[icon] OK: ${iconStatus}\n`);
    } else {
      sink.write("[icon] ERROR: expected 'install' or 'remove'\n");
    }
  }

  /** elfldr accepts the next connection once it has downloaded and started what the one before asked for. */
  let turn = Promise.resolve();
  async function inTurn(uri: string): Promise<Response> {
    const before = turn;
    const { promise, resolve } = Promise.withResolvers<void>();
    turn = promise;
    await before;
    return launch(uri, resolve);
  }

  /** Calls started() when the loader is free again, which for a payload is long before its output ends. */
  function launch(uri: string, started: () => void): Response {
    const name = uri.split("?")[0].split("/").pop() ?? "";
    const isHelper = name === "saver.elf" || name === "icon.elf" || name === "portal.elf";
    const fails = typeof options.fail === "function" ? options.fail(name) : options.fail;
    if (uri.startsWith("http") && !isHelper && !fails) return download(uri, name, started);
    started();

    if (uri === CONNECTION_TEST) return text("[elfldr.elf] Error reading HTTP payload\n");

    let payload: URL;
    try {
      payload = new URL(uri);
    } catch {
      return text("[elfldr.elf] Error reading HTTP payload\n");
    }

    const args = payload.searchParams.get("args") ?? "";

    if (payload.protocol === "file:") {
      const item = saved.get(name.replace(/\.elf$/, ""));
      if (!item) return text("[elfldr.elf] Error reading file payload\n");
      return streamed(async (sink) => {
        if (!sink.write(`[mock] ${name} args: ${args}\n`)) return;
        const shown = options.output?.(name);
        if (shown) {
          if (!sink.write(shown.text)) return;
          if (!shown.keepsRunning) sink.close();
          return;
        }
        await emit(item.bytes, sink);
        sink.close();
      });
    }

    const argv = args.split(" ").filter(Boolean);
    if (name === "saver.elf") {
      return streamed(async (sink) => {
        await saver(argv, sink);
        sink.close();
      });
    }
    if (name === "portal.elf") return text("[portal] step: release 1 is ready\n[portal] OK: installed\n");
    if (name === "icon.elf") {
      return streamed(async (sink) => {
        await icon(argv, sink);
        sink.close();
      });
    }

    return text("[elfldr.elf] Error fetching payload\n");
  }

  function download(uri: string, name: string, started: () => void): Response {
    return streamed(async (sink) => {
      if (options.downloadMs) await sleep(options.downloadMs);
      const response = await fetch(uri).catch(() => null);
      started();
      if (!response?.ok) {
        sink.write("[elfldr.elf] Error fetching payload\n");
        sink.close();
        return;
      }
      const args = new URL(uri).searchParams.get("args") ?? "";
      if (!sink.write(`[mock] ${name} args: ${args}\n`)) return;
      const shown = options.output?.(name);
      if (shown) {
        // The payload's bytes are not shown, so release the download instead of reading it.
        await response.body?.cancel();
        if (!sink.write(shown.text)) return;
        if (!shown.keepsRunning) sink.close();
        return;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!(await emit(bytes, sink))) return;
      // Names containing "server" model payloads that keep running, so the connection stays open.
      if (!name.includes("server")) sink.close();
    });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 9021,
    // Bun drops connections that are quiet for 10 s, which an icon install or a running payload can be.
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/" && url.searchParams.has("uri")) {
        return inTurn(url.searchParams.get("uri") ?? "");
      }
      if (url.pathname.startsWith("/p/")) {
        const bytes = files[url.pathname.slice("/p/".length)];
        return bytes ? new Response(bytes) : new Response("not found", { status: 404 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  return {
    port: server.port ?? 0,
    stop() {
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      port: { type: "string" },
      slow: { type: "boolean", default: false },
      fail: { type: "boolean", default: false },
      "download-ms": { type: "string", default: "0" },
      "icon-delay": { type: "string", default: "0" },
      icon: { type: "string" },
      files: { type: "string" },
    },
  });

  const files: Record<string, Uint8Array> = {};
  if (values.files) {
    for (const name of await readdir(values.files)) {
      files[name] = new Uint8Array(await readFile(join(values.files, name)));
    }
  }

  const mock = createMock({
    port: values.port === undefined ? undefined : Number(values.port),
    slow: values.slow,
    fail: values.fail,
    downloadMs: Number(values["download-ms"]),
    iconDelayMs: Number(values["icon-delay"]) * 1000,
    icon: values.icon as MockOptions["icon"],
    files,
  });
  console.log(`mock elfldr listening on 127.0.0.1:${mock.port}`);
}
