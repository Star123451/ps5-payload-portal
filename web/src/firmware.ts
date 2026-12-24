import type { CatalogItem, CommunityReports } from "./types";

export type TestResult = CatalogItem["firmware"][number]["status"];

export interface VerifiedTest {
  result: TestResult;
  /** Link to the reviewed test. */
  evidence: string;
}

/** A reviewed test of another release. It says nothing certain about this one. */
export interface OlderTest extends VerifiedTest {
  payloadVersion: string;
}

export interface CommunityCount {
  works: number;
  broken: number;
}

export type FirmwareStatus =
  | ({ kind: "verified" } & VerifiedTest)
  | ({ kind: "community" } & CommunityCount)
  /** `firmware` is null when we don't know which one the visitor has. */
  | { kind: "untested"; firmware: string | null; older: OlderTest | null }
  /** Community reports didn't load, so "untested" would claim more than we know. */
  | { kind: "unavailable"; firmware: string; older: OlderTest | null };

export interface FirmwareRow {
  firmware: string;
  yours: boolean;
  verified: VerifiedTest | null;
  community: CommunityCount | null;
  older: OlderTest | null;
}

const RESULT_TEXT: Record<TestResult, string> = {
  works: "Works",
  partial: "Partly works",
  broken: "Doesn’t work",
};

const OLDER_TEXT: Record<TestResult, string> = {
  works: "Worked",
  partial: "Partly worked",
  broken: "Didn’t work",
};

const byVersion = new Intl.Collator("en", { numeric: true }).compare;

function rowFor(item: CatalogItem, reports: CommunityReports, firmware: string, yours: boolean): FirmwareRow {
  let verified: VerifiedTest | null = null;
  let older: OlderTest | null = null;
  for (const report of item.firmware) {
    if (report.version !== firmware) continue;
    const test = { result: report.status, evidence: report.evidence };
    if (report.payload === item.release.version) verified = test;
    else if (!older || byVersion(report.payload, older.payloadVersion) > 0) {
      older = { ...test, payloadVersion: report.payload };
    }
  }
  const count = reports[`${item.id}@${item.release.version}`]?.[firmware];
  const community = count && count.works + count.broken > 0 ? count : null;
  return { firmware, yours, verified, community, older };
}

export function firmwareStatus(
  item: CatalogItem,
  reports: CommunityReports,
  firmware: string | null,
  reportsFailed = false,
): FirmwareStatus {
  if (firmware === null) return { kind: "untested", firmware, older: null };
  const { verified, community, older } = rowFor(item, reports, firmware, true);
  if (verified) return { kind: "verified", ...verified };
  if (community) return { kind: "community", works: community.works, broken: community.broken };
  return { kind: reportsFailed ? "unavailable" : "untested", firmware, older };
}

/** Newest firmware first. Yours is always included, also when nobody has reported on it. */
export function firmwareRows(item: CatalogItem, reports: CommunityReports, yours: string | null): FirmwareRow[] {
  const firmwares = new Set(item.firmware.map((report) => report.version));
  const counts = reports[`${item.id}@${item.release.version}`] ?? {};
  for (const firmware in counts) {
    if (counts[firmware].works + counts[firmware].broken > 0) firmwares.add(firmware);
  }
  if (yours !== null) firmwares.add(yours);
  return [...firmwares]
    .sort((a, b) => byVersion(b, a))
    .map((firmware) => rowFor(item, reports, firmware, firmware === yours));
}

function atVersion(item: CatalogItem, { file, ...release }: NonNullable<CatalogItem["fallback"]>): CatalogItem {
  const { fallback: _, newer: __, ...rest } = item;
  return { ...rest, release, file };
}

/** The payload as it was at its fallback version, so running, voting and reports all name that version. */
export function fallbackItem(item: CatalogItem): CatalogItem | null {
  return item.fallback ? atVersion(item, item.fallback) : null;
}

/** The payload at the untested release that preferTested set aside. */
export function newerItem(item: CatalogItem): CatalogItem | null {
  return item.newer ? atVersion(item, item.newer) : null;
}

/** Until a reviewed report says the newest release works, people get the last version that has one and may choose the newest. */
export function preferTested(item: CatalogItem): CatalogItem {
  const works = (version: string) => item.firmware.some((report) => report.payload === version && report.status !== "broken");
  const tested = fallbackItem(item);
  if (!tested || works(item.release.version) || !works(tested.release.version)) return item;
  return { ...tested, newer: { ...item.release, file: item.file } };
}

/** What to say next to the offer to run the newer release. */
export function newerText(item: CatalogItem, reports: CommunityReports, firmware: string | null, reportsFailed = false): string | null {
  const newer = newerItem(item);
  if (!newer) return null;
  return newVersionWarning(newer, reports, firmware, reportsFailed) ?? `New version. ${statusText(firmwareStatus(newer, reports, firmware, reportsFailed)).primary}.`;
}

/**
 * Says that a release is newer than its reports. Null when it has a report for this firmware, or when no version was ever reported on,
 * because then it isn't the release that is new but the payload that is unknown.
 */
