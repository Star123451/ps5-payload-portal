// Usage: bun tools/catalog.ts <command>
//
//   check            validate every payloads/*.json file, offline
//   pin [id...]      point entries at their latest GitHub release and record its hash
//   build <dir>      download every payload, verify it, and write the files plus catalog.json
import { mkdir, readdir } from "node:fs/promises";

const PAYLOAD_DIR = new URL("../payloads/", import.meta.url).pathname;
const CATEGORIES = ["files", "games", "networking", "system", "utilities"];
const FIRMWARE_STATUSES = ["works", "partial", "broken"];
// Licenses that allow us to host the binary ourselves. Anything else is only linked.
const REDISTRIBUTABLE = ["AGPL-3.0", "Apache-2.0", "GPL-3.0", "MIT"];
const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];

interface Release {
  version: string;
  url: string;
  size: number;
  sha256: string;
}

interface FirmwareReport {
  version: string;
  status: string;
  payload: string;
  evidence: string;
}

interface Payload {
  id: string;
  name: string;
  description: string;
  category: string;
  source: string;
  license: string | null;
  /** Regular expression matching the release asset to use. */
  asset: string;
  args?: string;
  /** Port of the payload's own web page, if it has one. */
  webPort?: number;
  notes?: string;
  release: Release | null;
  firmware: FirmwareReport[];
}

interface GitHubRelease {
  tag_name: string;
  assets: { name: string; size: number; digest: string | null; browser_download_url: string }[];
}

function problems(payload: Payload, fileName: string): string[] {
  const found: string[] = [];
  const expect = (ok: boolean, message: string) => {
    if (!ok) found.push(`${fileName}: ${message}`);
  };
  const isText = (value: unknown) => typeof value === "string" && value.trim().length > 0;

  expect(/^[a-z0-9][a-z0-9-]{0,63}$/.test(payload.id), "id must be lowercase letters, digits and dashes");
  expect(fileName === `${payload.id}.json`, "file name must match id");
  expect(isText(payload.name), "name is required");
  expect(isText(payload.description), "description is required");
  expect(CATEGORIES.includes(payload.category), `category must be one of ${CATEGORIES.join(", ")}`);
  expect(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(payload.source), "source must be a GitHub repository URL");
  expect(payload.license === null || isText(payload.license), "license must be an SPDX id or null");
  expect(isText(payload.asset), "asset is required");
  expect(payload.args === undefined || isText(payload.args), "args must be text when present");
  expect(
    payload.webPort === undefined || (Number.isInteger(payload.webPort) && payload.webPort > 0 && payload.webPort < 65536),
    "webPort must be a port number",
  );

  const { release } = payload;
  if (release) {
    // The on-console saver uses the version in a file name.
    expect(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(release.version), "release.version has unsupported characters");
    expect(release.url?.startsWith(`${payload.source}/releases/download/`), "release.url must be a release asset of source");
    expect(Number.isInteger(release.size) && release.size > 0, "release.size must be a positive integer");
    expect(/^[0-9a-f]{64}$/.test(release.sha256), "release.sha256 must be 64 lowercase hex digits");
  } else {
    expect(release === null, "release must be null until it is pinned");
  }

  expect(Array.isArray(payload.firmware), "firmware must be a list");
  for (const report of Array.isArray(payload.firmware) ? payload.firmware : []) {
    expect(/^\d{1,2}\.\d{2}$/.test(report.version), "firmware version must look like 14.00");
    expect(FIRMWARE_STATUSES.includes(report.status), `firmware status must be one of ${FIRMWARE_STATUSES.join(", ")}`);
    expect(isText(report.payload), "firmware report needs the payload version it applies to");
    expect(/^https:\/\//.test(report.evidence), "firmware report needs an evidence link");
  }
  return found;
}

async function loadAll(): Promise<Payload[]> {
  const files = (await readdir(PAYLOAD_DIR)).filter((name) => name.endsWith(".json")).sort();
  const found: string[] = [];
  const payloads: Payload[] = [];
  for (const name of files) {
    const payload: Payload = await Bun.file(PAYLOAD_DIR + name).json();
    found.push(...problems(payload, name));
    payloads.push(payload);
  }
  if (found.length) throw new Error(`invalid catalog:\n  ${found.join("\n  ")}`);
  return payloads;
}

async function download(url: string): Promise<{ bytes: Uint8Array; sha256: string }> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!ELF_MAGIC.every((byte, i) => bytes[i] === byte)) throw new Error(`${url}: not an ELF file`);
  return { bytes, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

async function pin(payload: Payload): Promise<void> {
  const repo = payload.source.replace("https://github.com/", "");
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error(`${payload.id}: GitHub returned HTTP ${response.status}`);
  const release = (await response.json()) as GitHubRelease;

  const pattern = new RegExp(`^(?:${payload.asset})$`);
  const matches = release.assets.filter((asset) => pattern.test(asset.name));
  if (matches.length !== 1) {
    throw new Error(`${payload.id}: ${matches.length} assets in ${release.tag_name} match ${payload.asset}, expected 1`);
  }
  const [asset] = matches;
  const { bytes, sha256 } = await download(asset.browser_download_url);
  if (asset.digest && asset.digest !== `sha256:${sha256}`) throw new Error(`${payload.id}: download does not match GitHub's digest`);

  const before = payload.release;
  if (before?.version === release.tag_name && before.sha256 !== sha256) {
    console.warn(`WARNING ${payload.id}: ${release.tag_name} was replaced upstream without a new version`);
  }
  payload.release = { version: release.tag_name, url: asset.browser_download_url, size: bytes.length, sha256 };
  const { release: pinned, firmware, ...details } = payload;
  await Bun.write(`${PAYLOAD_DIR}${payload.id}.json`, JSON.stringify({ ...details, release: pinned, firmware }, null, 2) + "\n");
  console.log(`${payload.id}: ${before?.version ?? "unpinned"} -> ${release.tag_name} (${sha256.slice(0, 12)})`);
}

async function build(payloads: Payload[], outDir: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const catalog = [];
  for (const { asset: _, release, ...details } of payloads) {
    if (!release) {
      console.log(`${details.id}: skipped, no release pinned`);
      continue;
    }
    const { bytes, sha256 } = await download(release.url);
    if (sha256 !== release.sha256 || bytes.length !== release.size) {
      throw new Error(`${details.id}: ${release.url} no longer matches the pinned hash`);
    }
    const hosted = details.license !== null && REDISTRIBUTABLE.includes(details.license);
    // The hash in the name means a published file never changes.
    const file = hosted ? `${details.id}-${sha256.slice(0, 16)}.elf` : null;
    if (file) await Bun.write(`${outDir}/${file}`, bytes);
    catalog.push({ ...details, release, file });
    console.log(`${details.id}: verified ${release.version}, ${hosted ? "hosted" : "linked"}`);
  }
  await Bun.write(`${outDir}/catalog.json`, JSON.stringify(catalog, null, 2) + "\n");
}

const [command, ...args] = process.argv.slice(2);
const payloads = await loadAll();

if (command === "check") {
  console.log(`${payloads.length} payloads valid`);
} else if (command === "pin") {
  const unknown = args.filter((id) => !payloads.some((payload) => payload.id === id));
  if (unknown.length) throw new Error(`unknown payloads: ${unknown.join(", ")}`);
  for (const payload of payloads) {
    if (!args.length || args.includes(payload.id)) await pin(payload);
  }
} else if (command === "build" && args.length === 1) {
  await build(payloads, args[0]);
} else {
  throw new Error("usage: bun tools/catalog.ts check | pin [id...] | build <dir>");
}
