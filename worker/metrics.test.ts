import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_NEW_ROWS_PER_DAY,
  handleMetrics,
  normalize,
  record,
  validate,
  type MetricRow,
  type MetricsEnv,
} from "./metrics";
import type { D1Database, D1PreparedStatement } from "./reports";

const CATALOG_JSON = [
  { id: "aniketoshen", release: { version: "v2.1.2" } },
  { id: "ftpsrv", release: { version: "1.0.0" } },
];
const CATALOG = {
  keys: new Set(["aniketoshen@v2.1.2", "ftpsrv@1.0.0"]),
  ids: new Set(["aniketoshen", "ftpsrv"]),
};
const HOST = "portal.test";
const NOW = Date.parse("2026-03-10T12:00:00Z");
const DAY_MS = 86_400_000;
const SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");

// Minimal D1 over bun:sqlite, same shape as the reports tests.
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
    return (this.db.query(this.sql).get(...(this.args as never[])) as T | null) ?? null;
  }
  async all<T>(): Promise<{ results: T[] }> {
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
    async batch() {
      throw new Error("metrics does not batch");
    },
  };
}

let db: Database;
let env: MetricsEnv;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec(SCHEMA);
  env = {
    DB: sqliteD1(db),
    PAYLOADS: { get: async () => null },
    ASSETS: { fetch: async () => Response.json(CATALOG_JSON) },
  };
});

// Visits carry device and screen; every other event carries neither.
function row(over: Partial<MetricRow>): MetricRow {
  const visit = (over.event ?? "visit") === "visit";
  return {
    event: "visit",
    device: visit ? "console" : "",
    firmware: "9.60",
    payload: "",
    outcome: "ready",
    screen: visit ? "1540x700" : "",
    ...over,
  };
}

const VALID_RUN = { event: "run", device: "", firmware: "9.60", payload: "ftpsrv@1.0.0", outcome: "finished", screen: "" };

function request(body: unknown, opts: { origin?: string | null; type?: string | null; length?: string | null; headers?: Record<string, string> } = {}): Request {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const headers: Record<string, string> = { ...opts.headers };
  const origin = opts.origin === undefined ? `https://${HOST}` : opts.origin;
  if (origin !== null) headers.origin = origin;
  const type = opts.type === undefined ? "application/json" : opts.type;
  if (type !== null) headers["content-type"] = type;
  const length = opts.length === undefined ? String(new TextEncoder().encode(text).byteLength) : opts.length;
  if (length !== null) headers["content-length"] = length;
  return new Request(`https://${HOST}/api/metrics`, { method: "POST", headers, body: text });
}

describe("normalize", () => {
  test("accepts a known shape and fills missing fields with empty strings", () => {
    expect(normalize({ event: "visit", device: "console" })).toEqual({
      event: "visit",
      device: "console",
      firmware: "",
      payload: "",
      outcome: "",
      screen: "",
    });
  });

  test("refuses unknown keys so nothing extra can be stored", () => {
    expect(normalize({ event: "visit", ip: "203.0.113.9" })).toBeNull();
  });

  test("refuses non-string values, arrays and non-objects", () => {
    expect(normalize({ event: 5 })).toBeNull();
    expect(normalize(["visit"])).toBeNull();
    expect(normalize("visit")).toBeNull();
    expect(normalize(null)).toBeNull();
  });
});

