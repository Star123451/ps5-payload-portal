/** What helpers/portal.c downloads: the signed release, the files it names, and the list of blocked files. */
import { blockedHashes, type BlocksDB } from "./blocks";
import type { R2Bucket } from "./catalog";
import { isSigned, parseRelease, RELEASE_KEY } from "./release-rules";

export interface ConsoleEnv {
  PAYLOADS: R2Bucket;
  DB: BlocksDB;
  /** Folder with `release` and `files/<sha256>`, as tools/release.ts writes them. */
  RELEASE_URL: string;
}

/** The page that portal.c serves on the console. */
const CONSOLE_ORIGIN = "http://127.0.0.1:9040";
const RELEASE_KEY_NAME = "release";
/** How long a release may wait for a payload we haven't stored yet. After that, only that payload fails instead of every update. */
const PAYLOAD_WAIT_S = 60 * 60;
const PAYLOAD_URL = /^https:\/\/portal\.mart\.fyi\/p\/([a-z0-9._-]+)$/;

/**
 * Publishes the newest signed release. Its files are stored first, and it gives the payloads it names time to be stored too.
 * Consoles check the signature themselves; checking here too keeps a bad release from replacing a good one.
 */
export async function refreshRelease(env: ConsoleEnv, publicKey = RELEASE_KEY, now = Date.now()): Promise<void> {
  const response = await fetch(`${env.RELEASE_URL}/release`, { cache: "no-store", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`signed release: HTTP ${response.status}`);
  const text = await response.text();
  if (!(await isSigned(text, publicKey))) throw new Error("the release isn't signed with our key");
  const next = parseRelease(text);

  const live = await env.PAYLOADS.get(RELEASE_KEY_NAME);
  if (live && parseRelease(await live.text()).seq >= next.seq) return;

  for (const { name, size, sha256 } of next.files) {
    const key = `c/${sha256}`;
    if ((await env.PAYLOADS.head(key))?.size === size) continue;
    const file = await fetch(`${env.RELEASE_URL}/files/${sha256}`, { signal: AbortSignal.timeout(60_000) });
    if (!file.ok) throw new Error(`${name}: HTTP ${file.status}`);
    await env.PAYLOADS.put(key, await file.arrayBuffer(), { sha256 });
  }
  // The sequence number is the time of signing.
  const mayWait = now / 1000 - next.seq < PAYLOAD_WAIT_S;
  for (const { url, size } of next.payloads) {
    const hosted = PAYLOAD_URL.exec(url);
    if (!hosted || (await env.PAYLOADS.head(hosted[1]))?.size === size) continue;
    if (mayWait) throw new Error(`${hosted[1]} isn't stored yet, left for the next run`);
    console.error(`release ${next.seq} goes out although ${hosted[1]} isn't stored`);
  }
  await env.PAYLOADS.put(RELEASE_KEY_NAME, text);
  console.log(`published signed release ${next.seq}`);
}

/** The console needs a length and unchanged bytes. */
function download(body: ReadableStream | string, size: number, type: string, cache: string): Response {
  return new Response(body, { headers: { "Cache-Control": `${cache}, no-transform`, "Content-Length": String(size), "Content-Type": type, "X-Content-Type-Options": "nosniff" } });
}

/** Answers GET requests for console downloads, or returns null when the path isn't one. */
export async function serveConsole(pathname: string, env: ConsoleEnv): Promise<Response | null> {
  if (pathname === "/release") {
    const release = await env.PAYLOADS.get(RELEASE_KEY_NAME);
    return release ? download(release.body, release.size, "text/plain; charset=utf-8", "no-store") : new Response("no release yet", { status: 404 });
  }
  if (pathname === "/blocked") {
    // Never empty, because the console takes an empty answer for a failed one and keeps its old list.
    const text = `${[...(await blockedHashes(env.DB))].join("\n")}\n`;
    return download(text, text.length, "text/plain; charset=utf-8", "no-store");
  }
  if (/^\/c\/[0-9a-f]{64}$/.test(pathname)) {
    const file = await env.PAYLOADS.get(pathname.slice(1));
    return file ? download(file.body, file.size, "application/octet-stream", "public, max-age=31536000, immutable") : new Response("not found", { status: 404 });
  }
  return null;
}

/** Whether a request that changes something comes from this site or from the console's copy of it. */
export function isOwnOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const { host } = new URL(request.url);
  return origin === `http://${host}` || origin === `https://${host}` || origin === CONSOLE_ORIGIN;
}

/** Lets the console's copy of the site use /api/. No other site may read the answers. */
export async function withConsoleAccess(request: Request, handle: () => Promise<Response>): Promise<Response> {
  if (request.headers.get("origin") !== CONSOLE_ORIGIN) return handle();
  const access = { "Access-Control-Allow-Origin": CONSOLE_ORIGIN, Vary: "Origin" };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...access, "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "content-type", "Access-Control-Max-Age": "86400" } });
  }
  const response = await handle();
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(access)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}
