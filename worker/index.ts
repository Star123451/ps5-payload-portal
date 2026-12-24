import { handleReports, type ReportsEnv } from "./reports";

interface R2ObjectBody {
  body: ReadableStream;
  size: number;
  httpEtag: string;
}

interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<{ size: number; httpEtag: string } | null>;
}

interface Env extends ReportsEnv {
  PAYLOADS: R2Bucket;
}

const PAYLOAD_PATH = /^\/p\/([a-z0-9][a-z0-9._-]*\.elf)$/;
// Content-hashed names (e.g. name-0123456789abcdef.elf) never change, so they can be cached forever.
const HASHED_NAME = /-[0-9a-f]{16}\.elf$/;

async function servePayload(request: Request, env: Env, key: string): Promise<Response> {
  const immutable = HASHED_NAME.test(key);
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

    if (url.pathname === "/api/reports") return handleReports(request, env);

    const payload = PAYLOAD_PATH.exec(url.pathname);
    if (payload) {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      return servePayload(request, env, payload[1]);
    }

    return new Response("not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  },
};
