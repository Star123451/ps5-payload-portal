import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "bun:test";
import { type AdminDB, type AdminEnv, type AdminStatement, handle } from "./index";
import type { Access } from "./access";

const HOST = "portal-admin.test";
const ORIGIN = `https://${HOST}`;
const WORKER_SCHEMA = readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8");
const ADMIN_SCHEMA = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

// Minimal D1 over bun:sqlite; batch runs in one transaction like D1.
class SqliteStmt implements AdminStatement {
  constructor(
    private readonly db: Database,
    private readonly sql: string,
    private readonly args: unknown[] = [],
  ) {}
  bind(...args: unknown[]): AdminStatement {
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

function sqliteDB(db: Database): AdminDB {
  return {
    prepare: (sql) => new SqliteStmt(db, sql),
    async batch(statements) {
      const runs = statements.map((s) => {
        if (!(s instanceof SqliteStmt)) throw new Error("sqliteDB batch got a foreign statement");
        return s;
      });
      return db.transaction(() => runs.map((s) => s.run()))();
    },
  };
}

const TOKEN_OK = "good-token";
const EMAIL = "op@example.com";

// Fake Access: only TOKEN_OK verifies. Real JWT checks are covered in access.test.ts.
const fakeAccess: Access = {
  async verify(token) {
    return token === TOKEN_OK ? EMAIL : null;
  },
};

let raw: Database;
let live: string | null;
let env: AdminEnv;
let clock: number;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(WORKER_SCHEMA);
  raw.exec(ADMIN_SCHEMA);
  live = null;
  env = {
    DB: sqliteDB(raw),
    PAYLOADS: { get: async (key) => (key === "catalog.json" && live !== null ? { text: async () => live! } : null) },
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "aud-tag",
    MIN_NETWORKS: "5",
  };
  clock = 1_700_000_000_000;
});

function call(method: string, path: string, opts: { body?: URLSearchParams; origin?: string | null; token?: string | null } = {}) {
  const headers = new Headers();
  const token = opts.token === undefined ? TOKEN_OK : opts.token;
  if (token !== null) headers.set("Cf-Access-Jwt-Assertion", token);
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  if (origin !== null) headers.set("Origin", origin);
  let body: string | undefined;
  if (opts.body) {
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    body = opts.body.toString();
  }
  return handle(new Request(`${ORIGIN}${path}`, { method, headers, body }), env, { access: fakeAccess, now: () => clock });
}

function seedVote(network: string, payload: string, firmware: string, result: "works" | "broken", wide = "4/24:x") {
  raw
    .query("INSERT INTO votes (network, wide_range, payload, firmware, result, updated_at) VALUES (?, ?, ?, ?, ?, 0)")
    .run(network, wide, payload, firmware, result);
  raw
    .query("INSERT INTO vote_events (network, payload, firmware, asn, kind, created_at) VALUES (?, ?, ?, 1, 'new', 0)")
    .run(network, payload, firmware);
}

function count(sql: string): number {
  return (raw.query(sql).get() as { n: number }).n;
}

