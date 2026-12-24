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
let env: AdminEnv;
let clock: number;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(WORKER_SCHEMA);
  raw.exec(ADMIN_SCHEMA);
  env = {
    DB: sqliteDB(raw),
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
