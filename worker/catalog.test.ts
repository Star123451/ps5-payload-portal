import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { MAX_DOWNLOADS, refreshCatalog, serveCatalog, type RefreshEnv } from "./catalog";
import type { CatalogEntry } from "./catalog-rules";
import worker from "./index";
import { handleMetrics } from "./metrics";
import { handleReports, type D1Database, type D1PreparedStatement } from "./reports";

const CATALOG_URL = "https://raw.test/catalog.json";
const realFetch = globalThis.fetch;

/** Stands in for the Workers global: passes bytes through and fails when the total isn't the promised length. */
class FakeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(length: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.length;
        if (seen > length) throw new TypeError("too many bytes");
        controller.enqueue(chunk);
      },
      flush() {
        if (seen !== length) throw new TypeError("too few bytes");
      },
    });
  }
}
Object.assign(globalThis, { FixedLengthStream: FakeFixedLengthStream });

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** R2 that refuses a put whose hash doesn't match, like the real one. */
class FakeR2 {
  readonly objects = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly puts: string[] = [];
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { body: new Response(bytes).body!, size: bytes.length, httpEtag: '"x"', text: async () => new TextDecoder().decode(bytes) } : null;
  }
  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { size: bytes.length, httpEtag: '"x"' } : null;
  }
  async put(key: string, value: ReadableStream | string, options?: { sha256?: string }) {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    if (options?.sha256 && options.sha256 !== sha(bytes)) throw new Error("The SHA-256 checksum you specified did not match what we received.");
    this.puts.push(key);
    this.objects.set(key, bytes);
  }
  catalog(): CatalogEntry[] {
    return JSON.parse(new TextDecoder().decode(this.objects.get("catalog.json")));
  }
}

function release(id: string, version: string) {
  const bytes = new Uint8Array(500);
  bytes.set(new TextEncoder().encode(`\x7fELF${id}${version}`));
  const url = `https://github.com/someone/${id}/releases/download/${version}/${id}.elf`;
  served.set(url, () => new Response(bytes));
  return { version, url, size: bytes.length, sha256: sha(bytes) };
}
const fileOf = (id: string, { sha256 }: { sha256: string }) => `${id}-${sha256.slice(0, 16)}.elf`;

function entry(id: string, version = "v1", extra: Partial<CatalogEntry> = {}): CatalogEntry {
  const pinned = release(id, version);
  return {
    id,
    name: id,
    description: "A payload.",
    category: "utilities",
    source: `https://github.com/someone/${id}`,
    license: "MIT",
    release: pinned,
    firmware: [],
    file: fileOf(id, pinned),
    ...extra,
  };
}

let served: Map<string, () => Response>;
let r2: FakeR2;
let db: Database;
let env: RefreshEnv & { DB: D1Database };
let errors: ReturnType<typeof spyOn>;
let logs: ReturnType<typeof spyOn>;

