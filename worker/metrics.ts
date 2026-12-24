import type { FailureReason } from "../web/src/types";
import { knownPayloads, type CatalogEnv, type KnownPayloads } from "./catalog";
import { VERSION_RE } from "./catalog-rules";
import type { D1Database } from "./reports";

// Anonymous, self-reported counters. Nothing here may identify a person or a console: no IP, user agent, cookie or id.
// The rate limiter sees the connecting IP only to count requests in memory; it is never written anywhere.

export interface MetricsEnv extends CatalogEnv {
  DB: D1Database;
  METRICS_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export interface MetricRow {
  event: string;
  device: string;
  firmware: string;
  payload: string;
  outcome: string;
  screen: string;
}

const has = (table: Record<string, true>, key: string): boolean => Object.hasOwn(table, key);

export const FAILURE_REASONS: Record<FailureReason, true> = {
  busy: true,
  unreachable: true,
  "connection-lost": true,
  "not-a-loader": true,
  "loader-error": true,
  "hash-mismatch": true,
  "helper-error": true,
};

const EVENTS: Record<string, true> = {
  visit: true,
  run: true,
  "run-saved": true,
  "web-page": true,
  save: true,
  remove: true,
  "add-icon": true,
  "remove-icon": true,
};
const PAYLOAD_EVENTS: Record<string, true> = {
  run: true,
  "run-saved": true,
  "web-page": true,
  save: true,
  remove: true,
};
const RUN_EVENTS: Record<string, true> = { run: true, "run-saved": true };
const FIELDS: Record<string, true> = {
  event: true,
  device: true,
  firmware: true,
  payload: true,
  outcome: true,
  screen: true,
};
const DEVICES: Record<string, true> = { console: true, remote: true };
const LOADERS: Record<string, true> = { ready: true, failed: true, "not-set": true };
const WEB_PAGE: Record<string, true> = { ready: true, "no-answer": true };
const RUN_RESULTS: Record<string, true> = { finished: true, running: true, silent: true };
const FIRMWARE_RE = /^\d{1,2}\.\d{2}$/;
// Both sides are multiples of 20 with no leading zero, so a client can't send an exact window size.
const SCREEN_RE = /^(?:[1-9]\d?[02468]|[2468])0x(?:[1-9]\d?[02468]|[2468])0$/;

export const MAX_BODY_BYTES = 1024;
export const RETENTION_DAYS = 400;
/** A cap on brand-new rows per UTC day, so a flood of distinct values can't grow the table without limit. */
export const MAX_NEW_ROWS_PER_DAY = 5000;

const API_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

function reply(status: number, body: unknown = null, extra: Record<string, string> = {}): Response {
  const headers = { ...API_HEADERS, ...extra };
  if (body === null) return new Response(null, { status, headers });
  return Response.json(body, { status, headers });
}

/** Turns a parsed body into a row of plain strings, or null when the shape is wrong. Unknown keys are refused. */
export function normalize(body: unknown): MetricRow | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((key) => !has(FIELDS, key))) return null;
  const values: Record<string, string> = {};
  for (const field of Object.keys(FIELDS)) {
    const value = input[field] ?? "";
    if (typeof value !== "string") return null;
    values[field] = value;
  }
  return values as unknown as MetricRow;
}

function outcomeOk(event: string, outcome: string): boolean {
  if (outcome.startsWith("failed:")) return has(FAILURE_REASONS, outcome.slice("failed:".length));
  // The page was left before the result came in.
  if (outcome === "left") return true;
  if (has(RUN_EVENTS, event)) return has(RUN_RESULTS, outcome);
  return outcome === "finished";
}

/** These can concern a saved copy whose version has since left the catalog, so long as the id is known. */
const OLD_VERSION_EVENTS: Record<string, true> = { remove: true, "run-saved": true, "web-page": true };

function payloadOk(event: string, payload: string, catalog: KnownPayloads): boolean {
  if (catalog.keys.has(payload)) return true;
  if (!has(OLD_VERSION_EVENTS, event)) return false;
  const at = payload.lastIndexOf("@");
  if (at < 1) return false;
  return catalog.ids.has(payload.slice(0, at)) && VERSION_RE.test(payload.slice(at + 1));
}

