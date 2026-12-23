const PAYLOAD_PATH = /^\/p\/([a-z0-9][a-z0-9._-]*\.elf)$/;
const MAX_LOG_BYTES = 64 * 1024;

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (request.method === "POST" && pathname === "/log") {
      const length = Number(request.headers.get("content-length"));
      if (!length || length > MAX_LOG_BYTES) return new Response("bad log size\n", { status: 413 });
      // One fixed key, so this public endpoint can't grow storage.
      await env.PAYLOADS.put("last-log.txt", await request.text());
      return new Response("ok\n");
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed\n", { status: 405, headers: { Allow: "GET, HEAD" } });
    }

    const key = PAYLOAD_PATH.exec(pathname)?.[1];
    const object = key ? await env.PAYLOADS.get(key) : null;
    if (!object) return new Response("not found\n", { status: 404 });

    console.log("payload", key, object.size, request.headers.get("user-agent"));

    // elfldr sizes its buffer from Content-Length and can't decode compressed bodies.
    return new Response(request.method === "HEAD" ? null : object.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(object.size),
        "Cache-Control": "no-store, no-transform",
      },
    });
  },
} satisfies ExportedHandler<Env>;