describe("blocking versions", () => {
  const version = (name: string, sha256: string) => ({ version: name, sha256, url: `https://github.com/a/tool/releases/download/${name}/tool.elf`, size: 1 });
  const post = (fields: Record<string, string>, opts = {}) => call("POST", "/action", { body: new URLSearchParams(fields), ...opts });
  const blocked = () => count("SELECT COUNT(*) AS n FROM blocked_files");
  beforeEach(() => {
    live = JSON.stringify([
      { id: "tool", release: version("v2", DIGEST_A), fallback: { ...version("v1", DIGEST_B), file: null } },
      { id: "solo", release: version("v9", DIGEST_C) },
    ]);
  });

  test("asks first and says what people will get instead", async () => {
    const page = await (await call("GET", "/")).text();
    for (const name of ["tool@v2", "tool@v1", "solo@v9"]) expect(page).toContain(name);
    expect(await (await post({ action: "block", sha256: DIGEST_A })).text()).toContain("People will get tool@v1 instead");
    expect(await (await post({ action: "block", sha256: DIGEST_C })).text()).toContain("disappears from the portal");
    expect(blocked()).toBe(0);
  });

  test("blocks, records who did it, and can be undone", async () => {
    expect((await post({ action: "block", sha256: DIGEST_A, confirm: "yes" })).status).toBe(200);
    expect(raw.query("SELECT * FROM blocked_files").all()).toEqual([{ sha256: DIGEST_A, payload: "tool@v2", created_at: clock }]);
    expect(await (await post({ action: "block", sha256: DIGEST_B })).text()).toContain("disappears from the portal");
    expect((await post({ action: "unblock", sha256: DIGEST_A, confirm: "yes" })).status).toBe(200);
    expect(blocked()).toBe(0);
    expect(raw.query("SELECT who, action, target FROM admin_audit ORDER BY id").all()).toEqual(
      ["block", "unblock"].map((action) => ({ who: EMAIL, action, target: `tool@v2 ${DIGEST_A}` })),
    );
  });

  test("refuses unknown files, bad input, other sites and visitors who aren't signed in", async () => {
    expect((await post({ action: "block", sha256: "d".repeat(64), confirm: "yes" })).status).toBe(400);
    expect((await post({ action: "block", sha256: "nope", confirm: "yes" })).status).toBe(400);
    expect((await post({ action: "block", sha256: DIGEST_A, confirm: "yes" }, { origin: "https://evil.test" })).status).toBe(403);
    expect((await post({ action: "block", sha256: DIGEST_A, confirm: "yes" }, { token: null })).status).toBe(401);
    live = null;
    expect((await post({ action: "block", sha256: DIGEST_A, confirm: "yes" })).status).toBe(503);
    expect(blocked()).toBe(0);
  });
});

describe("authorization", () => {
  test("missing token is 401 for the dashboard", async () => {
    const res = await call("GET", "/", { token: null });
    expect(res.status).toBe(401);
    expect(await res.text()).toBe("Unauthorized.");
  });

  test("bad token is 401 on unknown paths too", async () => {
    const res = await call("GET", "/nope", { token: "bad" });
    expect(res.status).toBe(401);
  });

  test("missing config is 503 and reads nothing", async () => {
    env = { ...env, ACCESS_AUD: "" };
    const res = await call("GET", "/");
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("Admin is not configured.");
  });

  test("forged email header is ignored", async () => {
    const headers = new Headers({ "Cf-Access-Authenticated-User-Email": "boss@example.com" });
    const res = await handle(new Request(`${ORIGIN}/`, { headers }), env, { access: fakeAccess, now: () => clock });
    expect(res.status).toBe(401);
  });
});

