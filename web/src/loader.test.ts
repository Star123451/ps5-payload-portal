import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createMock, type Mock } from "../../tools/mock-loader";
import { createLoader, detectConsole, isPrivateAddress } from "./loader";
import type { CatalogItem } from "./types";

const mocks: Mock[] = [];
afterEach(() => {
  for (const m of mocks.splice(0)) m.stop();
});

function item(overrides: Partial<CatalogItem> & { file: string | null }): CatalogItem {
  const bytes = new TextEncoder().encode("x");
  return {
    id: "hello",
    name: "Hello",
    description: "test",
    category: "utilities",
    source: "test",
    license: null,
    release: {
      version: "1.0",
      url: "https://example.invalid/hello.elf",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    firmware: [],
    ...overrides,
  };
}

function mockWith(files: Record<string, Uint8Array>): Mock {
  const m = createMock({ port: 0, files });
  mocks.push(m);
  return m;
}

function originOf(m: Mock): string {
  return `http://127.0.0.1:${m.port}`;
}

const greet = new TextEncoder().encode("héllo\n");
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

describe("check", () => {
  test("passes against the mock loader", async () => {
    const m = mockWith({});
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 500 });
    const r = await loader.check();
    expect(r.ok).toBe(true);
  });

  test("reports not-a-loader when a 200 answer is not elfldr", async () => {
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hi") });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      const r = await loader.check();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("not-a-loader");
    } finally {
      stub.stop(true);
    }
  });

  test("reports not-a-loader on a non-200 answer", async () => {
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("nope", { status: 404 }) });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      const r = await loader.check();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("not-a-loader");
    } finally {
      stub.stop(true);
    }
  });

  test("reports unreachable when nothing listens", async () => {
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = closed.port;
    closed.stop(true);
    const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port, listenMs: 500 });
    const r = await loader.check();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unreachable");
  });
});

describe("timeouts and tolerance", () => {
  test("check reports unreachable when the loader never answers", async () => {
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 100 });
      const r = await loader.check();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("unreachable");
    } finally {
      stub.stop(true);
    }
  });

  test("check reports unreachable when the body opens but stays silent", async () => {
    const stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(new ReadableStream({ start() {} })),
    });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 100 });
      const r = await loader.check();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("unreachable");
    } finally {
      stub.stop(true);
    }
  });

  test("check accepts the answer amid stray CR, LF and NUL bytes", async () => {
    const body = "\n\r\0noise\n[elfldr.elf] Error reading HTTP payload\0\n";
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body) });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      expect((await loader.check()).ok).toBe(true);
    } finally {
      stub.stop(true);
    }
  });

  test("save reports connection-lost when the helper never sends a byte", async () => {
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
    try {
      const loader = createLoader(
        { kind: "console" },
        { origin: "http://127.0.0.1", port: stub.port, listenMs: 100, helperStallMs: 100 },
      );
      const r = await loader.save(item({ file: "hello.elf" }));
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe("connection-lost");
        expect(r.detail).toContain("still be finishing");
      }
    } finally {
      stub.stop(true);
    }
  });
});

describe("run", () => {
  test("streams output as decoded text and passes args to the payload", async () => {
    const m = mockWith({ "hello.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    let out = "";
    const r = await loader.run(item({ file: "hello.elf", args: "a b c" }), { onOutput: (t) => (out += t) });
    expect(r).toEqual({ ok: true, value: "finished" });
    expect(out).toContain("args: a b c");
    expect(out).toContain("héllo");
    expect(out.includes("\0")).toBe(false);
  });

  test("returns running when the payload keeps the connection open", async () => {
    const m = mockWith({ "server.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 500 });
    const r = await loader.run(item({ id: "server", file: "server.elf" }));
    expect(r).toEqual({ ok: true, value: "running" });
  });

  test("reports silent when the payload prints nothing before the connection closes", async () => {
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      expect(await loader.run(item({ file: "hello.elf" }))).toEqual({ ok: true, value: "silent" });
    } finally {
      stub.stop(true);
    }
  });

  test("reports connection-lost when the connection drops after output began", async () => {
    // Stubbed fetch: a socket stub races ephemeral ports under a full run, so the mid-body error is produced directly.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      // Erroring in start would discard the queued bytes; pull errors only after the reader has them.
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode("partial\n"));
            return;
          }
          controller.error(new Error("connection dropped"));
        },
      });
      return new Response(body, { status: 200 });
    };
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: 9021, listenMs: 500 });
      const r = await loader.run(item({ file: "hello.elf" }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("connection-lost");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("returns running when the user aborts", async () => {
    const m = mockWith({ "server.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 5000 });
    const ac = new AbortController();
    const r = await loader.run(item({ id: "server", file: "server.elf" }), {
      signal: ac.signal,
      onOutput: () => ac.abort(),
    });
    expect(r).toEqual({ ok: true, value: "running" });
  });

  test("reports busy while another operation is in flight", async () => {
    const m = mockWith({ "server.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 500 });
    const first = loader.run(item({ id: "server", file: "server.elf" }));
    expect(loader.busy).toBe(true);
    const second = await loader.check();
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("busy");
    await first;
  });

  test("reports loader-error when the hosted file is missing", async () => {
    const m = mockWith({});
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    const r = await loader.run(item({ file: "missing.elf" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("loader-error");
  });

  test("reports loader-error for args too long for the launch URL", async () => {
    const m = mockWith({ "hello.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    const r = await loader.run(item({ file: "hello.elf", args: "x".repeat(1100) }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("loader-error");
  });

  test("runSaved reports loader-error for a payload that was never saved", async () => {
    const m = mockWith({});
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    const r = await loader.runSaved({ id: "ghost", version: "1.0", sha256: "0".repeat(64), size: 1 }, undefined);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("loader-error");
  });
});

describe("helper results", () => {
  test("remove treats an already absent payload as removed", async () => {
    const stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("[saver] ERROR: not saved (0x00000000)\n"),
    });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      expect((await loader.remove("ghost")).ok).toBe(true);
    } finally {
      stub.stop(true);
    }
  });

  test("save reports progress when a percent line splits across chunks", async () => {
    const chunks = ["[saver] downlo", "aded 25%\n[saver] downloaded 5", "0%\n[saver] OK: saved x\n"];
    const stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(
          new ReadableStream({
            start(c) {
              for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk));
              c.close();
            },
          }),
        ),
    });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      const seen: number[] = [];
      const r = await loader.save(item({ file: "hello.elf" }), (p) => seen.push(p));
      expect(r.ok).toBe(true);
      expect(seen).toEqual([25, 50]);
    } finally {
      stub.stop(true);
    }
  });

  test("save still succeeds when a large log precedes the success line", async () => {
    const body = "log line\n".repeat(30_000) + "[saver] OK: saved x\n";
    const stub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body) });
    try {
      const loader = createLoader({ kind: "console" }, { origin: "http://127.0.0.1", port: stub.port, listenMs: 500 });
      expect((await loader.save(item({ file: "hello.elf" }))).ok).toBe(true);
    } finally {
      stub.stop(true);
    }
  });
});

