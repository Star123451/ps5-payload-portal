import { isBlockedFile } from "./blocks";
import { handleReports, type ReportsEnv } from "./reports";
import { handleMetrics, type MetricsEnv } from "./metrics";
import { refreshCatalog, serveCatalog, type R2Bucket, type RefreshEnv } from "./catalog";
import { refreshRelease, serveConsole, withConsoleAccess, type ConsoleEnv } from "./console";

interface Env extends ReportsEnv, MetricsEnv, RefreshEnv, ConsoleEnv {
  PAYLOADS: R2Bucket;
  DB: ReportsEnv["DB"];
}

const PAYLOAD_PATH = /^\/p\/([a-z0-9][a-z0-9._-]*\.elf)$/;
// Content-hashed names (e.g. name-0123456789abcdef.elf) never change, so they can be cached forever.
const HASHED_NAME = /-[0-9a-f]{16}\.elf$/;

async function servePayload(request: Request, env: Env, key: string): Promise<Response> {
  const immutable = HASHED_NAME.test(key);
  if (immutable && (await isBlockedFile(env.DB, key))) {
    return new Response("this version was blocked", { status: 410, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain" } });
  }
  const cacheControl = immutable
    ? "public, max-age=31536000, immutable, no-transform"
    : "no-store, no-transform";
  const headers = new Headers({
    "Cache-Control": cacheControl,
    "Content-Type": "application/octet-stream",
    "X-Content-Type-Options": "nosniff",
  });

  if (request.method === "HEAD") {
    const object = await env.PAYLOADS.head(key);
    if (!object) return new Response(null, { status: 404 });
    headers.set("Content-Length", String(object.size));
    headers.set("ETag", object.httpEtag);
    return new Response(null, { status: 200, headers });
  }

  const object = await env.PAYLOADS.get(key);
  if (!object) return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  headers.set("Content-Length", String(object.size));
  headers.set("ETag", object.httpEtag);
  return new Response(object.body, { status: 200, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/reports") return withConsoleAccess(request, () => handleReports(request, env));
    if (url.pathname === "/api/metrics") return withConsoleAccess(request, () => handleMetrics(request, env));
    if (url.pathname === "/catalog.json") return serveCatalog(request, env);
    if (request.method === "GET") {
      const download = await serveConsole(url.pathname, env);
      if (download) return download;
    }

    const payload = PAYLOAD_PATH.exec(url.pathname);
    if (payload) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      return servePayload(request, env, payload[1]);
    }

    return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  },

  async scheduled(_controller: unknown, env: Env): Promise<void> {
    // The release names payload files that the catalog refresh stores, so it comes second. One failing must not stop the other.
    const catalog = await Promise.allSettled([refreshCatalog(env)]);
    const release = await Promise.allSettled([refreshRelease(env)]);
    const failed = [...catalog, ...release].filter((result) => result.status === "rejected");
    if (failed.length) throw new AggregateError(failed.map((result) => result.reason), failed.map((result) => String(result.reason)).join("; "));
  },
};