export function newVersionWarning(item: CatalogItem, reports: CommunityReports, firmware: string | null, reportsFailed = false): string | null {
  const { version } = item.release;
  // This is the older, tested version. The new one has its own warning.
  if (item.newer) return null;
  if (!item.fallback && !item.firmware.some((report) => report.payload !== version)) return null;
  if (firmware !== null) return firmwareStatus(item, reports, firmware, reportsFailed).kind === "untested" ? `New version, untested on ${firmware}.` : null;
  const known = reportsFailed || firmwareRows(item, reports, null).some((row) => row.verified || row.community);
  return known ? null : "New version, untested.";
}

const RESULT_VERB: Record<TestResult, string> = { works: "works", partial: "partly works", broken: "doesn’t work" };

/** What is known about the fallback, best for this firmware. It claims no more than one report says. */
export function fallbackText(item: CatalogItem, reports: CommunityReports, firmware: string | null, reportsFailed = false): string | null {
  const older = fallbackItem(item);
  if (!older) return null;
  const { version } = older.release;
  const describe = ({ firmware: on, verified, community }: FirmwareRow) =>
    verified ? `${version} ${RESULT_VERB[verified.result]} on ${on}, verified` : community ? `${community.works} of ${community.works + community.broken} say ${version} works on ${on}` : null;
  const rows = firmwareRows(older, reports, firmware);
  const yours = rows.find((row) => row.yours);
  const answer = yours && describe(yours);
  if (answer) return `${answer}.`;
  const elsewhere = rows.find((row) => row.verified?.result === "works") ?? rows.find((row) => row.community && row.community.works > row.community.broken);
  const untested = firmware === null ? "" : reportsFailed ? " Community reports didn't load." : ` Untested on ${firmware}.`;
  if (elsewhere) return `${describe(elsewhere)}.${untested}`;
  return reportsFailed ? `The reports for ${version} didn't load.` : firmware === null ? `${version} is the version before it.` : `${version} is untested on ${firmware} too.`;
}

export function communityText({ works, broken }: CommunityCount): string {
  return `${works} of ${works + broken} say it works`;
}

export function olderText(older: OlderTest): string {
  return `${OLDER_TEXT[older.result]} in ${older.payloadVersion}`;
}

export function statusText(status: FirmwareStatus): { primary: string; source: string | null } {
  if (status.kind === "verified") return { primary: RESULT_TEXT[status.result], source: "Verified" };
  if (status.kind === "community") return { primary: communityText(status), source: "Community" };
  if (status.firmware === null) return { primary: "Firmware not set", source: null };
  const primary = status.kind === "unavailable" ? "Reports unavailable" : "Untested";
  return { primary, source: status.older ? olderText(status.older) : null };
}

/** Splits a tally into lines. Neither side is ever rounded away. */
export function tallyLines({ works, broken }: CommunityCount, max: number): CommunityCount {
  const total = works + broken;
  if (total <= max) return { works, broken };
  const up = Math.round((works / total) * max);
  const worksLines = Math.min(Math.max(up, works > 0 ? 1 : 0), broken > 0 ? max - 1 : max);
  return { works: worksLines, broken: max - worksLines };
}

export function svg(tag: string, attributes: Record<string, string | number>): SVGElement {
  const element = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const name in attributes) element.setAttribute(name, String(attributes[name]));
  return element;
}

// The symbols are holes in the plate, so marks work on any background colour.
const PLATE: Record<TestResult, string> = {
  works: "M1 1h22v22H1zM4.9 13.5 10.4 19.200 19.100 8.400 16.800 6.500 10.200 14.700 7.100 11.400z",
  partial: "M1 1h22v22H1zM5.500 4 20 18.500V4z",
  broken: "M1 1h22v22H1zM6 8.100 9.900 12 6 15.900 8.100 18 12 14.100 15.900 18 18 15.900 14.100 12 18 8.100 15.900 6 12 9.900 8.100 6z",
};

/** Filled plate = verified, stacked lines = community, dashed ring = untested, question mark = unavailable. Needs firmware.css for its size and colours. */
export function statusMark(status: FirmwareStatus): SVGSVGElement {
  const mark = svg("svg", { class: `fw-mark fw-mark-${status.kind}`, viewBox: "0 0 24 24" }) as SVGSVGElement;
  if (status.kind === "untested") {
    mark.setAttribute("aria-hidden", "true");
    mark.append(
      svg("circle", { cx: 12, cy: 12, r: 10, fill: "none", stroke: "currentColor", "stroke-width": 2.5, "stroke-dasharray": "4.2 3.65" }),
    );
    return mark;
  }
  if (status.kind === "unavailable") {
    mark.setAttribute("aria-hidden", "true");
    mark.append(
      svg("path", { d: "M6.500 8a5.500 5.500 0 1 1 8.500 4.600c-2 1.300-3 2.200-3 4.200M12 21.500v.01", fill: "none", stroke: "currentColor", "stroke-width": 3, "stroke-linecap": "round" }),
    );
    return mark;
  }
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", statusText(status).source ?? "");
  if (status.kind === "verified") {
    mark.classList.add(`fw-is-${status.result}`);
    mark.append(svg("path", { d: PLATE[status.result], fill: "currentColor", "fill-rule": "evenodd" }));
    return mark;
  }
  const lines = tallyLines(status, 5);
  for (let i = 0; i < lines.works + lines.broken; i++) {
    const failed = i >= lines.works;
    mark.append(
      svg("rect", { class: failed ? "fw-is-broken" : "", x: failed ? 7 : 1, y: 2 + i * 4.5, width: failed ? 16 : 22, height: 2.5, fill: "currentColor" }),
    );
  }
  return mark;
}
