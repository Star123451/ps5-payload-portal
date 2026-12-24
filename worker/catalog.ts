/** The live catalog: kept in R2 next to the files it lists, and refreshed from the public repository by a cron trigger. */
import { blockedHashes, withoutBlocked, type BlocksDB } from "./blocks";
import { isElf, parseCatalog, type CatalogEntry, type Release } from "./catalog-rules";

interface R2ObjectBody {
  body: ReadableStream;
  size: number;
  httpEtag: string;
  text(): Promise<string>;
}

export interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<{ size: number; httpEtag: string } | null>;
  put(key: string, value: ReadableStream | ArrayBuffer | string, options?: { sha256?: string }): Promise<unknown>;
}

export interface CatalogEnv {
  PAYLOADS: Pick<R2Bucket, "get">;
  ASSETS: { fetch(request: Request): Promise<Response> };
  DB: BlocksDB;
}

export interface RefreshEnv extends CatalogEnv {
  PAYLOADS: R2Bucket;
  CATALOG_URL: string;
}

// Workers global: gives a stream the known length R2 needs, and fails it if the length turns out different.
declare const FixedLengthStream: new (length: number) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> };

const CATALOG_KEY = "catalog.json";
const MAX_CATALOG_CHARS = 1_000_000;
/** Losing more payloads than this at once is treated as a mistake upstream, not as an update. */
export const MAX_REMOVALS = 3;
/** Each download is two or three subrequests with redirects, and the Workers Free plan allows 50 per run. */
export const MAX_DOWNLOADS = 10;
const DOWNLOAD_TIMEOUT_MS = 4 * 60_000;
// A run may last 15 minutes, so the last download has to start early enough to finish within that.
const START_DOWNLOADS_WITHIN_MS = 10 * 60_000;
const RUN_EVERY_MS = 15 * 60_000;

function fromAssets(env: CatalogEnv, base: string): Promise<Response> {
  return env.ASSETS.fetch(new Request(new URL("/catalog.json", base)));
}

/** GET /catalog.json. The copy deployed with the site stands in until the first refresh, or when R2 fails. */
export async function serveCatalog(request: Request, env: CatalogEnv): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const unavailable = () => new Response("catalog unavailable", { status: 503, headers: { "Retry-After": "30" } });
  const [live, blocked] = await Promise.all([
    env.PAYLOADS.get(CATALOG_KEY).catch((err: unknown) => {
      console.error("reading the live catalog failed", err);
      return null;
    }),
    blockedHashes(env.DB).catch((err: unknown) => {
      console.error("reading the blocked files failed", err);
      return null;
    }),
  ]);
  // Without the list we can't tell whether something here was blocked for being harmful.
  if (!blocked) return unavailable();
  const source = live ?? (await fromAssets(env, request.url));
  if (source instanceof Response && !source.ok) return unavailable();
  const body = blocked.size ? JSON.stringify(withoutBlocked(JSON.parse(await source.text()), blocked)) : source.body;
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "Cache-Control": "public, max-age=60",
      "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** The payloads people can report on: exact `id@version` keys for current and fallback versions, and the ids on their own. */
export interface KnownPayloads {
  keys: ReadonlySet<string>;
  ids: ReadonlySet<string>;
}

/** Reads the same catalog that serveCatalog sends, or null when there is none. Throws when the block list can't be read. */
export async function knownPayloads(env: CatalogEnv, request: Request): Promise<KnownPayloads | null> {
  const [live, blocked] = await Promise.all([env.PAYLOADS.get(CATALOG_KEY).catch(() => null), blockedHashes(env.DB)]);
  let items: CatalogEntry[];
  if (live) {
    items = JSON.parse(await live.text());
  } else {
    const response = await fromAssets(env, request.url);
    if (!response.ok) return null;
    items = await response.json();
  }
  const keys = new Set<string>();
  const ids = new Set<string>();
  for (const { id, release, fallback } of withoutBlocked(items, blocked)) {
    ids.add(id);
    keys.add(`${id}@${release.version}`);
    if (fallback) keys.add(`${id}@${fallback.version}`);
  }
  return { keys, ids };
}

