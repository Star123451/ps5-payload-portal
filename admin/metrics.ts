// Read-only tables over the anonymous daily counters in the metrics table (see worker/metrics.ts).
// Every query covers at most 30 days and returns at most ROW_LIMIT rows.

import type { AdminDB } from "./index";
import { esc, layout } from "./page";

export const PERIODS = [1, 7, 30] as const;
export type Period = (typeof PERIODS)[number];

const DAY_MS = 86_400_000;
const ROW_LIMIT = 200;
/** A rate from fewer attempts than this says more about chance than about the payload. */
const MIN_ATTEMPTS = 5;

interface UsageRow {
  /** Payload@version on the dashboard, firmware on a payload's own page. */
  label: string;
  runs: number;
  runsStarted: number;
  runsUnknown: number;
  runsFailed: number;
  savedRuns: number;
  savedRunsStarted: number;
  savedRunsUnknown: number;
  savedRunsFailed: number;
  saves: number;
  savesDone: number;
  savesUnknown: number;
  savesFailed: number;
  deletes: number;
  deletesDone: number;
  deletesUnknown: number;
  deletesFailed: number;
}

interface VisitRow {
  firmware: string;
  device: string;
  visits: number;
  ready: number;
  failed: number;
  notSet: number;
}

interface WebPageRow {
  payload: string;
  firmware: string;
  ready: number;
  noAnswer: number;
}

interface IconRow {
  event: string;
  total: number;
  done: number;
  unknown: number;
  failed: number;
}

interface ReasonRow {
  event: string;
  firmware: string;
  reason: string;
  n: number;
}

export interface Metrics {
  usage: UsageRow[];
  visits: VisitRow[];
  webPages: WebPageRow[];
  icons: IconRow[];
}

export interface PayloadMetrics {
  usage: UsageRow[];
  reasons: ReasonRow[];
}

export function parsePeriod(value: string | null): Period {
  return PERIODS.find((days) => String(days) === value) ?? 1;
}

const sum = (condition: string) => `SUM(CASE WHEN ${condition} THEN n ELSE 0 END)`;

const launchSums = (event: string, name: string) => `
  ${sum(`event = '${event}'`)} AS ${name},
  ${sum(`event = '${event}' AND outcome IN ('finished', 'running')`)} AS ${name}Started,
  ${sum(`event = '${event}' AND outcome IN ('silent', 'left')`)} AS ${name}Unknown,
  ${sum(`event = '${event}' AND outcome LIKE 'failed:%'`)} AS ${name}Failed`;

const taskSums = (event: string, name: string) => `
  ${sum(`event = '${event}'`)} AS ${name},
  ${sum(`event = '${event}' AND outcome = 'finished'`)} AS ${name}Done,
  ${sum(`event = '${event}' AND outcome = 'left'`)} AS ${name}Unknown,
  ${sum(`event = '${event}' AND outcome LIKE 'failed:%'`)} AS ${name}Failed`;

const usageSql = (label: "payload" | "firmware", filter = "") => `
  SELECT ${label} AS label, ${launchSums("run", "runs")}, ${launchSums("run-saved", "savedRuns")},
    ${taskSums("save", "saves")}, ${taskSums("remove", "deletes")}
  FROM metrics
  WHERE day BETWEEN ? AND ? AND event IN ('run', 'run-saved', 'save', 'remove') ${filter}
  GROUP BY ${label}
  ORDER BY runs + saves DESC, savedRuns DESC, label
  LIMIT ${ROW_LIMIT}`;

const VISITS_SQL = `
  SELECT firmware, device, SUM(n) AS visits,
    ${sum("outcome = 'ready'")} AS ready,
    ${sum("outcome = 'failed'")} AS failed,
    ${sum("outcome = 'not-set'")} AS notSet
  FROM metrics
  WHERE day BETWEEN ? AND ? AND event = 'visit'
  GROUP BY firmware, device
  ORDER BY visits DESC, firmware, device
  LIMIT ${ROW_LIMIT}`;

