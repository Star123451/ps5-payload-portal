// Payload Portal admin Worker. Every request, including HTML and unknown paths, must carry a valid
// Cloudflare Access JWT. The verified email is the only identity recorded.

import { type Access, type AccessEnv, authorize, createAccess } from "./access";
import type { CatalogEntry } from "../worker/catalog-rules";
import { loadMetrics, loadPayloadMetrics, parsePeriod, renderMetrics, renderPayloadMetrics } from "./metrics";
import {
  type BlockedRow,
  type Dashboard,
  type EventRow,
  type GroupRow,
  HTML_HEADERS,
  type ReleaseRow,
  renderConfirm,
  renderDashboard,
  renderError,
  renderNotFound,
  renderResult,
  type WideRow,
  type AuditRow,
} from "./page";

export interface AdminStatement {
  bind(...args: unknown[]): AdminStatement;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
}

export interface AdminDB {
  prepare(sql: string): AdminStatement;
  batch(statements: AdminStatement[]): Promise<{ meta: { changes: number } }[]>;
}

export interface AdminEnv extends AccessEnv {
  DB: AdminDB;
  PAYLOADS: { get(key: string): Promise<{ text(): Promise<string> } | null> };
  MIN_NETWORKS?: string;
}

export interface AdminDeps {
  access: Access;
  now(): number;
}

const PAYLOAD_RE = /^[^@\s]{1,128}@[^@\s]{1,64}$/;
const FIRMWARE_RE = /^\d{1,2}\.\d{2}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: HTML_HEADERS });
}

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

// Browsers send Origin on cross-site POSTs; requiring an https origin equal to this request's origin blocks CSRF.
function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  const self = new URL(request.url);
  return self.protocol === "https:" && o.protocol === "https:" && o.host === self.host;
}

function minNetworks(env: AdminEnv): number {
  const n = Number.parseInt(env.MIN_NETWORKS ?? "", 10);
  return Number.isFinite(n) ? n : 5;
}

/** Every version in the live catalog, including blocked ones, or null when it can't be read. */
async function loadReleases(env: AdminEnv): Promise<ReleaseRow[] | null> {
  try {
    const live = await env.PAYLOADS.get("catalog.json");
    if (!live) return null;
    const items = JSON.parse(await live.text()) as CatalogEntry[];
    return items.flatMap(({ id, release, fallback }) =>
      [release, ...(fallback ? [fallback] : [])].map(({ version, sha256, url }, i) => ({ payload: `${id}@${version}`, sha256, url, newest: i === 0 })),
    );
  } catch (err) {
    console.error("reading the live catalog failed", err);
    return null;
  }
}

async function loadBlocked(env: AdminEnv): Promise<BlockedRow[]> {
  return (await env.DB.prepare("SELECT sha256, payload, created_at FROM blocked_files ORDER BY created_at DESC").all<BlockedRow>()).results;
}

async function loadDashboard(env: AdminEnv, email: string): Promise<Dashboard> {
  const totals = await env.DB.prepare("SELECT COUNT(*) AS votes, COUNT(DISTINCT network) AS networks FROM votes").first<{
    votes: number;
    networks: number;
  }>();
  const groups = await env.DB.prepare(
    `SELECT payload, firmware,
            SUM(CASE WHEN result = 'works' THEN 1 ELSE 0 END) AS works,
            SUM(CASE WHEN result = 'broken' THEN 1 ELSE 0 END) AS broken,
            COUNT(DISTINCT network) AS networks,
            COUNT(DISTINCT wide_range) AS wideRanges
       FROM votes GROUP BY payload, firmware ORDER BY payload, firmware`,
  ).all<GroupRow>();
  const wides = await env.DB.prepare(
    "SELECT wide_range AS wide, COUNT(DISTINCT network) AS networks FROM votes GROUP BY wide_range ORDER BY networks DESC LIMIT 100",
  ).all<WideRow>();
  const events = await env.DB.prepare(
    "SELECT network, payload, firmware, asn, kind, created_at FROM vote_events ORDER BY created_at DESC, rowid DESC LIMIT 100",
  ).all<EventRow>();
  const audit = await env.DB.prepare(
    "SELECT who, action, target, rows_removed, created_at FROM admin_audit ORDER BY id DESC LIMIT 50",
  ).all<AuditRow>();
  const [releases, blocked] = await Promise.all([loadReleases(env), loadBlocked(env)]);
  return {
    email,
    releases,
    blocked,
    totals: { votes: totals?.votes ?? 0, networks: totals?.networks ?? 0 },
    minNetworks: minNetworks(env),
    groups: groups.results,
    wides: wides.results,
    events: events.results,
    audit: audit.results,
  };
}

