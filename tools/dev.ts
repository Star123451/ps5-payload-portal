/** Local portal: builds web/ on each page load and stands in for the Worker, R2, D1 and the PS5. */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join, normalize } from "node:path";
import { parseArgs } from "node:util";
import type { CatalogItem } from "../web/src/types";
import { handleReports, type D1Database, type D1PreparedStatement, type ReportsEnv } from "../worker/reports";
import { createMock } from "./mock-loader";

const HELP = `Usage: bun tools/dev.ts [options]

  --port N      port to serve on (default 8787, 0 picks a free one)
  --sample      add invented firmware reports, reviewed and community
  --no-reports  answer 503 when the page asks for community reports
  --many        serve 60 generated payloads instead of catalog.json
  --saved       start with three saved payloads, one of them outdated
  --icon        start with the home screen icon already installed
  --no-loader   act like a console whose loader isn't running
  --slow        slow down the loader's output
  --fail        make every payload fail to start
  --fail-only ID     make only this payload fail to start
  --download-ms N    make the loader spend N ms on each download; over 10000 outlasts the page's listening

The page's calls to port 9021 go to this server's own mock loader, so several can run at once.
Open it with a "PlayStation 5/14.00" user agent to get the console view.`;

const { values: flags } = parseArgs({
  args: process.argv.slice(2),
  options: {
    port: { type: "string", default: "8787" },
    sample: { type: "boolean", default: false },
    "no-reports": { type: "boolean", default: false },
    many: { type: "boolean", default: false },
    saved: { type: "boolean", default: false },
    icon: { type: "boolean", default: false },
    "no-loader": { type: "boolean", default: false },
    slow: { type: "boolean", default: false },
    fail: { type: "boolean", default: false },
    "fail-only": { type: "string" },
    "download-ms": { type: "string", default: "0" },
    help: { type: "boolean", default: false },
  },
});
if (flags.help) {
  console.log(HELP);
  process.exit(0);
}

const ROOT = join(import.meta.dir, "..");
const HELPERS = ["saver.elf", "icon.elf", "portal.elf"];
const FIRMWARE = "14.00";
const generated = new Map<string, Uint8Array<ArrayBuffer>>();

function generateFile(name: string, size: number): { file: string; sha256: string; size: number } {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(`\x7fELF ${name}`));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const file = `${name}-${hash.slice(0, 16)}.elf`;
  generated.set(file, bytes);
  return { file, sha256: hash, size };
}

function generateCatalog(): CatalogItem[] {
  const first = ["Save", "Package", "Network", "Controller", "Trophy", "Disc", "Theme", "Memory", "Update", "Remote"];
  const second = ["Manager", "Browser", "Monitor", "Server", "Toolbox", "Backup and Restore Utility"];
  const categories: CatalogItem["category"][] = ["files", "games", "networking", "system", "utilities"];
  return Array.from({ length: 60 }, (_, i) => {
    const name = `${first[i % 10]} ${second[Math.floor(i / 10)]}`;
    const id = name.toLowerCase().replaceAll(" ", "-");
    const { file, ...hashed } = generateFile(id, 40_000 + i * 9_000);
    const url = `https://github.com/example/${id}/releases/download/v1.${i}/${id}.elf`;
    return {
      id,
      name,
      description: i % 7 === 0
        ? "A generated entry with a long description, to show how the page copes when an author explains every feature, setting and limitation in one go."
        : `Generated entry ${i + 1} for testing long lists.`,
      category: categories[i % 5],
      source: `https://github.com/example/${id}`,
      license: i % 6 === 0 ? null : "GPL-3.0",
      ...(i % 3 === 0 && { webPort: 8000 + i }),
      ...(i % 4 === 0 && { notes: i % 8 === 0
        ? "Close any running game before you start this one. It changes system files, so back up your saves first, and restart the console if the menu stops responding afterwards."
        : "Close any running game before you start this one." }),
      release: { version: `v1.${i}`, url, ...hashed },
      firmware: [],
      file,
    };
  });
}