const WEB_PAGES_SQL = `
  SELECT payload, firmware,
    ${sum("outcome = 'ready'")} AS ready,
    ${sum("outcome = 'no-answer'")} AS noAnswer
  FROM metrics
  WHERE day BETWEEN ? AND ? AND event = 'web-page'
  GROUP BY payload, firmware
  ORDER BY noAnswer DESC, ready DESC, payload, firmware
  LIMIT ${ROW_LIMIT}`;

const ICONS_SQL = `
  SELECT event, SUM(n) AS total,
    ${sum("outcome = 'finished'")} AS done,
    ${sum("outcome = 'left'")} AS unknown,
    ${sum("outcome LIKE 'failed:%'")} AS failed
  FROM metrics
  WHERE day BETWEEN ? AND ? AND event IN ('add-icon', 'remove-icon')
  GROUP BY event
  ORDER BY event
  LIMIT ${ROW_LIMIT}`;

const REASONS_SQL = `
  SELECT event, firmware, substr(outcome, 8) AS reason, SUM(n) AS n
  FROM metrics
  WHERE day BETWEEN ? AND ? AND payload = ? AND outcome LIKE 'failed:%'
  GROUP BY event, firmware, outcome
  ORDER BY SUM(n) DESC, event, firmware, reason
  LIMIT ${ROW_LIMIT}`;

function days(period: Period, now: number): [from: string, to: string] {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return [day(now - (period - 1) * DAY_MS), day(now)];
}

/** The admin site can be deployed before worker/schema.sql is applied. Resolves to null then. */
async function unlessMissing<T>(load: Promise<T>): Promise<T | null> {
  try {
    return await load;
  } catch (error) {
    if (/no such table: metrics/.test(String(error))) return null;
    throw error;
  }
}

async function rows<T>(db: AdminDB, sql: string, ...args: string[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...args).all<T>()).results;
}

export function loadMetrics(db: AdminDB, period: Period, now: number): Promise<Metrics | null> {
  const range = days(period, now);
  return unlessMissing(
    Promise.all([
      rows<UsageRow>(db, usageSql("payload"), ...range),
      rows<VisitRow>(db, VISITS_SQL, ...range),
      rows<WebPageRow>(db, WEB_PAGES_SQL, ...range),
      rows<IconRow>(db, ICONS_SQL, ...range),
    ]).then(([usage, visits, webPages, icons]) => ({ usage, visits, webPages, icons })),
  );
}

export function loadPayloadMetrics(db: AdminDB, payload: string, period: Period, now: number): Promise<PayloadMetrics | null> {
  const range = days(period, now);
  return unlessMissing(
    Promise.all([
      rows<UsageRow>(db, usageSql("firmware", "AND payload = ?"), ...range, payload),
      rows<ReasonRow>(db, REASONS_SQL, ...range, payload),
    ]).then(([usage, reasons]) => ({ usage, reasons })),
  );
}

const EVENT_NAMES: Record<string, string> = {
  run: "Run",
  "run-saved": "Run of saved copy",
  save: "Save",
  remove: "Delete",
  "add-icon": "Add icon",
  "remove-icon": "Remove icon",
};

const RUN_UNKNOWN = "Unknown: no output or page left";
const TASK_UNKNOWN = "Unknown: page left";

const NOTE = `<p class="muted">Browsers report these numbers about themselves, so they can be faked. Days are UTC. Rates need at least ${MIN_ATTEMPTS} attempts.</p>`;
const MISSING = `<p class="warn">The metrics table doesn't exist yet. Apply worker/schema.sql to create it.</p>`;

const cell = (value: string | number) => (typeof value === "number" ? `<td class="num">${value}</td>` : `<td>${esc(value)}</td>`);
const firmwareName = (firmware: string) => firmware || "unknown";

function rate(part: number, whole: number): string {
  return `<td class="num">${whole < MIN_ATTEMPTS ? "–" : `${Math.round((part / whole) * 100)}%`}</td>`;
}

function table(head: string, body: string[]): string {
  if (!body.length) return `<p class="muted">Nothing counted in this period.</p>`;
  const cut = body.length === ROW_LIMIT ? `<p class="muted">Only the first ${ROW_LIMIT} rows are shown.</p>` : "";
  return `<table>${head}${body.map((row) => `<tr>${row}</tr>`).join("")}</table>${cut}`;
}