async function fetchCatalog(url: string): Promise<CatalogEntry[]> {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_CATALOG_CHARS) throw new Error(`${url}: too large`);
  return parseCatalog(JSON.parse(text));
}

/** Streams a release asset into R2, which refuses to store it unless the hash matches. */
async function ingest(bucket: R2Bucket, file: string, { url, size, sha256 }: Release): Promise<void> {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  const length = response.headers.get("content-length");
  if (!response.ok || !response.body || (length !== null && Number(length) !== size)) {
    await response.body?.cancel();
    throw new Error(`${url}: HTTP ${response.status}, ${length ?? "unknown"} bytes, expected ${size}`);
  }
  // Only the first chunk is looked at here. The rest is piped natively, which costs almost no CPU time.
  const { body } = response;
  const reader = body.getReader();
  const { value: first } = await reader.read();
  if (!first || !isElf(first)) {
    await reader.cancel();
    throw new Error(`${url}: not an ELF file`);
  }
  reader.releaseLock();

  const { readable, writable } = new FixedLengthStream(size);
  const send = async () => {
    const writer = writable.getWriter();
    await writer.write(first);
    writer.releaseLock();
    await body.pipeTo(writable);
  };
  await Promise.all([bucket.put(file, readable, { sha256 }), send()]);
}

/**
 * Publishes the repository's catalog. Files are stored before the catalog that lists them, and nothing is ever deleted.
 * A payload that can't be stored keeps its previous entry; if the catalog itself is unusable this throws and nothing changes.
 */
export async function refreshCatalog(env: RefreshEnv, now = Date.now()): Promise<void> {
  const next = await fetchCatalog(env.CATALOG_URL);

  const stored = await env.PAYLOADS.get(CATALOG_KEY);
  const liveText = stored ? await stored.text() : null;
  let live: CatalogEntry[] = [];
  if (liveText !== null) {
    live = JSON.parse(liveText);
  } else {
    const deployed = await fromAssets(env, "https://assets.local");
    if (deployed.ok) live = await deployed.json();
  }

  const nextIds = new Set(next.map((item) => item.id));
  const removed = live.filter((item) => !nextIds.has(item.id)).map((item) => item.id);
  if (removed.length > MAX_REMOVALS) {
    throw new Error(`refusing to remove ${removed.length} payloads at once (${removed.join(", ")}); remove at most ${MAX_REMOVALS} per refresh`);
  }

  const started = Date.now();
  let downloads = 0;
  const ensureStored = async (file: string | null, release: Release) => {
    if (!file || (await env.PAYLOADS.head(file))?.size === release.size) return;
    if (downloads >= MAX_DOWNLOADS || Date.now() - started > START_DOWNLOADS_WITHIN_MS) throw new Error("left for the next run");
    downloads++;
    await ingest(env.PAYLOADS, file, release);
    console.log(`stored ${file}`);
  };

  // Starting one further along each run keeps failing downloads from using up the limit before the others get a turn.
  const offset = Math.floor(now / RUN_EVERY_MS) % next.length;
  const ready = new Map<string, CatalogEntry>();
  for (const item of [...next.slice(offset), ...next.slice(0, offset)]) {
    try {
      await ensureStored(item.file, item.release);
    } catch (err) {
      console.error(`${item.id} ${item.release.version} not published`, err);
      const previous = live.find((entry) => entry.id === item.id);
      if (previous) ready.set(item.id, previous);
      continue;
    }
    try {
      if (item.fallback) await ensureStored(item.fallback.file, item.fallback);
      ready.set(item.id, item);
    } catch (err) {
      // An older version we can't get any more must not hold back the current one.
      console.error(`${item.id} fallback ${item.fallback?.version} not published`, err);
      const { fallback: _, ...rest } = item;
      ready.set(item.id, rest);
    }
  }

  const merged = next.flatMap((item) => ready.get(item.id) ?? []);
  if (!merged.length) throw new Error("no payload could be published");
  const text = JSON.stringify(merged, null, 2) + "\n";
  if (text === liveText) return;
  await env.PAYLOADS.put(CATALOG_KEY, text);
  console.log(`published a catalog of ${merged.length} payloads`);
}
