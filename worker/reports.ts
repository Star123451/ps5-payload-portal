import type { CatalogItem, CommunityReports, VoteRequest } from "../web/src/types";

// Narrow structural types: the Workers type package isn't installed, and these are all the handler uses.
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<{ meta: { changes: number } }[]>;
}

export interface ReportsEnv {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
  MIN_NETWORKS: string;
  VOTE_SECRET?: string;
}

type CatalogEntry = Pick<CatalogItem, "id" | "release">;

const HOUR_MS = 3_600_000;
const MAX_BODY_BYTES = 1024;
const MAX_VOTES_PER_NETWORK_HOUR = 30;
const MAX_NEW_PER_ASN_HOUR = 20;
// One wide range (a /24 or /48) can contribute at most this many networks, so one ISP block can't dominate a count.
const WIDE_RANGE_CAP = 3;

const PAYLOAD_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION_RE = /^[0-9A-Za-z._+-]{1,32}$/;
const FIRMWARE_RE = /^\d{1,2}\.\d{2}$/;

// Security headers go on every API response, including errors, so a browser never caches or frames them.
const API_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

const COUNT_SQL = `
  WITH ranked AS (
    SELECT payload, firmware, result,
      ROW_NUMBER() OVER (PARTITION BY payload, firmware, wide_range ORDER BY updated_at DESC, network) AS slot
    FROM votes
  )
  SELECT payload, firmware,
    SUM(CASE WHEN result = 'works' THEN 1 ELSE 0 END) AS works,
    SUM(CASE WHEN result = 'broken' THEN 1 ELSE 0 END) AS broken
  FROM ranked
  WHERE slot <= ${WIDE_RANGE_CAP}
  GROUP BY payload, firmware
`;

interface CountRow {
  payload: string;
  firmware: string;
  works: number;
  broken: number;
}

function reply(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...API_HEADERS, ...extra } });
}

export async function handleReports(request: Request, env: ReportsEnv): Promise<Response> {
  try {
    if (request.method === "GET") return await countReports(request, env);
    if (request.method === "POST") return await submitVote(request, env);
    return reply(405, { error: "method not allowed" }, { Allow: "GET, POST" });
  } catch (err) {
    // A D1 failure must not surface as a 500 with a stack trace; the client can retry a 503.
    console.error("reports storage failed", err);
    return reply(503, { error: "storage unavailable" }, { "Retry-After": "30" });
  }
}

// Counting scans every vote, so results are shared for COUNT_TTL_MS: in memory per isolate and at the edge.
const COUNT_TTL_MS = 60_000;

interface CountEntry {
  min: number;
  at: number;
  text: string;
}

// Exported so tests can reset it and drive the clock. `pending` collapses concurrent misses into one query.
export const countCache: { clock: () => number; entry: CountEntry | null; pending: Promise<CountEntry> | null } = {
  clock: () => Date.now(),
  entry: null,
  pending: null,
};

// A missing or malformed MIN_NETWORKS falls back to 5 so a single vote is never published by accident.
function minNetworks(env: ReportsEnv): number {
  const parsed = Number(env.MIN_NETWORKS);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 5;
}

// The edge cache is keyed by threshold too, so a changed MIN_NETWORKS never serves stale counts.
function edgeCountKey(request: Request, min: number): string {
  return new URL(`/__reports-counts?min=${min}`, request.url).toString();
}

// `caches.default` is Workers-only: the DOM lib doesn't declare it, and Bun has no caches at all.
function edgeCache(): Cache | undefined {
  const storage: (CacheStorage & { default?: Cache }) | undefined = globalThis.caches;
  return storage?.default;
}

async function countReports(request: Request, env: ReportsEnv): Promise<Response> {
  const min = minNetworks(env);
  const now = countCache.clock();

  const memo = countCache.entry;
  if (memo && memo.min === min && now - memo.at < COUNT_TTL_MS) return countResponse(memo.text);

  const edge = edgeCache();
  const edgeKey = edgeCountKey(request, min);
  const hit = await edge?.match(edgeKey);
  if (hit) {
    const text = await hit.text();
    countCache.entry = { min, at: now, text };
    return countResponse(text);
  }

  countCache.pending ??= loadCounts(env, min, now).finally(() => {
    countCache.pending = null;
  });
  const fresh = await countCache.pending;
  await edge?.put(edgeKey, new Response(fresh.text, { headers: { "Cache-Control": `public, max-age=${COUNT_TTL_MS / 1000}` } }));
  return countResponse(fresh.text);
}

