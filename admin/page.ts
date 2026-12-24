// Server-rendered admin pages. No scripts: every form is a plain POST. All dynamic text goes through esc().

export const HTML_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export interface GroupRow {
  payload: string;
  firmware: string;
  works: number;
  broken: number;
  networks: number;
  wideRanges: number;
}

export interface EventRow {
  network: string;
  payload: string;
  firmware: string;
  asn: number;
  kind: string;
  created_at: number;
}

export interface WideRow {
  wide: string;
  networks: number;
}

export interface AuditRow {
  who: string;
  action: string;
  target: string;
  rows_removed: number;
  created_at: number;
}

export interface ReleaseRow {
  payload: string;
  sha256: string;
  url: string;
  newest: boolean;
}

export interface BlockedRow {
  sha256: string;
  payload: string;
  created_at: number;
}

export interface Dashboard {
  email: string;
  /** Null when the live catalog can't be read. */
  releases: ReleaseRow[] | null;
  blocked: BlockedRow[];
  totals: { votes: number; networks: number };
  minNetworks: number;
  groups: GroupRow[];
  wides: WideRow[];
  events: EventRow[];
  audit: AuditRow[];
}

export function esc(value: string | number): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
body{font:14px/1.4 system-ui,sans-serif;margin:24px;color:#111;background:#fafafa}
h1{font-size:20px}h2{font-size:16px;margin-top:28px}
table{border-collapse:collapse;margin-top:8px}
th,td{border:1px solid #ccc;padding:4px 8px;text-align:left;vertical-align:top}
th{background:#eee}
.num{text-align:right}
.warn{color:#8a5a00}
.danger{color:#fff;background:#b00020;border:0;padding:4px 10px;cursor:pointer}
form{margin:0}
.muted{color:#666}
code{font-size:12px}
`;

function shortHash(h: string): string {
  return `${h.slice(0, 12)}…`;
}

function when(ms: number): string {
  return new Date(ms).toISOString();
}

export function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow">` +
    `<title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

function hidden(name: string, value: string): string {
  return `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
}

function renderReleases(releases: ReleaseRow[] | null, blocked: BlockedRow[]): string {
  const hashes = new Set(blocked.map((b) => b.sha256));
  const rows = (releases ?? [])
    .map(
      (r) =>
        `<tr><td>${esc(r.payload)}</td><td>${r.newest ? "Newest" : "Last tested"}</td><td><a href="${esc(r.url)}" rel="noreferrer">File</a></td>` +
        `<td><code title="${esc(r.sha256)}">${esc(shortHash(r.sha256))}</code></td><td>` +
        (hashes.has(r.sha256)
          ? `<span class="warn">Blocked</span>`
          : `<form method="post" action="/action">${hidden("action", "block")}${hidden("sha256", r.sha256)}<button class="danger">Block</button></form>`) +
        `</td></tr>`,
    )
    .join("");
  const list = blocked
    .map(
      (b) =>
        `<tr><td>${esc(when(b.created_at))}</td><td>${esc(b.payload)}</td><td><code title="${esc(b.sha256)}">${esc(shortHash(b.sha256))}</code></td><td>` +
        `<form method="post" action="/action">${hidden("action", "unblock")}${hidden("sha256", b.sha256)}<button>Unblock</button></form></td></tr>`,
    )
    .join("");
  return (
    `<h2>Published versions</h2>` +
    (releases
      ? `<table><tr><th>Payload@version</th><th>Role</th><th>Source</th><th>SHA-256</th><th>Action</th></tr>${rows}</table>`
      : `<p class="warn">The live catalog can't be read right now.</p>`) +
    `<h2>Blocked files</h2>` +
    (blocked.length ? `<table><tr><th>When</th><th>Payload@version</th><th>SHA-256</th><th>Action</th></tr>${list}</table>` : `<p class="muted">None.</p>`)
  );
}

/** `metrics` is finished HTML from admin/metrics.ts. */
export function renderDashboard(d: Dashboard, metrics: string): string {
  const groups = d.groups
    .map((g) => {
      const status = g.networks < d.minNetworks ? `<span class="warn">below public threshold (${d.minNetworks})</span>` : "public";
      return `<tr><td>${esc(g.payload)}</td><td>${esc(g.firmware)}</td><td class="num">${g.works}</td><td class="num">${g.broken}</td>` +
        `<td class="num">${g.networks}</td><td class="num">${g.wideRanges}</td><td>${status}</td><td>` +
        `<form method="post" action="/action">${hidden("action", "version")}${hidden("payload", g.payload)}${hidden("firmware", g.firmware)}` +
        `<button class="danger">Delete votes</button></form></td></tr>`;
    })
    .join("");

  const wides = d.wides
    .map(
      (w) =>
        `<tr><td><code title="${esc(w.wide)}">${esc(shortHash(w.wide))}</code></td><td class="num">${w.networks}</td><td>` +
        `<form method="post" action="/action">${hidden("action", "wide")}${hidden("wide", w.wide)}` +
        `<button class="danger">Delete votes</button></form></td></tr>`,
    )
    .join("");

  const events = d.events
    .map(
      (e) =>
        `<tr><td>${esc(when(e.created_at))}</td><td><code title="${esc(e.network)}">${esc(shortHash(e.network))}</code></td>` +
        `<td>${esc(e.payload)}</td><td>${esc(e.firmware)}</td><td class="num">${e.asn}</td><td>${esc(e.kind)}</td><td>` +
        `<form method="post" action="/action">${hidden("action", "network")}${hidden("network", e.network)}` +
        `<button class="danger">Delete network</button></form></td></tr>`,
    )
    .join("");

  const audit = d.audit
    .map(
      (a) =>
        `<tr><td>${esc(when(a.created_at))}</td><td>${esc(a.who)}</td><td>${esc(a.action)}</td><td><code>${esc(a.target)}</code></td>` +
        `<td class="num">${a.rows_removed}</td></tr>`,
    )
    .join("");

  const body =
    `<h1>Payload Portal admin</h1><p class="muted">Signed in as ${esc(d.email)}</p>` +
    metrics +
    renderReleases(d.releases, d.blocked) +
    `<h2>Community votes</h2><p>${d.totals.votes} votes from ${d.totals.networks} networks.</p>` +
    `<h2>Votes by payload and firmware</h2>` +
    `<table><tr><th>Payload@version</th><th>Firmware</th><th>Works</th><th>Broken</th><th>Networks</th><th>Wide ranges</th><th>Status</th><th>Action</th></tr>${groups}</table>` +
    `<h2>Wide ranges</h2>` +
    `<table><tr><th>Wide range</th><th>Networks</th><th>Action</th></tr>${wides}</table>` +
    `<h2>Last 100 vote events</h2>` +
    `<table><tr><th>When</th><th>Network</th><th>Payload@version</th><th>Firmware</th><th>ASN</th><th>Kind</th><th>Action</th></tr>${events}</table>` +
    `<h2>Audit log (last 50)</h2>` +
    `<table><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Rows removed</th></tr>${audit}</table>`;
  return layout("Payload Portal admin", body);
}

// Confirmation step: the same form re-posted with confirm=yes. Nothing changes on this page.
export function renderConfirm(summary: string, fields: Record<string, string>, { title, button } = { title: "Confirm deletion", button: "Yes, delete" }): string {
  const inputs = Object.entries(fields)
    .map(([k, v]) => hidden(k, v))
    .join("");
  const body =
    `<h1>${esc(title)}</h1><p>${esc(summary)}</p>` +
    `<form method="post" action="/action">${inputs}${hidden("confirm", "yes")}<button class="danger">${esc(button)}</button></form>` +
    `<p><a href="/">Cancel</a></p>`;
  return layout(title, body);
}

export function renderResult(message: string): string {
  return layout("Done", `<h1>Done</h1><p>${esc(message)}</p><p><a href="/">Back to dashboard</a></p>`);
}

export function renderNotFound(): string {
  return layout("Not found", `<h1>Not found</h1><p><a href="/">Dashboard</a></p>`);
}

export function renderError(message: string): string {
  return layout("Rejected", `<h1>Rejected</h1><p>${esc(message)}</p><p><a href="/">Dashboard</a></p>`);
}