describe("validate", () => {
  const catalog = CATALOG;

  test("accepts a console visit with a loader state and screen bucket", () => {
    expect(validate(row({}), catalog)).toBe(true);
    expect(validate(row({ device: "remote", outcome: "not-set", screen: "" }), catalog)).toBe(true);
  });

  test("refuses a visit with an unknown device, loader state or malformed screen", () => {
    expect(validate(row({ device: "tv" }), catalog)).toBe(false);
    expect(validate(row({ outcome: "maybe" }), catalog)).toBe(false);
    for (const screen of ["1540x700;drop", "1541x700", "1540x710", "0x0", "0020x700", "15400x700"]) expect(validate(row({ screen }), catalog)).toBe(false);
    for (const screen of ["1540x700", "100x80", "3840x2160"]) expect(validate(row({ screen }), catalog)).toBe(true);
  });

  test("refuses a visit that carries a payload", () => {
    expect(validate(row({ payload: "ftpsrv@1.0.0" }), catalog)).toBe(false);
  });

  test("refuses an unknown event name, including inherited object keys", () => {
    expect(validate(row({ event: "guide" }), catalog)).toBe(false);
    expect(validate(row({ event: "constructor" }), catalog)).toBe(false);
    expect(validate(row({ event: "__proto__" }), catalog)).toBe(false);
  });

  test("refuses a malformed firmware but allows an empty one", () => {
    expect(validate(row({ firmware: "9.6" }), catalog)).toBe(false);
    expect(validate(row({ firmware: "9.60 " }), catalog)).toBe(false);
    expect(validate(row({ firmware: "" }), catalog)).toBe(true);
  });

  test("requires a payload from the catalog for payload events", () => {
    expect(validate(row({ event: "run", device: "", screen: "", payload: "ftpsrv@1.0.0", outcome: "finished" }), catalog)).toBe(true);
    expect(validate(row({ event: "run", device: "", screen: "", payload: "evil@9.9", outcome: "finished" }), catalog)).toBe(false);
  });

  test("refuses device or screen on non-visit events", () => {
    expect(validate(row({ ...VALID_RUN, device: "console" }), catalog)).toBe(false);
    expect(validate(row({ ...VALID_RUN, screen: "1540x700" }), catalog)).toBe(false);
  });

  test("accepts run outcomes finished, running, silent or a known failure reason", () => {
    for (const outcome of ["finished", "running", "silent", "failed:hash-mismatch"]) {
      expect(validate(row({ ...VALID_RUN, outcome }), catalog)).toBe(true);
    }
    expect(validate(row({ ...VALID_RUN, outcome: "failed:exploded" }), catalog)).toBe(false);
    expect(validate(row({ ...VALID_RUN, outcome: "failed:constructor" }), catalog)).toBe(false);
  });

  test("refuses run-only outcomes on save events", () => {
    const save = { ...VALID_RUN, event: "save" };
    expect(validate(row({ ...save, outcome: "finished" }), catalog)).toBe(true);
    expect(validate(row({ ...save, outcome: "running" }), catalog)).toBe(false);
    expect(validate(row({ ...save, outcome: "silent" }), catalog)).toBe(false);
  });

  test("left is an outcome of operations only", () => {
    for (const event of ["run", "run-saved", "save", "remove"]) expect(validate(row({ ...VALID_RUN, event, outcome: "left" }), catalog)).toBe(true);
    for (const event of ["add-icon", "remove-icon"]) expect(validate(row({ event, outcome: "left" }), catalog)).toBe(true);
    expect(validate(row({ ...VALID_RUN, event: "web-page", outcome: "left" }), catalog)).toBe(false);
    expect(validate(row({ outcome: "left" }), catalog)).toBe(false);
  });

  test("web-page accepts only ready or no-answer", () => {
    const web = { ...VALID_RUN, event: "web-page" };
    expect(validate(row({ ...web, outcome: "ready" }), catalog)).toBe(true);
    expect(validate(row({ ...web, outcome: "no-answer" }), catalog)).toBe(true);
    expect(validate(row({ ...web, outcome: "finished" }), catalog)).toBe(false);
  });
});

describe("payload versions", () => {
  test("save and run need an exact catalog key", () => {
    expect(validate(row({ event: "save", payload: "aniketoshen@v2.1.2", outcome: "finished" }), CATALOG)).toBe(true);
    expect(validate(row({ event: "save", payload: "aniketoshen@v2.0.0", outcome: "finished" }), CATALOG)).toBe(false);
    expect(validate(row({ event: "run", payload: "aniketoshen@v2.0.0", outcome: "finished" }), CATALOG)).toBe(false);
  });

  test("save and remove without a payload are refused", () => {
    expect(validate(row({ event: "save", payload: "", outcome: "finished" }), CATALOG)).toBe(false);
    expect(validate(row({ event: "remove", payload: "", outcome: "finished" }), CATALOG)).toBe(false);
  });

  test("icon events carry no payload", () => {
    for (const event of ["add-icon", "remove-icon"]) {
      expect(validate(row({ event, outcome: "finished" }), CATALOG)).toBe(true);
      expect(validate(row({ event, outcome: "failed:busy" }), CATALOG)).toBe(true);
      expect(validate(row({ event, outcome: "running" }), CATALOG)).toBe(false);
      expect(validate(row({ event, outcome: "finished", payload: "ftpsrv@1.0.0" }), CATALOG)).toBe(false);
    }
  });

  test("remove, run-saved and web-page accept an old version of a known id", () => {
    expect(validate(row({ event: "web-page", payload: "ftpsrv@release_2024.1", outcome: "ready" }), CATALOG)).toBe(true);
    expect(validate(row({ event: "remove", payload: "aniketoshen@v1.0.0", outcome: "finished" }), CATALOG)).toBe(true);
    expect(validate(row({ event: "run-saved", payload: "ftpsrv@0.9.1", outcome: "finished" }), CATALOG)).toBe(true);
  });

  test("an unknown id or a malformed version is refused even for remove", () => {
    expect(validate(row({ event: "remove", payload: "nobody@v1.0.0", outcome: "finished" }), CATALOG)).toBe(false);
    expect(validate(row({ event: "remove", payload: "ftpsrv@../x", outcome: "finished" }), CATALOG)).toBe(false);
    expect(validate(row({ event: "run-saved", payload: "ftpsrv@", outcome: "finished" }), CATALOG)).toBe(false);
  });

  test("save never accepts an old version", () => {
    expect(validate(row({ event: "save", payload: "ftpsrv@0.9.1", outcome: "finished" }), CATALOG)).toBe(false);
  });
});