function asD1(db: Database): D1Database {
  const statement = (sql: string, args: unknown[] = []): D1PreparedStatement => ({
    bind: (...next) => statement(sql, next),
    first: async <T>() => db.query(sql).get(...(args as never[])) as T | null,
    all: async <T>() => ({ results: db.query(sql).all(...(args as never[])) as T[] }),
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(statements) {
      const results = [];
      for (const each of statements) {
        await each.all();
        results.push({ meta: db.query("SELECT changes() AS changes").get() as { changes: number } });
      }
      return results;
    },
  };
}
const block = (sha256: string) => db.query("INSERT INTO blocked_files VALUES (?, 'x@v', 0)").run(sha256);

const upstream = (catalog: unknown) => served.set(CATALOG_URL, () => Response.json(catalog));

beforeEach(() => {
  served = new Map();
  r2 = new FakeR2();
  db = new Database(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  env = { PAYLOADS: r2, ASSETS: { fetch: async () => new Response("none", { status: 404 }) }, CATALOG_URL, DB: asD1(db) };
  errors = spyOn(console, "error").mockImplementation(() => {});
  logs = spyOn(console, "log").mockImplementation(() => {});
  globalThis.fetch = (async (input: string | URL | Request) => served.get(String(input))?.() ?? new Response("gone", { status: 404 })) as typeof fetch;
});
afterEach(() => {
  errors.mockRestore();
  logs.mockRestore();
  globalThis.fetch = realFetch;
});

describe("refreshCatalog", () => {
  test("stores new files before the catalog, then does nothing on the next run", async () => {
    const items = [entry("one"), entry("two")];
    upstream(items);
    await refreshCatalog(env, 0);
    expect(r2.puts).toEqual([items[0].file!, items[1].file!, "catalog.json"]);
    expect(r2.catalog()).toEqual(items);
    await refreshCatalog(env, 0);
    expect(r2.puts).toHaveLength(3);
  });

  test("an update keeps the old file", async () => {
    const before = entry("one");
    upstream([before]);
    await refreshCatalog(env);
    upstream([entry("one", "v2")]);
    await refreshCatalog(env);
    expect(r2.catalog()[0].release.version).toBe("v2");
    expect(r2.objects.has(before.file!)).toBe(true);
  });

  test("a payload that can't be stored keeps its previous entry while others update", async () => {
    const [one, two] = [entry("one"), entry("two")];
    upstream([one, two]);
    await refreshCatalog(env);

    const bad = entry("one", "v2");
    const cases: [string, () => Response][] = [
      ["down", () => new Response("no", { status: 503 })],
      ["tampered", () => new Response("\x7fELF".padEnd(500, "x"))],
      ["not ELF", () => new Response(new Uint8Array(500))],
      ["too short", () => new Response("\x7fELF")],
    ];
    for (const [i, [name, response]] of cases.entries()) {
      served.set(bad.release.url, response);
      upstream([bad, entry("two", `v${i + 2}`)]);
      await refreshCatalog(env);
      expect({ name, versions: r2.catalog().map((item) => item.release.version) }).toEqual({ name, versions: ["v1", `v${i + 2}`] });
      expect(r2.objects.has(bad.file!)).toBe(false);
    }
  });

  test("leaves out a new payload that can't be stored", async () => {
    const lost = entry("lost");
    served.delete(lost.release.url);
    upstream([lost, entry("two")]);
    await refreshCatalog(env);
    expect(r2.catalog().map((item) => item.id)).toEqual(["two"]);
  });

  test("keeps everything when the catalog can't be fetched or isn't valid", async () => {
    const good = entry("one");
    upstream([good]);
    await refreshCatalog(env);
    const before = r2.objects.get("catalog.json");

    const evil = entry("one", "v2");
    const malformed: unknown[] = [
      {}, [], [null], [{ id: "one" }], [good, good],
      [{ ...evil, release: null }],
      [{ ...evil, release: { ...evil.release, url: "https://evil.test/one.elf" } }],
      [{ ...evil, release: { ...evil.release, size: 300 * 1024 * 1024 } }],
      [{ ...evil, file: "saver.elf" }],
      [{ ...evil, license: null }],
      [{ ...evil, fallback: { ...evil.release, file: evil.file } }],
      [{ ...evil, firmware: [null] }],
    ];
    for (const catalog of malformed) {
      upstream(catalog);
      await expect(refreshCatalog(env)).rejects.toThrow("invalid catalog");
    }
    for (const response of [() => new Response("no", { status: 500 }), () => new Response("[{")]) {
      served.set(CATALOG_URL, response);
      await expect(refreshCatalog(env)).rejects.toThrow();
    }
    expect(r2.objects.get("catalog.json")).toBe(before!);
    expect(r2.objects.size).toBe(2);
  });

  test("removes up to three payloads at once and refuses more", async () => {
    const items = ["a", "b", "c", "d", "e"].map((id) => entry(id));
    upstream(items);
    await refreshCatalog(env);
    upstream(items.slice(0, 1));
    await expect(refreshCatalog(env)).rejects.toThrow("refusing to remove 4");
    expect(r2.catalog()).toHaveLength(5);
    upstream(items.slice(0, 2));
    await refreshCatalog(env);
    expect(r2.catalog()).toHaveLength(2);
    expect(r2.objects.has(items[4].file!)).toBe(true);
  });

  test("checks removals against the deployed catalog before the first refresh", async () => {
    const items = ["a", "b", "c", "d", "e"].map((id) => entry(id));
    env.ASSETS = { fetch: async () => Response.json(items) };
    upstream(items.slice(0, 1));
    await expect(refreshCatalog(env)).rejects.toThrow("refusing to remove");
  });

  test("limits downloads per run and gets to the rest later", async () => {
    const items = Array.from({ length: MAX_DOWNLOADS + 2 }, (_, i) => entry(`p${i}`));
    upstream(items);
    await refreshCatalog(env);
    expect(r2.catalog()).toHaveLength(MAX_DOWNLOADS);
    await refreshCatalog(env);
    expect(r2.catalog()).toEqual(items);
  });

  test("failing downloads don't keep later payloads from their turn", async () => {
    const items = Array.from({ length: MAX_DOWNLOADS + 1 }, (_, i) => entry(`p${i}`));
    for (const item of items.slice(0, MAX_DOWNLOADS)) served.delete(item.release.url);
    upstream(items);
    await expect(refreshCatalog(env, 0)).rejects.toThrow("no payload could be published");
    await refreshCatalog(env, 15 * 60_000);
    expect(r2.catalog().map((item) => item.id)).toEqual([`p${MAX_DOWNLOADS}`]);
  });

  test("a fallback that is gone doesn't hold back the current version", async () => {
    const old = release("one", "v1");
    const item = entry("one", "v2", { fallback: { ...old, file: fileOf("one", old) } });
    served.delete(old.url);
    upstream([item]);
    await refreshCatalog(env);
    const { fallback: _, ...without } = item;
    expect(r2.catalog()).toEqual([without]);
    release("one", "v1");
    await refreshCatalog(env);
    expect(r2.catalog()).toEqual([item]);
    expect(r2.objects.has(item.fallback!.file!)).toBe(true);
  });
});

describe("readers", () => {
  const request = new Request("https://portal.test/catalog.json");

  test("/catalog.json comes from R2, and from the deployed copy when R2 has none or fails", async () => {
    env.ASSETS = { fetch: async () => Response.json(["deployed"]) };
    expect(await (await serveCatalog(request, env)).json()).toEqual(["deployed"]);
    await r2.put("catalog.json", '["live"]');
    const response = await serveCatalog(request, env);
    expect(await response.json()).toEqual(["live"]);
    expect(response.headers.get("cache-control")).toBe("public, max-age=60");
    const broken = { ...env, PAYLOADS: { get: async () => { throw new Error("R2 is down"); } } };
    expect(await (await serveCatalog(request, broken)).json()).toEqual(["deployed"]);
  });

  test("votes and metrics accept the current and fallback versions from R2, and nothing else", async () => {
    const old = release("one", "v1");
    await r2.put("catalog.json", JSON.stringify([entry("one", "v3", { fallback: { ...old, file: fileOf("one", old) } })]));
    const full = { ...env, MIN_NETWORKS: "1", VOTE_SECRET: "test" };
    const post = (path: string, value: unknown) => {
      const body = JSON.stringify(value);
      const headers = { origin: "https://portal.test", "content-type": "application/json", "content-length": String(body.length), "cf-connecting-ip": "203.0.113.7" };
      return new Request(`https://portal.test${path}`, { method: "POST", headers, body });
    };
    for (const [version, ok] of [["v3", true], ["v1", true], ["v2", false]] as const) {
      const vote = await handleReports(post("/api/reports", { payload: "one", version, firmware: "14.00", result: "works" }), full);
      expect(vote.status).toBe(ok ? 200 : 400);
      const metric = await handleMetrics(post("/api/metrics", { event: "run", firmware: "14.00", payload: `one@${version}`, outcome: "finished" }), full);
      expect(metric.status).toBe(ok ? 204 : 400);
    }
    block(release("one", "v3").sha256);
    const refused = await handleReports(post("/api/reports", { payload: "one", version: "v3", firmware: "14.00", result: "works" }), full);
    expect(refused.status).toBe(400);
  });
});

describe("blocked files", () => {
  const get = (path: string) => worker.fetch(new Request(`https://portal.test${path}`), { ...env, MIN_NETWORKS: "1" });
  const listed = async () => (await (await get("/catalog.json")).json()) as CatalogEntry[];

  test("a blocked newest version gives way to the one before it, and both stop when both are blocked", async () => {
    const old = release("one", "v1");
    const item = entry("one", "v2", { fallback: { ...old, file: fileOf("one", old) } });
    const other = entry("two");
    upstream([item, other]);
    await refreshCatalog(env);

    block(item.release.sha256);
    const [first] = await listed();
    expect(first.release).toEqual(old);
    expect(first.file).toBe(fileOf("one", old));
    expect(first.fallback).toBeUndefined();
    expect((await get(`/p/${item.file}`)).status).toBe(410);
    expect((await get(`/p/${first.file}`)).status).toBe(200);

    block(old.sha256);
    expect(await listed()).toEqual([other]);
    // The next refresh from GitHub must not bring it back.
    await refreshCatalog(env);
    expect(await listed()).toEqual([other]);
    db.exec("DELETE FROM blocked_files");
    expect(await listed()).toEqual([item, other]);
    expect((await get(`/p/${item.file}`)).status).toBe(200);
  });

  test("a blocked older version is no longer offered", async () => {
    const old = release("one", "v1");
    const { fallback, ...current } = entry("one", "v2", { fallback: { ...old, file: fileOf("one", old) } });
    await r2.put("catalog.json", JSON.stringify([{ ...current, fallback }]));
    block(old.sha256);
    expect(await listed()).toEqual([current]);
  });

  test("the catalog is withheld when the block list can't be read", async () => {
    await r2.put("catalog.json", JSON.stringify([entry("one")]));
    db.exec("DROP TABLE blocked_files");
    expect((await get("/catalog.json")).status).toBe(503);
  });
});
