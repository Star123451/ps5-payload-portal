import { afterEach, describe, expect, test } from "bun:test";
import { createLoader } from "./loader";
import { openSignedCopy, type OpenerOptions } from "./opener";
import type { CatalogItem } from "./types";

const START = "http://127.0.0.1:9021/?uri=file%3A%2Fdata%2Fpayload-portal%2Fportal.elf";

/** A console whose helper starts answering `after` ms from now, or once the loader was asked when `needsStart` is set. */
function visit({ after = Infinity, needsStart = false, stored = {} as Record<string, string>, search = "" } = {}) {
  let clock = 1_000;
  const asked: string[] = [];
  const went: string[] = [];
  const options: OpenerOptions = {
    async loadImage(url) {
      if (url === START) return asked.push(url), false;
      clock += 10;
      return clock - 1_000 >= after && (!needsStart || asked.length > 0);
    },
    go: (url) => void went.push(url),
    wait: async (ms) => void (clock += ms),
    now: () => clock,
    storage: { getItem: (key) => stored[key] ?? null, setItem: (key, value) => void (stored[key] = value) },
    page: { host: "portal.mart.fyi", search, hash: "#/p/ftpsrv" },
  };
  return { options, asked, went, stored };
}

describe("the opening page", () => {
  test("starts the helper once, waits for it, and hands over with the same page", async () => {
    const v = visit({ after: 3_000, needsStart: true, search: "?from=icon" });
    expect(await openSignedCopy(v.options)).toBe("opened");
    expect(v.asked).toEqual([START]);
    expect(v.went).toEqual(["http://127.0.0.1:9040/?from=icon#/p/ftpsrv"]);
    expect(v.stored).toEqual({ secured: "1" });
  });

  test("doesn't start a second helper", async () => {
    const v = visit({ after: 0 });
    await openSignedCopy(v.options);
    expect(v.asked).toEqual([]);
  });

  test("a console without the signed copy goes to the site that sets it up", async () => {
    const v = visit();
    expect(await openSignedCopy(v.options)).toBe("setup");
    expect(v.went).toEqual(["http://portal.mart.fyi/?http=1#/p/ftpsrv"]);
  });

  test("a console that has it is never sent to the unprotected site by itself", async () => {
    for (const v of [visit({ stored: { secured: "1" } }), visit({ search: "?from=icon" })]) {
      expect(await openSignedCopy(v.options)).toBe("failed");
      expect(v.went).toEqual([]);
    }
  });
});

describe("the console's own copy", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const HELPER = "http://127.0.0.1:9040";
  const item = { id: "tool", args: "-v", release: { version: "v2", url: "https://github.com/x", size: 1, sha256: "aa" }, file: "tool-aa.elf" } as CatalogItem;

  function console_(answers: Record<string, string>) {
    const requests: string[] = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      const what = url.port === "9040" ? `helper ${init?.method} ${new Headers(init?.headers).get("x-payload-portal")} ${url.searchParams.get("args")}` : `loader ${url.searchParams.get("uri")}`;
      requests.push(what);
      return new Response(answers[what] ?? "");
    }) as typeof fetch;
    return { requests, loader: createLoader({ kind: "console" }, { helper: HELPER, origin: "https://portal.mart.fyi", listenMs: 200 }) };
  }

  test("runs only a file that the helper has checked", async () => {
    const { requests, loader } = console_({
      "helper POST 1 ready tool v2": "[saver] downloaded 100%\n[saver] OK: ready file:/data/payload-portal/run/tool-aa.elf\n",
      "loader file:/data/payload-portal/run/tool-aa.elf?args=-v": "hello\n",
    });
    expect(await loader.run(item)).toEqual({ ok: true, value: "finished" });
    expect(requests).toEqual(["helper POST 1 ready tool v2", "loader file:/data/payload-portal/run/tool-aa.elf?args=-v"]);
  });

  test("runs nothing when the check fails", async () => {
    const mismatch = console_({ "helper POST 1 ready tool v2": "[saver] ERROR: hash mismatch, got ff\n" });
    expect(await mismatch.loader.run(item)).toMatchObject({ ok: false, reason: "hash-mismatch" });
    const blocked = console_({ "helper POST 1 check tool v1": "[saver] ERROR: this version was blocked (0x00000000)\n" });
    expect(await blocked.loader.runSaved({ id: "tool", version: "v1", sha256: "bb", size: 1 }, item)).toMatchObject({ ok: false, reason: "helper-error" });
    expect([...mismatch.requests, ...blocked.requests].filter((each) => each.startsWith("loader"))).toEqual([]);
  });

  test("saves by name, and starts helpers from the console's disk", async () => {
    const { requests, loader } = console_({
      "helper POST 1 save tool v2": "[saver] OK: saved tool v2\n",
      "loader file:/data/payload-portal/icon.elf?args=status": "[icon] OK: outdated\n",
      "loader file:/data/payload-portal/icon.elf?args=install": "[icon] OK: install accepted\n",
    });
    expect(await loader.save(item)).toEqual({ ok: true, value: undefined });
    expect(await loader.iconInstalled()).toEqual({ ok: true, value: false });
    expect(await loader.addIcon()).toEqual({ ok: true, value: undefined });
    expect(requests.some((each) => each.includes("https:"))).toBe(false);
  });

  test("on the website, adding the icon installs the signed copy first and stops if that fails", async () => {
    const { requests } = console_({ "loader https://portal.mart.fyi/p/portal.elf?args=install": "[saver] ERROR: hash mismatch, got ff\n" });
    const website = createLoader({ kind: "console" }, { origin: "https://portal.mart.fyi" });
    expect(await website.addIcon()).toMatchObject({ ok: false, reason: "hash-mismatch" });
    expect(requests).toEqual(["loader https://portal.mart.fyi/p/portal.elf?args=install"]);
  });
});