describe("dashboard", () => {
  test("renders totals, groups and audit with CSP and no-store", async () => {
    seedVote("n1", "ftpsrv@1.0.0", "7.55", "works");
    seedVote("n2", "ftpsrv@1.0.0", "7.55", "broken");
    const res = await call("GET", "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    const body = await res.text();
    expect(body).toContain("ftpsrv@1.0.0");
    expect(body).toContain("7.55");
  });

  test("unknown path is 404 for an authorized user", async () => {
    const res = await call("GET", "/missing");
    expect(res.status).toBe(404);
  });

  test("wrong method on / is 405", async () => {
    const res = await call("POST", "/");
    expect(res.status).toBe(405);
  });

  test("GET /action is 405", async () => {
    const res = await call("GET", "/action");
    expect(res.status).toBe(405);
  });
});

describe("same-origin", () => {
  test("cross-origin POST is 403 and deletes nothing", async () => {
    seedVote("n1", "ftpsrv@1.0.0", "7.55", "works");
    const body = new URLSearchParams({ action: "network", network: DIGEST_A, confirm: "yes" });
    const res = await call("POST", "/action", { body, origin: "https://evil.example" });
    expect(res.status).toBe(403);
    expect(count("SELECT COUNT(*) AS n FROM votes")).toBe(1);
  });

  test("missing Origin is 403", async () => {
    const body = new URLSearchParams({ action: "network", network: DIGEST_A, confirm: "yes" });
    const res = await call("POST", "/action", { body, origin: null });
    expect(res.status).toBe(403);
  });

  test("http origin is refused", async () => {
    const body = new URLSearchParams({ action: "network", network: DIGEST_A, confirm: "yes" });
    const res = await call("POST", "/action", { body, origin: `http://${HOST}` });
    expect(res.status).toBe(403);
  });
});

describe("delete by version", () => {
  test("first POST renders confirm and deletes nothing", async () => {
    seedVote("n1", "ftpsrv@1.0.0", "7.55", "works");
    const body = new URLSearchParams({ action: "version", payload: "ftpsrv@1.0.0", firmware: "7.55" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('name="confirm"');
    expect(count("SELECT COUNT(*) AS n FROM votes")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM admin_audit")).toBe(0);
  });

  test("confirm=yes deletes votes and events and writes one audit row", async () => {
    seedVote("n1", "ftpsrv@1.0.0", "7.55", "works");
    seedVote("n2", "ftpsrv@1.0.0", "7.55", "broken");
    seedVote("n3", "ftpsrv@1.0.0", "8.00", "works");
    const body = new URLSearchParams({ action: "version", payload: "ftpsrv@1.0.0", firmware: "7.55", confirm: "yes" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Removed 4 rows");
    expect(count("SELECT COUNT(*) AS n FROM votes")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM vote_events")).toBe(1);
    const audit = raw.query("SELECT who, action, target, rows_removed, created_at FROM admin_audit").all() as Record<string, unknown>[];
    expect(audit).toEqual([
      { who: EMAIL, action: "delete_version", target: "ftpsrv@1.0.0 7.55", rows_removed: 4, created_at: clock },
    ]);
  });

  test("invalid firmware is 400", async () => {
    const body = new URLSearchParams({ action: "version", payload: "ftpsrv@1.0.0", firmware: "7.5" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(400);
  });

  test("hostile payload is escaped in the confirm page", async () => {
    const body = new URLSearchParams({ action: "version", payload: "<img/src=x/onerror=1>@1", firmware: "7.55" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("<img/src=x");
    expect(text).toContain("&lt;img/src=x/onerror=1&gt;");
  });
});

describe("delete by network", () => {
  test("confirm=yes removes that network only", async () => {
    seedVote(DIGEST_A, "ftpsrv@1.0.0", "7.55", "works");
    seedVote(DIGEST_A, "ftpsrv@1.0.0", "8.00", "works");
    seedVote(DIGEST_B, "ftpsrv@1.0.0", "7.55", "works");
    const body = new URLSearchParams({ action: "network", network: DIGEST_A, confirm: "yes" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(200);
    expect(count("SELECT COUNT(*) AS n FROM votes")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM vote_events")).toBe(1);
    const row = raw.query("SELECT action, target, rows_removed FROM admin_audit").get() as Record<string, unknown>;
    expect(row).toEqual({ action: "delete_network", target: DIGEST_A, rows_removed: 4 });
  });

  test("non-digest network is 400", async () => {
    const body = new URLSearchParams({ action: "network", network: "not-hex", confirm: "yes" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(400);
  });
});

describe("delete by wide range", () => {
  test("removes every network in that wide range and its events", async () => {
    seedVote(DIGEST_A, "ftpsrv@1.0.0", "7.55", "works", DIGEST_C);
    seedVote(DIGEST_B, "ftpsrv@1.0.0", "7.55", "works", DIGEST_C);
    seedVote(DIGEST_C, "ftpsrv@1.0.0", "7.55", "works", "other");
    const body = new URLSearchParams({ action: "wide", wide: DIGEST_C, confirm: "yes" });
    const res = await call("POST", "/action", { body });
    expect(res.status).toBe(200);
    expect(count("SELECT COUNT(*) AS n FROM votes")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM vote_events")).toBe(1);
    const row = raw.query("SELECT rows_removed FROM admin_audit").get() as { rows_removed: number };
    expect(row.rows_removed).toBe(4);
  });
});

describe("audit and escaping", () => {
  test("audit rows show on the dashboard", async () => {
    seedVote(DIGEST_A, "ftpsrv@1.0.0", "7.55", "works");
    await call("POST", "/action", { body: new URLSearchParams({ action: "network", network: DIGEST_A, confirm: "yes" }) });
    const res = await call("GET", "/");
    const body = await res.text();
    expect(body).toContain(EMAIL);
    expect(body).toContain("delete_network");
  });

  test("malformed form body is 400", async () => {
    const headers = new Headers({ "Cf-Access-Jwt-Assertion": TOKEN_OK, Origin: ORIGIN, "Content-Type": "multipart/form-data" });
    const res = await handle(
      new Request(`${ORIGIN}/action`, { method: "POST", headers, body: "garbage" }),
      env,
      { access: fakeAccess, now: () => clock },
    );
    expect(res.status).toBe(400);
  });
});

describe("metrics", () => {
  const DAY_MS = 86_400_000;

  function seed(ago: number, event: string, fields: { firmware?: string; device?: string; payload?: string; outcome: string; n?: number }) {
    const day = new Date(clock - ago * DAY_MS).toISOString().slice(0, 10);
    raw
      .query("INSERT INTO metrics (day, event, device, firmware, payload, outcome, n) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(day, event, fields.device ?? "", fields.firmware ?? "9.60", fields.payload ?? "", fields.outcome, fields.n ?? 1);
  }

  /** The cells of each data row in the table under a heading. */
  function table(body: string, heading: string): string[][] {
    const [, after = ""] = body.split(`<h2>${heading}</h2>`);
    const section = after.split("<h2>")[0];
    return [...section.matchAll(/<tr>(<td.*?)<\/tr>/g)].map(([, row]) => [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) => cell.replace(/<[^>]+>/g, "")));
  }

  const page = async (path: string) => (await call("GET", path)).text();
  const USAGE = "Runs and saves by payload";

  test("the first table counts runs, saved copies, saves and deletes apart, busiest first", async () => {
    const payload = "ftpsrv@1.0.0";
    seed(0, "run", { payload, outcome: "finished", n: 3 });
    seed(0, "run", { payload, outcome: "running", n: 3 });
    seed(0, "run", { payload, outcome: "silent", n: 4 });
    seed(0, "run", { payload, outcome: "failed:busy", n: 2 });
    seed(0, "run-saved", { payload, outcome: "running", n: 5 });
    seed(0, "run-saved", { payload, outcome: "silent", n: 6 });
    seed(0, "run-saved", { payload, outcome: "failed:busy", n: 7 });
    seed(0, "save", { payload, outcome: "finished", n: 8 });
    seed(0, "save", { payload, outcome: "failed:hash-mismatch", n: 1 });
    seed(0, "remove", { payload, outcome: "finished", n: 9 });
    seed(0, "remove", { payload, outcome: "failed:busy", n: 1 });
    for (const [event, n] of [["run", 10], ["run-saved", 20], ["save", 2], ["remove", 3]] as const) seed(0, event, { payload, outcome: "left", n });
    seed(0, "run", { payload: "busy@2", outcome: "silent", n: 40 });
    seed(0, "run-saved", { payload: "saved@3", outcome: "running", n: 99 });
    const body = await page("/");
    expect(body.match(/<h2>(.*?)<\/h2>/)?.[1]).toBe(USAGE);
    expect(table(body, USAGE)).toEqual([
      ["busy@2", "40", "0", "40", "0", "–", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0"],
      [payload, "22", "6", "14", "2", "75%", "38", "5", "26", "7", "11", "8", "2", "1", "13", "9", "3", "1"],
      ["saved@3", "0", "0", "0", "0", "–", "99", "99", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0"],
    ]);
    expect(body).toContain("can be faked");
    expect(body).toContain("Unknown: no output or page left");
    expect(body).not.toContain("<script");
  });

  test("the success rate needs five attempts whose outcome is known", async () => {
    seed(0, "run", { payload: "four@1", outcome: "finished", n: 4 });
    seed(0, "run", { payload: "four@1", outcome: "silent", n: 50 });
    seed(0, "run", { payload: "five@1", outcome: "finished", n: 4 });
    seed(0, "run", { payload: "five@1", outcome: "failed:busy", n: 1 });
    expect(table(await page("/"), USAGE).map((row) => [row[0], row[5]])).toEqual([
      ["four@1", "–"],
      ["five@1", "80%"],
    ]);
  });

  test("periods cover today, 7 and 30 UTC days", async () => {
    for (const ago of [0, 6, 7, 29, 30]) seed(ago, "run", { payload: "ftpsrv@1.0.0", outcome: "finished" });
    const runs = async (path: string) => table(await page(path), USAGE)[0][1];
    expect(await runs("/")).toBe("1");
    expect(await runs("/?days=1")).toBe("1");
    expect(await runs("/?days=7")).toBe("2");
    expect(await runs("/?days=30")).toBe("4");
    expect(await runs("/?days=9999")).toBe("1");
    expect(await page("/?days=7")).toContain('<a href="/?days=30">30 days</a>');
  });

  test("a payload links to its numbers by firmware and its failure reasons", async () => {
    const payload = "ftpsrv@1.0.0";
    seed(3, "run", { payload, firmware: "9.60", outcome: "finished", n: 3 });
    seed(3, "run", { payload, firmware: "", outcome: "failed:loader-error", n: 3 });
    seed(3, "save", { payload, firmware: "9.60", outcome: "failed:hash-mismatch" });
    seed(3, "run", { payload: "other@1", firmware: "1.00", outcome: "failed:busy" });
    const link = (await page("/?days=7")).match(/<a href="([^"]*payload=[^"]*)">ftpsrv/)?.[1].replaceAll("&amp;", "&");
    expect(link).toBe("/?days=7&payload=ftpsrv%401.0.0");
    const body = await page(link!);
    expect(table(body, "By firmware").map((row) => row.slice(0, 5))).toEqual([
      ["9.60", "3", "3", "0", "0"],
      ["unknown", "3", "0", "0", "3"],
    ]);
    expect(table(body, "Failure reasons")).toEqual([
      ["Run", "unknown", "loader-error", "3"],
      ["Save", "9.60", "hash-mismatch", "1"],
    ]);
  });

  test("visits, web pages and icon work have their own tables", async () => {
    seed(0, "visit", { device: "console", outcome: "ready", n: 6 });
    seed(0, "visit", { device: "console", outcome: "failed", n: 2 });
    seed(0, "visit", { device: "remote", firmware: "", outcome: "not-set", n: 5 });
    seed(0, "web-page", { payload: "ftpsrv@1.0.0", outcome: "ready", n: 1 });
    seed(0, "web-page", { payload: "ftpsrv@1.0.0", outcome: "no-answer", n: 4 });
    seed(0, "add-icon", { outcome: "finished", n: 3 });
    seed(0, "add-icon", { outcome: "failed:helper-error" });
    seed(0, "add-icon", { outcome: "left", n: 2 });
    const body = await page("/");
    expect(table(body, "Visits by firmware and device")).toEqual([
      ["9.60", "console", "8", "6", "2", "0", "75%"],
      ["unknown", "remote", "5", "0", "0", "5", "–"],
    ]);
    expect(table(body, "Payload web pages")).toEqual([["ftpsrv@1.0.0", "9.60", "1", "4", "80%"]]);
    expect(table(body, "Home screen icon")).toEqual([["Add icon", "6", "3", "2", "1"]]);
  });

  test("stored and requested text is escaped", async () => {
    const payload = `<img/src=x>"&'@1`;
    seed(0, "run", { payload, firmware: "<b>", outcome: "failed:<i>" });
    seed(0, "visit", { firmware: "<b>", device: "<u>", outcome: "ready" });
    seed(0, "web-page", { payload, firmware: "<b>", outcome: "ready" });
    for (const path of ["/", `/?payload=${encodeURIComponent(payload)}`]) {
      const body = await page(path);
      expect(body).toContain("&lt;img/src=x&gt;");
      for (const tag of ["<img", "<b>", "<i>", "<u>"]) expect(body).not.toContain(tag);
    }
  });

  test("a malformed payload is 400", async () => {
    expect((await call("GET", "/?payload=nope")).status).toBe(400);
  });

  test("long tables stop at 200 rows and say so", async () => {
    for (let i = 0; i < 201; i++) seed(0, "run", { payload: `p${i}@1`, outcome: "finished" });
    const body = await page("/");
    expect(table(body, USAGE)).toHaveLength(200);
    expect(body).toContain("Only the first 200 rows are shown.");
  });

  test("both pages work before the metrics table exists", async () => {
    seedVote("n1", "ftpsrv@1.0.0", "7.55", "works");
    raw.exec("DROP TABLE metrics");
    const res = await call("GET", "/");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("worker/schema.sql");
    expect(body).toContain("1 votes from 1 networks");
    expect((await call("GET", "/?payload=ftpsrv%401.0.0")).status).toBe(200);
  });
});