describe("record", () => {
  function allRows(): Record<string, unknown>[] {
    return db.query("SELECT * FROM metrics").all() as Record<string, unknown>[];
  }
  const db1 = (): D1Database => sqliteD1(db);

  test("a repeated schema apply keeps the counts", async () => {
    await record(db1(), row({}), NOW);
    db.exec(SCHEMA);
    expect(allRows()).toHaveLength(1);
  });

  test("counts repeats of the same combination into one row", async () => {
    await record(db1(), row({}), NOW);
    await record(db1(), row({}), NOW);
    await record(db1(), row({}), NOW);
    expect(allRows()).toHaveLength(1);
    expect(allRows()[0].n).toBe(3);
  });

  test("keeps different combinations as separate rows", async () => {
    await record(db1(), row({ firmware: "9.60" }), NOW);
    await record(db1(), row({ firmware: "10.00" }), NOW);
    expect(allRows()).toHaveLength(2);
  });

  test("keys rows by UTC day", async () => {
    await record(db1(), row({}), NOW);
    await record(db1(), row({}), NOW + DAY_MS);
    expect(allRows().map((r) => r.day)).toEqual(["2026-03-10", "2026-03-11"]);
  });

  test("prunes days older than the retention window on write", async () => {
    await record(db1(), row({ firmware: "9.60" }), NOW);
    await record(db1(), row({ firmware: "10.00" }), NOW + 401 * DAY_MS);
    expect(allRows().map((r) => r.firmware)).toEqual(["10.00"]);
  });

  test("keeps a day that is exactly at the retention edge", async () => {
    await record(db1(), row({ firmware: "9.60" }), NOW);
    await record(db1(), row({ firmware: "10.00" }), NOW + 400 * DAY_MS);
    expect(allRows().map((r) => r.firmware).sort()).toEqual(["10.00", "9.60"]);
  });

  test("refuses new rows past the daily cap but still counts existing ones", async () => {
    for (let i = 0; i < MAX_NEW_ROWS_PER_DAY; i++) {
      expect(await record(db1(), row({ outcome: `o${i}`, screen: "" }), NOW)).toBe(true);
    }
    expect(await record(db1(), row({ outcome: "overflow", screen: "" }), NOW)).toBe(false);
    expect(await record(db1(), row({ outcome: "o0", screen: "" }), NOW)).toBe(true);
    expect(db.query("SELECT n FROM metrics WHERE outcome = 'o0'").get()).toEqual({ n: 2 });
    expect(db.query("SELECT COUNT(*) AS c FROM metrics WHERE outcome = 'overflow'").get()).toEqual({ c: 0 });
  });
});