describe("saved payloads", () => {
  test("save, list, run from storage, then remove", async () => {
    const m = mockWith({ "hello.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    const it = item({ file: "hello.elf", release: { version: "1.0", url: "", size: greet.length, sha256: sha(greet) } });

    const progress: number[] = [];
    const saved = await loader.save(it, (p) => progress.push(p));
    expect(saved.ok).toBe(true);
    expect(progress).toContain(100);

    const listed = await loader.list();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value).toEqual([{ id: "hello", version: "1.0", sha256: sha(greet), size: greet.length }]);
      const run = await loader.runSaved(listed.value[0], it);
      expect(run).toEqual({ ok: true, value: "finished" });
    }

    const removed = await loader.remove("hello");
    expect(removed.ok).toBe(true);
    const after = await loader.list();
    if (after.ok) expect(after.value).toEqual([]);
  });

  test("save reports hash-mismatch for a wrong sha256", async () => {
    const m = mockWith({ "hello.elf": greet });
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    const it = item({ file: "hello.elf", release: { version: "1.0", url: "", size: greet.length, sha256: "f".repeat(64) } });
    const r = await loader.save(it);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("hash-mismatch");
  });

});

describe("icons", () => {
  test("addIcon and removeIcon succeed against the mock", async () => {
    const m = mockWith({});
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port, listenMs: 2000 });
    expect((await loader.addIcon()).ok).toBe(true);
    expect((await loader.removeIcon()).ok).toBe(true);
  });
});

describe("remote target", () => {
  test("uses tab mode and never calls the console from the page", async () => {
    const loader = createLoader({ kind: "remote", host: "192.168.1.5" }, { origin: "http://127.0.0.1:1" });
    expect(loader.mode).toBe("tab");
    const r = await loader.check();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unreachable");
  });

  test("runUrl builds the loader URL for the payload", () => {
    const loader = createLoader({ kind: "remote", host: "192.168.1.5" }, { origin: "http://127.0.0.1:1" });
    const payload = "http://127.0.0.1:1/p/hello.elf";
    expect(loader.runUrl(item({ file: "hello.elf" }))).toBe(
      `http://192.168.1.5:9021/?uri=${encodeURIComponent(payload)}`,
    );
  });
});

describe("pure helpers", () => {
  test("detectConsole reads a PS5 user agent", () => {
    const ua = "Mozilla/5.0 (PlayStation; PlayStation 5/5.10) AppleWebKit/605.1.15 (KHTML, like Gecko)";
    expect(detectConsole(ua)).not.toBeNull();
  });

  test("detectConsole rejects a desktop user agent", () => {
    expect(detectConsole("Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0")).toBeNull();
  });

  test("isPrivateAddress accepts private IPv4 and rejects the rest", () => {
    expect(isPrivateAddress("192.168.1.5")).toBe(true);
    expect(isPrivateAddress("172.16.0.1")).toBe(true);
    expect(isPrivateAddress("172.32.0.1")).toBe(false);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateAddress("example.com")).toBe(false);
    expect(isPrivateAddress("10.0.0.256")).toBe(false);
  });
});

describe("iconInstalled", () => {
  test.each([
    ["installed", { ok: true, value: true }],
    ["not installed", { ok: true, value: false }],
    ["used by another app", { ok: false, reason: "helper-error", detail: "used by another app" }],
    ["old", { ok: false, reason: "helper-error", detail: "expected 'install' or 'remove'" }],
  ] as const)("reads the helper's answer: %s", async (icon, expected) => {
    const m = createMock({ port: 0, icon });
    mocks.push(m);
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port });
    expect(await loader.iconInstalled()).toEqual(expected as never);
  });

  test("follows an install and a removal", async () => {
    const m = mockWith({});
    const loader = createLoader({ kind: "console" }, { origin: originOf(m), port: m.port });
    await loader.addIcon();
    expect(await loader.iconInstalled()).toEqual({ ok: true, value: true });
    await loader.removeIcon();
    expect(await loader.iconInstalled()).toEqual({ ok: true, value: false });
  });
});