/** Checks a row against the allow-lists. */
export function validate(row: MetricRow, catalog: KnownPayloads): boolean {
  if (!has(EVENTS, row.event)) return false;
  if (row.firmware !== "" && !FIRMWARE_RE.test(row.firmware)) return false;
  if (row.event === "visit") {
    return (
      has(DEVICES, row.device) &&
      has(LOADERS, row.outcome) &&
      (row.screen === "" || SCREEN_RE.test(row.screen)) &&
      row.payload === ""
    );
  }
  if (row.device !== "" || row.screen !== "") return false;
  if (has(PAYLOAD_EVENTS, row.event) ? !payloadOk(row.event, row.payload, catalog) : row.payload !== "") return false;
  if (row.event === "web-page") return has(WEB_PAGE, row.outcome);
  return outcomeOk(row.event, row.outcome);
}

// One statement, so parallel requests can't slip past the cap. The day's rows are only counted when the row is new.
const UPSERT = `INSERT INTO metrics (day, event, device, firmware, payload, outcome, screen, n)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 1
  WHERE EXISTS (
      SELECT 1 FROM metrics
      WHERE day = ?1 AND event = ?2 AND device = ?3 AND firmware = ?4 AND payload = ?5 AND outcome = ?6 AND screen = ?7
    ) OR (SELECT COUNT(*) FROM metrics WHERE day = ?1) < ${MAX_NEW_ROWS_PER_DAY}
  ON CONFLICT (day, event, device, firmware, payload, outcome, screen) DO UPDATE SET n = n + 1
  RETURNING n`;

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Counts one event for the day. Returns false when the daily cap refused a new row. */
export async function record(db: D1Database, row: MetricRow, now: number): Promise<boolean> {
  const counted = await db
    .prepare(UPSERT)
    .bind(utcDay(now), row.event, row.device, row.firmware, row.payload, row.outcome, row.screen)
    .first<{ n: number }>();
  if (!counted) return false;
  // The first event of a day always makes a new row, so pruning then is often enough.
  if (counted.n === 1) await db.prepare("DELETE FROM metrics WHERE day < ?").bind(utcDay(now - RETENTION_DAYS * 86_400_000)).all();
  return true;
}

const NO_CATALOG: KnownPayloads = { keys: new Set(), ids: new Set() };

export async function handleMetrics(request: Request, env: MetricsEnv, now = Date.now()): Promise<Response> {
  try {
    if (request.method !== "POST") return reply(405, { error: "method not allowed" }, { Allow: "POST" });
    const url = new URL(request.url);
    const origin = request.headers.get("origin");
    if (origin !== `http://${url.host}` && origin !== `https://${url.host}`) return reply(403, { error: "cross-site refused" });

    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (type !== "application/json") return reply(415, { error: "expected application/json" });

    const declared = request.headers.get("content-length");
    if (declared === null || !/^\d+$/.test(declared)) return reply(411, { error: "content-length required" });
    if (Number(declared) > MAX_BODY_BYTES) return reply(413, { error: "body too large" });

    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return reply(413, { error: "body too large" });

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return reply(400, { error: "invalid json" });
    }
    const row = normalize(body);
    if (!row) return reply(400, { error: "invalid metric" });

    if (env.METRICS_LIMITER) {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      const { success } = await env.METRICS_LIMITER.limit({ key: ip });
      if (!success) return reply(429, { error: "slow down" }, { "Retry-After": "60" });
    }

    const catalog = has(PAYLOAD_EVENTS, row.event) ? await knownPayloads(env, request) : NO_CATALOG;
    if (!catalog) return reply(503, { error: "catalog unavailable" }, { "Retry-After": "30" });
    if (!validate(row, catalog)) return reply(400, { error: "invalid metric" });

    if (!(await record(env.DB, row, now))) return reply(429, { error: "daily limit reached" }, { "Retry-After": "3600" });
    return reply(204);
  } catch {
    return reply(503, { error: "storage unavailable" }, { "Retry-After": "30" });
  }
}