/** Cycles through every kind of firmware answer so each one is on screen near the top of the list. */
function addSampleReports(catalog: CatalogItem[], db: Database): void {
  const votes = db.prepare("INSERT INTO votes (network, wide_range, payload, firmware, result, updated_at) VALUES (?, ?, ?, ?, ?, 0)");
  const vote = (item: CatalogItem, firmware: string, works: number, broken: number) => {
    for (let i = 0; i < works + broken; i++) {
      votes.run(`sample-${i}`, `sample-${i}`, `${item.id}@${item.release.version}`, firmware, i < works ? "works" : "broken");
    }
  };
  const review = (item: CatalogItem, version: string, status: "works" | "partial" | "broken", payload = item.release.version) =>
    item.firmware.push({ version, status, payload, evidence: `${item.source}/issues/1` });

  catalog.forEach((item, i) => {
    item.firmware = [];
    switch (i % 9) {
      case 0: review(item, FIRMWARE, "partial"); break;
      case 2: review(item, FIRMWARE, "works"); vote(item, FIRMWARE, 41, 1); break;
      case 3: vote(item, FIRMWARE, 22, 3); vote(item, "12.00", 9, 0); review(item, "13.20", "works"); break;
      case 4: {
        review(item, FIRMWARE, "works", "v0.0.1");
        item.fallback = { version: "v0.0.1", url: `${item.source}/releases/download/v0.0.1/${item.id}.elf`, ...generateFile(item.id, 90_000) };
        break;
      }
      case 5: vote(item, FIRMWARE, 4, 11); break;
      case 6: review(item, FIRMWARE, "broken"); break;
      case 7: vote(item, FIRMWARE, 17, 0); break;
    }
  });
}

/** The slice of D1 the reports handler uses, backed by an in-memory database. */
function asD1(db: Database): D1Database {
  const statement = (query: string, values: SQLQueryBindings[] = []): D1PreparedStatement => ({
    bind: (...next) => statement(query, next as SQLQueryBindings[]),
    first: async <T>() => db.query(query).get(...values) as T | null,
    all: async <T>() => ({ results: db.query(query).all(...values) as T[] }),
  });
  return {
    prepare: (query) => statement(query),
    // One after the other, because the handler's statements read changes() of the one before.
    async batch(statements) {
      const results = [];
      for (const each of statements) {
        await each.all();
        results.push({ meta: db.query("SELECT changes() AS changes").get() as { changes: number } });
      }
      return results;
    },
  };
}

const catalog: CatalogItem[] = flags.many ? generateCatalog() : await Bun.file(join(ROOT, "catalog.json")).json();
const db = new Database(":memory:");
db.exec(await Bun.file(join(ROOT, "worker/schema.sql")).text());
if (flags.sample) addSampleReports(catalog, db);

const env: ReportsEnv = {
  DB: asD1(db),
  PAYLOADS: { get: async () => null },
  ASSETS: { fetch: async () => Response.json(catalog) },
  MIN_NETWORKS: "5",
  VOTE_SECRET: "local development only",
};

const failOnly = flags["fail-only"];
if (failOnly && !catalog.some(({ id }) => id === failOnly)) {
  console.error(`--fail-only: no payload is called ${failOnly}. Known: ${catalog.map(({ id }) => id).join(", ")}`);
  process.exit(1);
}

const itemOf = (fileName: string) => catalog.find((entry) => fileName.startsWith(entry.id));

/** Invented output, since the mock would otherwise echo the file's bytes. */
function sampleOutput(fileName: string) {
  const item = itemOf(fileName);
  if (!item) return undefined;
  const last = item.webPort ? `listening on port ${item.webPort}` : "ready";
  return {
    text: `[${item.id}] sample output from tools/dev.ts\n[${item.id}] starting\n[${item.id}] ${last}\n`,
    keepsRunning: item.webPort !== undefined || item.category === "networking",
  };
}

