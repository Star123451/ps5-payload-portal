import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { countCache, handleReports, type D1Database, type D1PreparedStatement, type ReportsEnv } from "./reports";

const CATALOG = [
  { id: "aniketoshen", release: { version: "v2.1.2" } },
  { id: "ftpsrv", release: { version: "1.0.0" } },
];
const HOST = "portal.test";
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

// Minimal D1 over bun:sqlite. Batch runs in one transaction like D1. `d1Yields` makes each call
// yield to the microtask queue that many times, so concurrent requests interleave at D1 boundaries
// without any timer.
let d1Yields = 0;
async function d1Delay(): Promise<void> {
  for (let i = 0; i < d1Yields; i++) await Promise.resolve();
}

class SqliteStmt implements D1PreparedStatement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly args: unknown[] = [],
  ) {}
  bind(...args: unknown[]): D1PreparedStatement {
    return new SqliteStmt(this.db, this.sql, args);
  }
  async first<T>(): Promise<T | null> {
    await d1Delay();
    return (this.db.query(this.sql).get(...(this.args as never[])) as T | null) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
    await d1Delay();
    return { results: this.db.query(this.sql).all(...(this.args as never[])) as T[] };
  }
  run(): { meta: { changes: number } } {
    const { changes } = this.db.query(this.sql).run(...(this.args as never[]));
    return { meta: { changes } };
  }
}

function sqliteD1(db: Database): D1Database {
  return {
    prepare: (sql) => new SqliteStmt(db, sql),
    async batch(statements) {
      await d1Delay();
      const runs = statements.map((s) => {
        if (!(s instanceof SqliteStmt)) throw new Error("sqliteD1 batch got a foreign statement");
        return s;
      });
      const tx = db.transaction(() => runs.map((s) => s.run()));
      return tx();
    },
  };
}

let db: Database;
let env: ReportsEnv;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(SCHEMA);
  env = {
    DB: sqliteD1(db),
    PAYLOADS: { get: async () => null },
    ASSETS: { fetch: async () => Response.json(CATALOG) },
    MIN_NETWORKS: "1",
    VOTE_SECRET: "test-secret",
  };
  countCache.clock = () => Date.now();
  countCache.entry = null;
  countCache.pending = null;
});

interface PostOpts {
  ip?: string;
  origin?: string | null;
  asn?: number;
  secret?: boolean;
  scheme?: "http" | "https";
  rawBody?: string;
}

function vote(payload: string, version: string, firmware: string, result: "works" | "broken" | null) {
  return { payload, version, firmware, result };
}

async function post(body: unknown, opts: PostOpts = {}): Promise<Response> {
  const scheme = opts.scheme ?? "https";
  const text = opts.rawBody ?? JSON.stringify(body);
  const headers = new Headers({
    "content-type": "application/json",
    "content-length": String(new TextEncoder().encode(text).byteLength),
    "cf-connecting-ip": opts.ip ?? "203.0.113.10",
  });
  const origin = opts.origin === undefined ? `${scheme}://${HOST}` : opts.origin;
  if (origin !== null) headers.set("origin", origin);
  const request = new Request(`${scheme}://${HOST}/api/reports`, { method: "POST", headers, body: text });
  Object.defineProperty(request, "cf", { value: { asn: opts.asn ?? 64500 } });
  return handleReports(request, env);
}

async function counts(): Promise<Record<string, Record<string, { works: number; broken: number }>>> {
  return (await handleReports(new Request(`https://${HOST}/api/reports`), env)).json();
}