const headings = (...names: string[]) => `<tr>${names.map((name) => `<th>${esc(name)}</th>`).join("")}</tr>`;

function href(period: Period, payload?: string): string {
  return esc(`/?days=${period}${payload === undefined ? "" : `&payload=${encodeURIComponent(payload)}`}`);
}

function periodLinks(current: Period, payload?: string): string {
  const links = PERIODS.map((days) => {
    const name = days === 1 ? "Today" : `${days} days`;
    return days === current ? `<strong>${name}</strong>` : `<a href="${href(days, payload)}">${name}</a>`;
  });
  return `<p>${links.join(" | ")}</p>`;
}

function usageTable(label: string, usage: UsageRow[], renderLabel: (label: string) => string): string {
  const head =
    `<tr><th rowspan="2">${esc(label)}</th><th colspan="5">Runs</th><th colspan="4">Runs of saved copies</th><th colspan="4">Saves</th><th colspan="4">Deletes</th></tr>` +
    headings(
      ...["Total", "Started", RUN_UNKNOWN, "Failed", "Success"],
      ...["Total", "Started", RUN_UNKNOWN, "Failed"],
      ...["Total", "Saved", TASK_UNKNOWN, "Failed"],
      ...["Total", "Deleted", TASK_UNKNOWN, "Failed"],
    );
  return table(
    head,
    usage.map(
      (u) =>
        `<td>${renderLabel(u.label)}</td>` +
        [u.runs, u.runsStarted, u.runsUnknown, u.runsFailed].map(cell).join("") +
        rate(u.runsStarted, u.runsStarted + u.runsFailed) +
        [u.savedRuns, u.savedRunsStarted, u.savedRunsUnknown, u.savedRunsFailed, u.saves, u.savesDone, u.savesUnknown, u.savesFailed].map(cell).join("") +
        [u.deletes, u.deletesDone, u.deletesUnknown, u.deletesFailed].map(cell).join(""),
    ),
  );
}

export function renderMetrics(metrics: Metrics | null, period: Period): string {
  const title = "<h2>Runs and saves by payload</h2>";
  if (!metrics) return title + MISSING;
  const { usage, visits, webPages, icons } = metrics;
  return (
    title +
    periodLinks(period) +
    NOTE +
    usageTable("Payload@version", usage, (payload) => `<a href="${href(period, payload)}">${esc(payload)}</a>`) +
    `<h2>Visits by firmware and device</h2><p class="muted">Loader found leaves out visits with no console address set.</p>` +
    table(
      headings("Firmware", "Device", "Visits", "Loader ready", "Loader failed", "No address", "Loader found"),
      visits.map((v) => [firmwareName(v.firmware), v.device, v.visits, v.ready, v.failed, v.notSet].map(cell).join("") + rate(v.ready, v.ready + v.failed)),
    ) +
    `<h2>Payload web pages</h2>` +
    table(
      headings("Payload@version", "Firmware", "Answered", "Never answered", "Never answered rate"),
      webPages.map((w) => [w.payload, firmwareName(w.firmware), w.ready, w.noAnswer].map(cell).join("") + rate(w.noAnswer, w.ready + w.noAnswer)),
    ) +
    `<h2>Home screen icon</h2>` +
    table(
      headings("Action", "Total", "Done", TASK_UNKNOWN, "Failed"),
      icons.map((i) => [EVENT_NAMES[i.event] ?? i.event, i.total, i.done, i.unknown, i.failed].map(cell).join("")),
    )
  );
}

export function renderPayloadMetrics(payload: string, metrics: PayloadMetrics | null, period: Period): string {
  const body = metrics
    ? periodLinks(period, payload) +
      NOTE +
      `<h2>By firmware</h2>` +
      usageTable("Firmware", metrics.usage, (firmware) => esc(firmwareName(firmware))) +
      `<h2>Failure reasons</h2>` +
      table(
        headings("Action", "Firmware", "Reason", "Count"),
        metrics.reasons.map((r) => [EVENT_NAMES[r.event] ?? r.event, firmwareName(r.firmware), r.reason, r.n].map(cell).join("")),
      )
    : MISSING;
  return layout(payload, `<h1>${esc(payload)}</h1><p><a href="${href(period)}">Dashboard</a></p>${body}`);
}