const mock = flags["no-loader"] ? null : createMock({
  port: 0,
  slow: flags.slow,
  fail: failOnly ? (fileName) => itemOf(fileName)?.id === failOnly : flags.fail,
  downloadMs: Number(flags["download-ms"]),
  icon: flags.icon ? "installed" : undefined,
  output: sampleOutput,
});

/** Sends the page's elfldr calls to this server; a real loader on port 9021 is never contacted. */
const SHIM = `const realFetch = window.fetch;
window.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  if (url.port !== "9021") return realFetch(input, init);
  return realFetch("/__loader/" + url.search, { signal: init?.signal }).then((response) => {
    if (response.headers.has("x-no-loader")) throw new TypeError("Failed to fetch");
    return response;
  });
};`;

let site = new Map<string, Blob>();

async function buildSite(): Promise<Response> {
  try {
    const built = await Bun.build({ entrypoints: [join(ROOT, "web/index.html")] });
    site = new Map(built.outputs.map((output) => [normalize(`/${output.path}`), output]));
  } catch (error) {
    const details = error instanceof AggregateError ? error.errors.map(String).join("\n") : String(error);
    console.error(details);
    return new Response(`web/ didn't build:\n\n${details}`, { status: 500 });
  }
  const html = await site.get("/index.html")!.text();
  return new Response(html.replace(/<head[^>]*>/i, '$&<script src="/__dev.js"></script>'), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

async function file(path: string): Promise<Response> {
  const body = Bun.file(path);
  return (await body.exists()) ? new Response(body) : new Response("not found", { status: 404 });
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(flags.port),
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (pathname === "/" || pathname === "/index.html") return buildSite();
    if (pathname === "/__dev.js") return new Response(SHIM, { headers: { "content-type": "text/javascript" } });
    if (pathname === "/__loader/") {
      if (!mock) return new Response(null, { headers: { "x-no-loader": "1" } });
      return fetch(`http://127.0.0.1:${mock.port}/${url.search}`, { signal: request.signal });
    }
    if (pathname === "/icon.svg") return file(join(ROOT, "helpers/icon/icon0.svg"));
    if (pathname === "/catalog.json") return Response.json(catalog);
    if (pathname === "/api/reports") {
      if (flags["no-reports"] && request.method === "GET") return Response.json({ error: "reports unavailable" }, { status: 503 });
      const headers = new Headers(request.headers);
      headers.set("cf-connecting-ip", "203.0.113.7");
      return handleReports(new Request(request, { headers }), env);
    }
    const name = /^\/p\/([a-z0-9][a-z0-9._-]*\.elf)$/.exec(pathname)?.[1];
    if (name) {
      const bytes = generated.get(name);
      if (bytes) return new Response(bytes);
      return file(join(ROOT, HELPERS.includes(name) ? "helpers/bin" : "dist", name));
    }
    const output = site.get(pathname);
    if (output) return new Response(output);
    return file(join(ROOT, "web", normalize(decodeURIComponent(pathname))));
  },
});

if (flags.saved && mock) {
  const save = async (id: string, version: string, hash: string, name: string) => {
    const payload = `http://127.0.0.1:${server.port}/p/saver.elf?args=${encodeURIComponent(`save ${id} ${version} ${hash} http://127.0.0.1:${server.port}/p/${name}`)}`;
    const response = await fetch(`http://127.0.0.1:${mock.port}/?uri=${encodeURIComponent(payload)}`);
    const text = await response.text();
    if (!text.includes("[saver] OK: saved")) throw new Error(`couldn't save ${id}: ${text}`);
  };
  const [outdated, ...current] = catalog.filter((item) => item.file).slice(2, 5);
  const old = generateFile(`${outdated.id}-old`, 150_000);
  await save(outdated.id, "v0.0.1", old.sha256, old.file);
  for (const item of current) await save(item.id, item.release.version, item.release.sha256, item.file!);
}

console.log(`Payload Portal on http://127.0.0.1:${server.port}/ (${catalog.length} payloads, ${mock ? "mock loader ready" : "no loader"})`);