// A write must be visible to the writer's next GET, so it drops this isolate's copy and the edge copy.
async function dropCounts(request: Request, env: ReportsEnv): Promise<void> {
  countCache.entry = null;
  await edgeCache()?.delete(edgeCountKey(request, minNetworks(env)));
}

async function loadCounts(env: ReportsEnv, min: number, at: number): Promise<CountEntry> {
  const { results } = await env.DB.prepare(COUNT_SQL).all<CountRow>();
  const out: CommunityReports = {};
  for (const row of results) {
    // Small samples are dropped so one person's vote can't be read as a community result.
    if (row.works + row.broken < min) continue;
    (out[row.payload] ??= {})[row.firmware] = { works: row.works, broken: row.broken };
  }
  const entry = { min, at, text: JSON.stringify(out) };
  countCache.entry = entry;
  return entry;
}

function countResponse(text: string): Response {
  return new Response(text, { status: 200, headers: { ...API_HEADERS, "Content-Type": "application/json" } });
}

async function submitVote(request: Request, env: ReportsEnv): Promise<Response> {
  // Without a secret, hashes would be reversible by anyone who knows the IP space, so refuse to store votes.
  if (!env.VOTE_SECRET) return reply(503, { error: "voting is not configured" });

  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  // Exact match on the host this Worker is served from: blocks cross-site form posts from other pages.
  if (origin !== `http://${url.host}` && origin !== `https://${url.host}`) {
    return reply(403, { error: "cross-site vote refused" });
  }

  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return reply(415, { error: "expected application/json" });

  // Content-Length is required so the size check happens before the body is read.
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
  const vote = parseVote(body);
  if (!vote) return reply(400, { error: "invalid vote" });

  const ip = request.headers.get("cf-connecting-ip");
  const ids = ip ? await identify(env.VOTE_SECRET, ip) : null;
  if (!ids) return reply(400, { error: "unknown client address" });

  const catalog = await loadCatalog(env, request);
  if (!catalog) return reply(503, { error: "catalog unavailable" });
  const item = catalog.find((entry) => entry.id === vote.payload);
  if (item?.release.version !== vote.version) return reply(400, { error: "unknown payload or version" });

  // Stored key matches the GET response: "<id>@<version>".
  const key = `${vote.payload}@${vote.version}`;
  const now = Date.now();
  const since = now - HOUR_MS;
  const db = env.DB;

  const current = await db
    .prepare("SELECT result FROM votes WHERE network = ? AND payload = ? AND firmware = ?")
    .bind(ids.network, key, vote.firmware)
    .first<{ result: "works" | "broken" }>();
  const before = current?.result ?? null;
  // Repeating the same vote is a no-op, so it neither uses up a rate-limit slot nor writes a row.
  if (before === vote.result) return reply(200, { ok: true });

  const kind = vote.result === null ? "withdraw" : before === null ? "new" : "change";
  const asn = (request as Request & { cf?: { asn?: number } }).cf?.asn ?? 0;

  // Both caps are enforced inside the batch, so counting and writing are one atomic step.
  // The event insert runs only while the caps have room; the vote write runs only if that
  // insert wrote a row (changes() reads the insert that precedes it in the batch).
  const event = db
    .prepare(
      `INSERT INTO vote_events (network, payload, firmware, asn, kind, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM vote_events WHERE network = ? AND created_at > ?) < ?
         AND (? <> 'new' OR (SELECT COUNT(*) FROM vote_events WHERE payload = ? AND firmware = ? AND asn = ? AND kind = 'new' AND created_at > ?) < ?)`,
    )
    .bind(
      ids.network, key, vote.firmware, asn, kind, now,
      ids.network, since, MAX_VOTES_PER_NETWORK_HOUR,
      kind, key, vote.firmware, asn, since, MAX_NEW_PER_ASN_HOUR,
    );
  const write =
    vote.result === null
      ? db
          .prepare("DELETE FROM votes WHERE network = ? AND payload = ? AND firmware = ? AND changes() > 0")
          .bind(ids.network, key, vote.firmware)
      : db
          .prepare(
            `INSERT INTO votes (network, wide_range, payload, firmware, result, updated_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE changes() > 0
             ON CONFLICT (network, payload, firmware) DO UPDATE SET result = excluded.result, updated_at = excluded.updated_at`,
          )
          .bind(ids.network, ids.wide, key, vote.firmware, vote.result, now);

  const [added] = await db.batch([
    event,
    write,
    // Pruning on write keeps the event log bounded without a separate cron.
    db.prepare("DELETE FROM vote_events WHERE created_at <= ?").bind(since),
  ]);
  if (added.meta.changes === 0) {
    return reply(429, { error: "too many votes, try again later" }, { "Retry-After": "3600" });
  }
  await dropCounts(request, env);
  return reply(200, { ok: true });
}