describe("handleMetrics", () => {
  test("answers 429 once the day's rows are used up", async () => {
    const insert = db.query("INSERT INTO metrics (day, event, outcome, n) VALUES ('2026-03-10', 'visit', ?, 1)");
    db.transaction(() => {
      for (let i = 0; i < MAX_NEW_ROWS_PER_DAY; i++) insert.run(`o${i}`);
    })();
    expect((await handleMetrics(request(VALID_RUN), env, NOW)).status).toBe(429);
    expect((await handleMetrics(request(VALID_RUN), env, NOW + DAY_MS)).status).toBe(204);
  });

  test("a missing table is an error answer, not an exception", async () => {
    env = { ...env, DB: sqliteD1(new Database(":memory:")) };
    expect((await handleMetrics(request(VALID_RUN), env, NOW)).status).toBe(503);
  });

  test("accepts http and https origins of its own host", async () => {
    for (const origin of [`http://${HOST}`, `https://${HOST}`]) expect((await handleMetrics(request(VALID_RUN, { origin }), env, NOW)).status).toBe(204);
    expect((await handleMetrics(request(VALID_RUN, { origin: "null" }), env, NOW)).status).toBe(403);
  });

  test("accepts a valid visit with 204 and stores the counter", async () => {
    const res = await handleMetrics(request({ event: "visit", device: "console", firmware: "9.60", outcome: "ready", screen: "1540x700" }), env, NOW);
    expect(res.status).toBe(204);
    expect(db.query("SELECT event, device, firmware, outcome, screen, n FROM metrics").all()).toEqual([
      { event: "visit", device: "console", firmware: "9.60", outcome: "ready", screen: "1540x700", n: 1 },
    ]);
  });

  test("accepts a valid run for a catalogued payload", async () => {
    const res = await handleMetrics(request({ ...VALID_RUN }), env, NOW);
    expect(res.status).toBe(204);
  });

  test("returns 405 with Allow for non-POST", async () => {
    const res = await handleMetrics(new Request(`https://${HOST}/api/metrics`, { method: "GET" }), env, NOW);
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  test("returns 403 for a missing or foreign origin", async () => {
    expect((await handleMetrics(request({ event: "visit" }, { origin: null }), env, NOW)).status).toBe(403);
    expect((await handleMetrics(request({ event: "visit" }, { origin: "https://evil.test" }), env, NOW)).status).toBe(403);
  });

  test("returns 415 unless the content type is application/json", async () => {
    expect((await handleMetrics(request({ event: "visit" }, { type: "text/plain" }), env, NOW)).status).toBe(415);
    expect((await handleMetrics(request({ event: "visit" }, { type: null }), env, NOW)).status).toBe(415);
  });

  test("returns 411 when the content length is missing", async () => {
    expect((await handleMetrics(request({ event: "visit" }, { length: null }), env, NOW)).status).toBe(411);
  });

  test("returns 413 when the declared length is over the limit", async () => {
    expect((await handleMetrics(request({ event: "visit" }, { length: "1025" }), env, NOW)).status).toBe(413);
  });

  test("returns 413 when the real body is over the limit despite a small declared length", async () => {
    const big = JSON.stringify({ event: "visit", device: "console", outcome: "ready", firmware: "9.60", screen: "x".repeat(2000) });
    expect((await handleMetrics(request(big, { length: "10" }), env, NOW)).status).toBe(413);
  });

  test("returns 400 for malformed json", async () => {
    expect((await handleMetrics(request("{nope"), env, NOW)).status).toBe(400);
  });

  test("returns 400 for an unknown key, even with otherwise valid fields", async () => {
    expect((await handleMetrics(request({ event: "visit", device: "console", outcome: "ready", ip: "203.0.113.9" }), env, NOW)).status).toBe(400);
  });

  test("returns 400 for a payload not in the catalog", async () => {
    expect((await handleMetrics(request({ ...VALID_RUN, payload: "evil@9.9" }), env, NOW)).status).toBe(400);
  });

  test("returns 503 when the catalog cannot be loaded for a payload event", async () => {
    env = { ...env, ASSETS: { fetch: async () => new Response("no", { status: 500 }) } };
    const res = await handleMetrics(request({ ...VALID_RUN }), env, NOW);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
  });

  test("does not need the catalog for a visit", async () => {
    env = { ...env, ASSETS: { fetch: async () => new Response("no", { status: 500 }) } };
    const res = await handleMetrics(request({ event: "visit", device: "console", outcome: "ready" }), env, NOW);
    expect(res.status).toBe(204);
  });

  test("returns 429 with Retry-After when the rate limiter refuses", async () => {
    env = { ...env, METRICS_LIMITER: { limit: async () => ({ success: false }) } };
    const res = await handleMetrics(request({ event: "visit", device: "console", outcome: "ready" }), env, NOW);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  test("keys the rate limiter on the connecting IP only", async () => {
    const keys: string[] = [];
    env = { ...env, METRICS_LIMITER: { limit: async ({ key }) => (keys.push(key), { success: true }) } };
    await handleMetrics(request({ event: "visit", device: "console", outcome: "ready" }, { headers: { "cf-connecting-ip": "203.0.113.9" } }), env, NOW);
    expect(keys).toEqual(["203.0.113.9"]);
  });

  test("returns 503 when storage throws, without leaking the error", async () => {
    env = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("disk on fire 203.0.113.9");
        },
        batch: async () => [],
      },
    };
    const res = await handleMetrics(request({ event: "visit", device: "console", outcome: "ready" }), env, NOW);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("203.0.113.9");
  });

  test("stores nothing identifying, even when the request carries IP, user agent and cookie", async () => {
    const res = await handleMetrics(
      request(
        { event: "visit", device: "console", firmware: "9.60", outcome: "ready", screen: "1540x700" },
        {
          headers: {
            "cf-connecting-ip": "203.0.113.77",
            "user-agent": "UA-MARKER-7f3a",
            cookie: "sid=COOKIE-MARKER-9c1e",
            "x-forwarded-for": "198.51.100.42",
          },
        },
      ),
      env,
      NOW,
    );
    expect(res.status).toBe(204);
    const stored = JSON.stringify(db.query("SELECT * FROM metrics").all());
    for (const marker of ["203.0.113.77", "UA-MARKER", "COOKIE-MARKER", "198.51.100.42", "sid="]) {
      expect(stored).not.toContain(marker);
    }
  });

  test("the table has only the counter columns", () => {
    const columns = (db.query("PRAGMA table_info(metrics)").all() as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(["day", "event", "device", "firmware", "payload", "outcome", "screen", "n"]);
  });
});