describe("votes", () => {
  test("a vote is counted, changed, and withdrawn", async () => {
    expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"))).status).toBe(200);
    expect(await counts()).toEqual({ "aniketoshen@v2.1.2": { "14.00": { works: 1, broken: 0 } } });

    await post(vote("aniketoshen", "v2.1.2", "14.00", "broken"), { ip: "203.0.113.10" });
    expect(await counts()).toEqual({ "aniketoshen@v2.1.2": { "14.00": { works: 0, broken: 1 } } });

    await post(vote("aniketoshen", "v2.1.2", "14.00", null));
    expect(await counts()).toEqual({});
  });

  test("the same vote twice from one network is counted once", async () => {
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"));
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"));
    expect(await counts()).toEqual({ "aniketoshen@v2.1.2": { "14.00": { works: 1, broken: 0 } } });
  });

  test("addresses in the same IPv6 /64 are one network", async () => {
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "2001:db8:1:1::1" });
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "2001:db8:1:1::2" });
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 1, broken: 0 });
  });

  test("wide ranges are capped at three votes per payload and firmware, IPv4 /24", async () => {
    for (let i = 1; i <= 5; i++) {
      await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: `203.0.113.${i}` });
    }
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 3, broken: 0 });
  });

  test("wide ranges are capped at three votes per payload and firmware, IPv6 /48", async () => {
    for (let i = 1; i <= 5; i++) {
      await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: `2001:db8:1:${i}::1` });
    }
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 3, broken: 0 });
  });

  test("counts are served from cache for 60 seconds, then refreshed", async () => {
    let now = 1_000_000;
    countCache.clock = () => now;
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "198.51.100.1" });
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 1, broken: 0 });

    // A write that bypasses handleReports can't invalidate the cache, so the stale copy must hold until the TTL passes.
    db.exec(`INSERT INTO votes (network, wide_range, payload, firmware, result, updated_at)
      VALUES ('x', 'y', 'aniketoshen@v2.1.2', '14.00', 'works', 0)`);
    now += 59_000;
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 1, broken: 0 });
    now += 2_000;
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 2, broken: 0 });
  });

  test("concurrent GETs on a cold cache run one count query", async () => {
    let queries = 0;
    const base = sqliteD1(db);
    env.DB = { ...base, prepare: (sql) => (queries++, base.prepare(sql)) };
    const results = await Promise.all([counts(), counts(), counts()]);
    expect(queries).toBe(1);
    expect(results[0]).toEqual({});
    expect(results[2]).toEqual({});
  });

  test("a non-integer or non-positive MIN_NETWORKS falls back to 5", async () => {
    for (const bad of ["abc", "0", "-1", "1.5"]) {
      countCache.entry = null;
      env.MIN_NETWORKS = bad;
      await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "198.51.100.9" });
      expect(await counts()).toEqual({});
    }
  });

  test("a throwing D1 returns 503 for GET and POST, with no stack trace in the body", async () => {
    const boom = (): never => {
      throw new Error("D1_ERROR: database is locked");
    };
    env.DB = { prepare: boom, batch: boom };
    const get = await handleReports(new Request(`https://${HOST}/api/reports`), env);
    expect(get.status).toBe(503);
    expect(get.headers.get("retry-after")).toBe("30");
    expect(await get.text()).not.toContain("D1_ERROR");

    const put = await post(vote("aniketoshen", "v2.1.2", "14.00", "works"));
    expect(put.status).toBe(503);
    expect(put.headers.get("retry-after")).toBe("30");
  });

  test("results are hidden below MIN_NETWORKS", async () => {
    env.MIN_NETWORKS = "5";
    for (let i = 1; i <= 4; i++) {
      await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: `198.51.${i}.1` });
    }
    expect(await counts()).toEqual({});
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "198.51.5.1" });
    expect((await counts())["aniketoshen@v2.1.2"]["14.00"]).toEqual({ works: 5, broken: 0 });
  });

  test("31st vote from one network within an hour is refused", async () => {
    for (let i = 0; i < 30; i++) {
      const firmware = `1.${String(i).padStart(2, "0")}`;
      expect((await post(vote("aniketoshen", "v2.1.2", firmware, "works"))).status).toBe(200);
    }
    const refused = await post(vote("aniketoshen", "v2.1.2", "1.30", "works"));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("3600");
  });

  test("21st new vote per payload, firmware and ASN within an hour is refused, other ASNs are not", async () => {
    for (let i = 1; i <= 20; i++) {
      expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: `203.0.113.${i}`, asn: 64500 })).status).toBe(200);
    }
    expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "203.0.113.21", asn: 64500 })).status).toBe(429);
    expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "203.0.113.22", asn: 64501 })).status).toBe(200);
  });

  test("concurrent new votes from one ASN cannot exceed the per-ASN cap", async () => {
    d1Yields = 3;
    try {
      const results = await Promise.all(
        Array.from({ length: 60 }, (_, i) =>
          post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: `198.51.${i}.10`, asn: 64500 }),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(20);
      expect(statuses.filter((s) => s === 429)).toHaveLength(40);
    } finally {
      d1Yields = 0;
    }
  });

  test("concurrent votes from one network cannot exceed the per-network cap", async () => {
    d1Yields = 3;
    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          post(vote("aniketoshen", "v2.1.2", `1.${String(i).padStart(2, "0")}`, "works"), {
            ip: "203.0.113.10",
            asn: 64600 + i,
          }),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(30);
      expect(statuses.filter((s) => s === 429)).toHaveLength(10);
    } finally {
      d1Yields = 0;
    }
  });

  test("unknown payload or version is refused", async () => {
    expect((await post(vote("nope", "v2.1.2", "14.00", "works"))).status).toBe(400);
    expect((await post(vote("aniketoshen", "v9", "14.00", "works"))).status).toBe(400);
  });

  test("malformed body and firmware 14.0 are refused", async () => {
    expect((await post(null, { rawBody: "{not json" })).status).toBe(400);
    expect((await post(vote("aniketoshen", "v2.1.2", "14.0", "works"))).status).toBe(400);
  });

  test("cross-site and missing Origin are refused", async () => {
    expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { origin: "https://evil.test" })).status).toBe(403);
    expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { origin: null })).status).toBe(403);
  });

  test("http and https are both accepted with no HSTS or CORS headers", async () => {
    for (const scheme of ["http", "https"] as const) {
      const res = await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { scheme, ip: `192.0.2.${scheme === "http" ? 1 : 2}` });
      expect(res.status).toBe(200);
      expect(res.headers.get("strict-transport-security")).toBeNull();
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });

  test("missing VOTE_SECRET refuses votes and stores nothing", async () => {
    env.VOTE_SECRET = undefined;
    expect((await post(vote("aniketoshen", "v2.1.2", "14.00", "works"))).status).toBe(503);
    expect(db.query("SELECT COUNT(*) AS n FROM votes").get()).toEqual({ n: 0 });
  });

  test("no raw address is stored", async () => {
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "203.0.113.10" });
    await post(vote("aniketoshen", "v2.1.2", "14.00", "works"), { ip: "2001:db8:1:1::1" });
    const dump = JSON.stringify([
      db.query("SELECT * FROM votes").all(),
      db.query("SELECT * FROM vote_events").all(),
    ]);
    expect(dump).not.toContain("203.0.113");
    expect(dump).not.toContain("2001:db8");
  });
});
