/** What a valid catalog looks like. Shared by tools/catalog.ts, which writes it, and the Worker, which publishes it. */
import type { CatalogItem } from "../web/src/types";

export type Release = CatalogItem["release"];
export type Fallback = NonNullable<CatalogItem["fallback"]>;

/** An upstream release that failed a trust check, so the older pin stays until the owner looks at it. */
export interface UpdateBlocked {
  version: string;
  reason: string;
}

export type CatalogEntry = CatalogItem & { updateBlocked?: UpdateBlocked };

export const MAX_PAYLOAD_BYTES = 256 * 1024 * 1024;
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const MAX_ENTRIES = 500;
const CATEGORIES = ["files", "games", "networking", "system", "utilities"];
const FIRMWARE_STATUSES = ["works", "partial", "broken"];
// Licenses that allow us to host the binary ourselves. Anything else is only linked.
const REDISTRIBUTABLE = ["AGPL-3.0", "Apache-2.0", "GPL-3.0", "MIT"];
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];

export function isElf(bytes: Uint8Array | undefined): boolean {
  return bytes !== undefined && ELF_MAGIC.every((byte, i) => bytes[i] === byte);
}

/** The name we publish a file under, or null when its license only allows linking. A published name never changes content. */
export function hostedName(id: string, license: string | null, sha256: string): string | null {
  return license !== null && REDISTRIBUTABLE.includes(license) ? hashedName(id, sha256) : null;
}

function hashedName(id: string, sha256: string): string {
  return `${id}-${sha256.slice(0, 16)}.elf`;
}

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = 1000): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;
const matches = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);

function releaseProblems(release: unknown, source: unknown, label: string): string[] {
  if (!isObject(release)) return [`${label} must be an object`];
  const found: string[] = [];
  // The on-console saver uses the version in a file name.
  if (!matches(release.version, VERSION_RE)) found.push(`${label}.version has unsupported characters`);
  const prefix = `${source}/releases/download/`;
  if (typeof release.url !== "string" || !release.url.startsWith(prefix) || !/^[\w.%+~@-]+\/[\w.%+~@-]+$/.test(release.url.slice(prefix.length))) {
    found.push(`${label}.url must be a release asset of source`);
  }
  if (!Number.isInteger(release.size) || (release.size as number) <= 0 || (release.size as number) > MAX_PAYLOAD_BYTES) {
    found.push(`${label}.size must be a positive integer of at most ${MAX_PAYLOAD_BYTES}`);
  }
  if (!matches(release.sha256, /^[0-9a-f]{64}$/)) found.push(`${label}.sha256 must be 64 lowercase hex digits`);
  return found;
}

/** Rules for the fields that payloads/*.json and catalog.json have in common. A null release means not pinned yet. */
export function detailProblems(entry: unknown): string[] {
  if (!isObject(entry)) return ["must be an object"];
  const found: string[] = [];
  const expect = (ok: boolean, message: string) => {
    if (!ok) found.push(message);
  };

  const { id, release, fallback, updateBlocked, firmware } = entry;
  expect(matches(id, /^[a-z0-9][a-z0-9-]{0,63}$/), "id must be lowercase letters, digits and dashes");
  expect(isText(entry.name), "name is required");
  expect(isText(entry.description), "description is required");
  expect(CATEGORIES.includes(entry.category as string), `category must be one of ${CATEGORIES.join(", ")}`);
  expect(matches(entry.source, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/), "source must be a GitHub repository URL");
  expect(entry.license === null || isText(entry.license), "license must be an SPDX id or null");
  expect(entry.args === undefined || isText(entry.args), "args must be text when present");
  expect(entry.notes === undefined || isText(entry.notes), "notes must be text when present");
  const port = entry.webPort;
  expect(port === undefined || (Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536), "webPort must be a port number");

  if (release !== null) found.push(...releaseProblems(release, entry.source, "release"));

  if (fallback !== undefined) {
    found.push(...releaseProblems(fallback, entry.source, "fallback"));
    if (isObject(fallback)) {
      expect(fallback.file === null || fallback.file === hashedName(String(id), String(fallback.sha256)), "fallback.file doesn't match its hash");
      expect(!isObject(release) || fallback.version !== release.version, "fallback must be a different version from release");
    }
  }

  if (updateBlocked !== undefined) {
    expect(
      isObject(updateBlocked) && isText(updateBlocked.version, 64) && isText(updateBlocked.reason, 300),
      "updateBlocked needs a version and a reason",
    );
  }

  expect(Array.isArray(firmware), "firmware must be a list");
  for (const report of Array.isArray(firmware) ? (firmware as unknown[]) : []) {
    if (!isObject(report)) {
      found.push("firmware report must be an object");
      continue;
    }
    expect(matches(report.version, /^\d{1,2}\.\d{2}$/), "firmware version must look like 14.00");
    expect(FIRMWARE_STATUSES.includes(report.status as string), `firmware status must be one of ${FIRMWARE_STATUSES.join(", ")}`);
    expect(isText(report.payload), "firmware report needs the payload version it applies to");
    expect(matches(report.evidence, /^https:\/\//), "firmware report needs an evidence link");
  }
  return found;
}

/** Checks a whole catalog.json and returns it typed. Throws with every problem found. */
export function parseCatalog(value: unknown): CatalogEntry[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ENTRIES) {
    throw new Error(`invalid catalog: must be a list of 1 to ${MAX_ENTRIES} payloads`);
  }
  const found: string[] = [];
  const ids = new Set<unknown>();
  value.forEach((entry: unknown, i) => {
    const label = isObject(entry) && isText(entry.id, 64) ? entry.id : `entry ${i}`;
    const problems = detailProblems(entry);
    if (isObject(entry)) {
      if (ids.has(entry.id)) problems.push("id is used twice");
      ids.add(entry.id);
      if (entry.release === null) problems.push("release is required");
      // Only worth checking once the fields the name is made of are known to be valid.
      if (!problems.length) {
        const item = entry as unknown as CatalogEntry;
        if (item.file !== hostedName(item.id, item.license, item.release.sha256)) problems.push("file doesn't match its license and hash");
      }
    }
    found.push(...problems.map((problem) => `${label}: ${problem}`));
  });
  if (found.length) throw new Error(`invalid catalog:\n  ${found.join("\n  ")}`);
  return value as CatalogEntry[];
}