// Each destructive batch is one D1 transaction. The audit row's rows_removed is counted by subquery
// before the deletes run, so the audit and the deletes describe the same rows.
function deleteVersion(env: AdminEnv, email: string, payload: string, firmware: string, now: number) {
  const target = `${payload} ${firmware}`;
  return env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_audit (who, action, target, rows_removed, created_at)
       SELECT ?, 'delete_version', ?,
              (SELECT COUNT(*) FROM votes WHERE payload = ? AND firmware = ?) +
              (SELECT COUNT(*) FROM vote_events WHERE payload = ? AND firmware = ?), ?`,
    ).bind(email, target, payload, firmware, payload, firmware, now),
    env.DB.prepare("DELETE FROM vote_events WHERE payload = ? AND firmware = ?").bind(payload, firmware),
    env.DB.prepare("DELETE FROM votes WHERE payload = ? AND firmware = ?").bind(payload, firmware),
  ]);
}

function deleteNetwork(env: AdminEnv, email: string, network: string, now: number) {
  return env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_audit (who, action, target, rows_removed, created_at)
       SELECT ?, 'delete_network', ?,
              (SELECT COUNT(*) FROM votes WHERE network = ?) +
              (SELECT COUNT(*) FROM vote_events WHERE network = ?), ?`,
    ).bind(email, network, network, network, now),
    env.DB.prepare("DELETE FROM vote_events WHERE network = ?").bind(network),
    env.DB.prepare("DELETE FROM votes WHERE network = ?").bind(network),
  ]);
}