function parseVote(body: unknown): VoteRequest | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
  // Exact key set: unknown fields are rejected rather than silently ignored.
  if (Object.keys(body).sort().join(",") !== "firmware,payload,result,version") return null;
  const { payload, version, firmware, result } = body as Record<string, unknown>;
  if (typeof payload !== "string" || !PAYLOAD_RE.test(payload)) return null;
  if (typeof version !== "string" || !VERSION_RE.test(version)) return null;
  if (typeof firmware !== "string" || !FIRMWARE_RE.test(firmware)) return null;
  if (result !== null && result !== "works" && result !== "broken") return null;
  return { payload, version, firmware, result };
}

async function loadCatalog(env: ReportsEnv, request: Request): Promise<CatalogEntry[] | null> {
  // The catalog is a static asset, so it's checked against the same deploy as the payloads.
  const res = await env.ASSETS.fetch(new Request(new URL("/catalog.json", request.url)));
  return res.ok ? ((await res.json()) as CatalogEntry[]) : null;
}

// Only keyed hashes are stored: a leaked D1 dump can't be turned back into addresses without VOTE_SECRET.
async function identify(secret: string, ip: string): Promise<{ network: string; wide: string } | null> {
  const parsed = canonicalNetwork(ip);
  if (!parsed) return null;
  const [networkKey, rangeKey] = await Promise.all([
    deriveKey(secret, "vote-network-v1"),
    deriveKey(secret, "vote-range-v1"),
  ]);
  return {
    network: await digest(networkKey, parsed.network),
    wide: await digest(rangeKey, parsed.wide),
  };
}

async function deriveKey(secret: string, label: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const master = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = await crypto.subtle.sign("HMAC", master, enc.encode(label));
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

async function digest(key: CryptoKey, value: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// IPv4 keys on the full address; IPv6 on the /64 (a household's prefix). Wide ranges are /24 and /48.
// IPv4-mapped IPv6 is treated as IPv4. Other embedded-IPv4 forms are refused.
function canonicalNetwork(raw: string): { network: string; wide: string } | null {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(raw);
  const v4 = mapped?.[1] ?? (raw.includes(".") ? raw : null);
  if (v4 !== null) {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) return null;
    const octets = v4.split(".").map(Number);
    if (octets.some((o) => o > 255)) return null;
    return { network: `4:${octets.join(".")}`, wide: `4/24:${octets.slice(0, 3).join(".")}` };
  }
  const hextets = ipv6Hextets(raw);
  if (!hextets) return null;
  const hex = hextets.map((n) => n.toString(16));
  return { network: `6:${hex.slice(0, 4).join(":")}`, wide: `6/48:${hex.slice(0, 3).join(":")}` };
}

function ipv6Hextets(ip: string): number[] | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] === "" ? [] : halves[0].split(":");
  const tail = halves.length === 2 && halves[1] !== "" ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (halves.length === 2 ? fill < 1 : head.length !== 8) return null;
  const groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}