// Events go first: they are matched through the votes table, which the last statement removes.
function deleteWide(env: AdminEnv, email: string, wide: string, now: number) {
  return env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_audit (who, action, target, rows_removed, created_at)
       SELECT ?, 'delete_wide', ?,
              (SELECT COUNT(*) FROM votes WHERE wide_range = ?) +
              (SELECT COUNT(*) FROM vote_events WHERE network IN (SELECT network FROM votes WHERE wide_range = ?)), ?`,
    ).bind(email, wide, wide, wide, now),
    env.DB.prepare("DELETE FROM vote_events WHERE network IN (SELECT network FROM votes WHERE wide_range = ?)").bind(wide),
    env.DB.prepare("DELETE FROM votes WHERE wide_range = ?").bind(wide),
  ]);
}

async function handleBlock(env: AdminEnv, email: string, now: number, sha256: string, confirmed: boolean): Promise<Response> {
  const releases = await loadReleases(env);
  if (!releases) return html(renderError("The live catalog can't be read right now. Try again."), 503);
  // Taking the name from the catalog keeps a stale or edited form from blocking one file under another's name.
  const target = releases.find((release) => release.sha256 === sha256);
  if (!target) return html(renderError("That file is no longer in the catalog. Reload the dashboard."), 400);
  if (!confirmed) {
    const blocked = new Set((await loadBlocked(env)).map((row) => row.sha256));
    const id = target.payload.slice(0, target.payload.lastIndexOf("@") + 1);
    const other = releases.find((release) => release.payload.startsWith(id) && release.sha256 !== sha256 && !blocked.has(release.sha256));
    const effect = other ? `People will get ${other.payload} instead.` : "The payload disappears from the portal until a new version is published.";
    return html(
      renderConfirm(`Block ${target.payload}. ${effect} Copies already saved on consoles stay there.`, { action: "block", sha256 }, { title: "Confirm block", button: "Yes, block" }),
    );
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO admin_audit (who, action, target, rows_removed, created_at) VALUES (?, 'block', ?, 0, ?)").bind(email, `${target.payload} ${sha256}`, now),
    env.DB.prepare("INSERT OR IGNORE INTO blocked_files (sha256, payload, created_at) VALUES (?, ?, ?)").bind(sha256, target.payload, now),
  ]);
  return html(renderResult(`Blocked ${target.payload}. Open pages may still list it for a minute, but it no longer downloads.`));
}

async function handleUnblock(env: AdminEnv, email: string, now: number, sha256: string, confirmed: boolean): Promise<Response> {
  const target = (await loadBlocked(env)).find((row) => row.sha256 === sha256);
  if (!target) return html(renderError("That file isn't blocked."), 400);
  if (!confirmed) {
    return html(renderConfirm(`Unblock ${target.payload}. People can download it again.`, { action: "unblock", sha256 }, { title: "Confirm unblock", button: "Yes, unblock" }));
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO admin_audit (who, action, target, rows_removed, created_at) VALUES (?, 'unblock', ?, 0, ?)").bind(email, `${target.payload} ${sha256}`, now),
    env.DB.prepare("DELETE FROM blocked_files WHERE sha256 = ?").bind(sha256),
  ]);
  return html(renderResult(`Unblocked ${target.payload}.`));
}

async function handleAction(request: Request, env: AdminEnv, email: string, now: number): Promise<Response> {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return html(renderError("Malformed form body."), 400);
  }
  const action = form.get("action");
  const confirmed = form.get("confirm") === "yes";

  if (action === "block" || action === "unblock") {
    const sha256 = form.get("sha256");
    if (typeof sha256 !== "string" || !DIGEST_RE.test(sha256)) return html(renderError("Invalid file hash."), 400);
    return (action === "block" ? handleBlock : handleUnblock)(env, email, now, sha256, confirmed);
  }

  if (action === "version") {
    const payload = form.get("payload");
    const firmware = form.get("firmware");
    if (typeof payload !== "string" || !PAYLOAD_RE.test(payload)) return html(renderError("Invalid payload@version."), 400);
    if (typeof firmware !== "string" || !FIRMWARE_RE.test(firmware)) return html(renderError("Invalid firmware."), 400);
    if (!confirmed) {
      return html(
        renderConfirm(`Delete all votes and vote events for ${payload} on firmware ${firmware}.`, {
          action: "version",
          payload,
          firmware,
        }),
      );
    }
    const results = await deleteVersion(env, email, payload, firmware, now);
    const removed = (results[1]?.meta.changes ?? 0) + (results[2]?.meta.changes ?? 0);
    return html(renderResult(`Removed ${removed} rows for ${payload} on firmware ${firmware}.`));
  }

  if (action === "network") {
    const network = form.get("network");
    if (typeof network !== "string" || !DIGEST_RE.test(network)) return html(renderError("Invalid network digest."), 400);
    if (!confirmed) {
      return html(renderConfirm(`Delete all votes and vote events for network ${network}.`, { action: "network", network }));
    }
    const results = await deleteNetwork(env, email, network, now);
    const removed = (results[1]?.meta.changes ?? 0) + (results[2]?.meta.changes ?? 0);
    return html(renderResult(`Removed ${removed} rows for network ${network}.`));
  }

  if (action === "wide") {
    const wide = form.get("wide");
    if (typeof wide !== "string" || !DIGEST_RE.test(wide)) return html(renderError("Invalid wide range digest."), 400);
    if (!confirmed) {
      return html(
        renderConfirm(`Delete all votes and vote events for every network in wide range ${wide}.`, { action: "wide", wide }),
      );
    }
    const results = await deleteWide(env, email, wide, now);
    const removed = (results[1]?.meta.changes ?? 0) + (results[2]?.meta.changes ?? 0);
    return html(renderResult(`Removed ${removed} rows for wide range ${wide}.`));
  }

  return html(renderError("Unknown action."), 400);
}

export async function handle(request: Request, env: AdminEnv, deps: AdminDeps): Promise<Response> {
  const auth = await authorize(request, env, deps.access);
  if (!auth.ok) {
    return auth.status === 503 ? plain(503, "Admin is not configured.") : plain(401, "Unauthorized.");
  }

  const { pathname, searchParams } = new URL(request.url);

  if (request.method === "GET" && pathname === "/") {
    const period = parsePeriod(searchParams.get("days"));
    const payload = searchParams.get("payload");
    if (payload !== null) {
      if (!PAYLOAD_RE.test(payload)) return html(renderError("Invalid payload@version."), 400);
      return html(renderPayloadMetrics(payload, await loadPayloadMetrics(env.DB, payload, period, deps.now()), period));
    }
    const [dashboard, metrics] = await Promise.all([loadDashboard(env, auth.email), loadMetrics(env.DB, period, deps.now())]);
    return html(renderDashboard(dashboard, renderMetrics(metrics, period)));
  }
  if (request.method === "POST" && pathname === "/action") {
    if (!sameOrigin(request)) return plain(403, "Cross-origin request refused.");
    return handleAction(request, env, auth.email, deps.now());
  }
  if (pathname === "/" || pathname === "/action") return plain(405, "Method not allowed.");
  return html(renderNotFound(), 404);
}

async function fetchCerts(team: string): Promise<unknown> {
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`access certs responded ${res.status}`);
  return res.json();
}

const defaultDeps: AdminDeps = {
  access: createAccess({ fetchCerts, now: () => Date.now() }),
  now: () => Date.now(),
};

export default {
  fetch(request: Request, env: AdminEnv): Promise<Response> {
    return handle(request, env, defaultDeps);
  },
};
