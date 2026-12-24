// Usage: bun tools/catalog.ts <command>
//
//   check                 validate payloads/*.json and that catalog.json matches them, offline
//   compile               write catalog.json from payloads/*.json, offline
//   pin [id...]           move entries to their latest GitHub release that is at least a day old, then compile
//   pin --accept <id...>  the same, but skip the wait and approve a changed license, an unusual size or a replaced release
//   build <dir>           download and verify every file in the catalog, and write the ones we host
//
// pin reads GITHUB_TOKEN from the environment if it is set. The catalog workflow runs it every hour.
import { mkdir, readdir } from "node:fs/promises";
import type { CatalogItem } from "../web/src/types";
import {
  detailProblems,
  hostedName,
  isElf,
  MAX_PAYLOAD_BYTES,
  parseCatalog,
  VERSION_RE,
  type CatalogEntry,
  type Fallback,
  type Release,
  type UpdateBlocked,
} from "../worker/catalog-rules";

const PAYLOAD_DIR = new URL("../payloads/", import.meta.url).pathname;
const CATALOG_FILE = new URL("../catalog.json", import.meta.url).pathname;
const PORTAL = "https://portal.mart.fyi";
const HOUR_MS = 3_600_000;
/** Gives developers and users time to notice and pull a release from a hijacked account before we publish it. */
const MIN_AGE_MS = 24 * HOUR_MS;
/** The portal is published from this account too, so waiting on its own releases would protect nothing. */
const OWN_SOURCE = "https://github.com/mja00/";
/** A new file this many times larger or smaller than the last one needs a person to look at it. */
const MAX_SIZE_RATIO = 4;

export interface Payload extends Omit<CatalogItem, "release" | "file" | "fallback" | "firmware"> {
  /** Regular expression matching the release asset to use. */
  asset: string;
  /** The upstream replaces the file under one fixed tag, so versions are named after the tag's commit. */
  rolling?: boolean;
  /** Why this payload isn't shown for now. It still follows upstream releases, so it can come back at any time. */
  hidden?: string;
  release: Release | null;
  /** The last version that a firmware report says works. */
  fallback?: Fallback;
  updateBlocked?: UpdateBlocked;
  firmware: CatalogItem["firmware"];
}

interface GitHubAsset {
  name: string;
  size: number;
  state: string;
  digest: string | null;
  updated_at: string;
  browser_download_url: string;
}

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at: string;
  assets: GitHubAsset[];
}

/** An update that must not be published without a person's approval. Any other error means "try again later". */
class Blocked extends Error {
  constructor(readonly version: string, reason: string) {
    super(reason);
  }
}

/** An update that is fine so far but too new to publish. */
class Waiting extends Error {}

export function payloadProblems(payload: Payload): string[] {
  const found = detailProblems(payload);
  if (typeof payload?.asset !== "string" || !payload.asset.trim()) found.push("asset is required");
  if (payload?.rolling !== undefined && typeof payload.rolling !== "boolean") found.push("rolling must be true or false");
  if (payload?.hidden !== undefined && (typeof payload.hidden !== "string" || !payload.hidden.trim())) found.push("hidden must say why");
  return found;
}

async function loadAll(): Promise<Payload[]> {
  const files = (await readdir(PAYLOAD_DIR)).filter((name) => name.endsWith(".json")).sort();
  const found: string[] = [];
  const payloads: Payload[] = [];
  for (const name of files) {
    const payload: Payload = await Bun.file(PAYLOAD_DIR + name).json();
    const problems = payloadProblems(payload);
    if (name !== `${payload?.id}.json`) problems.push("file name must match id");
    found.push(...problems.map((problem) => `${name}: ${problem}`));
    payloads.push(payload);
  }
  if (found.length) throw new Error(`invalid catalog:\n  ${found.join("\n  ")}`);
  return payloads;
}

/** The public catalog. Hidden payloads and those without a pinned release are left out. */
export function compile(payloads: Payload[]): CatalogEntry[] {
  return parseCatalog(
    payloads.flatMap(({ asset: _asset, rolling: _rolling, hidden, release, ...details }) =>
      release && !hidden ? [{ ...details, release, file: hostedName(details.id, details.license, release.sha256) }] : [],
    ),
  );
}

const asJson = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

async function download(url: string): Promise<{ bytes: Uint8Array; sha256: string }> {
  const response = await fetch(url, { signal: AbortSignal.timeout(5 * 60_000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  if (Number(response.headers.get("content-length")) > MAX_PAYLOAD_BYTES) {
    await response.body?.cancel();
    throw new Error(`${url}: larger than ${MAX_PAYLOAD_BYTES} bytes`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return { bytes, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

async function github<T>(path: string): Promise<T> {
  const token = process.env.GITHUB_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${path}`, {
    headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${path}`);
  return (await response.json()) as T;
}

async function newestRelease(payload: Payload, repo: string): Promise<GitHubRelease> {
  // This endpoint never returns drafts or prereleases.
  if (!payload.rolling) return github(`${repo}/releases/latest`);
  // A rolling payload stays on the tag it was approved with, which may be marked as a prerelease.
  const tag = payload.release?.url.split("/").at(-2);
  if (tag) return github(`${repo}/releases/tags/${tag}`);
  const [newest] = await github<GitHubRelease[]>(`${repo}/releases?per_page=1`);
  if (!newest) throw new Error("no releases yet");
  return newest;
}

/** GitHub sets both times itself, so a release can't be backdated, and replacing its file starts the wait again. */
function settlesAt(release: GitHubRelease, assets: GitHubAsset[]): number {
  return Math.max(Date.parse(release.published_at), ...assets.map((asset) => Date.parse(asset.updated_at))) + MIN_AGE_MS;
}

/** A project that releases several times a day would never have a newest release that is old enough, so this also looks behind it. */
async function newestSettled(payload: Payload, repo: string, newest: GitHubRelease, matching: (release: GitHubRelease) => GitHubAsset[]): Promise<GitHubRelease> {
  const isSettled = (release: GitHubRelease) => settlesAt(release, matching(release)) <= Date.now();
  if (payload.rolling || newest.tag_name === payload.release?.version || isSettled(newest)) return newest;
  const recent = await github<GitHubRelease[]>(`${repo}/releases?per_page=30`);
  const pinned = recent.find((release) => release.tag_name === payload.release?.version);
  if (!pinned) return newest;
  const published = (release: GitHubRelease) => Date.parse(release.published_at);
  const [settled] = recent
    .filter((release) => !release.draft && !release.prerelease && matching(release).length && published(release) > published(pinned) && isSettled(release))
    .sort((a, b) => published(b) - published(a));
  return settled ?? newest;
}

async function tagCommit(repo: string, tag: string): Promise<{ sha: string; date: number }> {
  const { sha, commit } = await github<{ sha: string; commit: { committer: { date: string } } }>(
    `${repo}/commits/tags/${encodeURIComponent(tag)}`,
  );
  return { sha, date: Date.parse(commit.committer.date) };
}

async function resolveUpdate(payload: Payload, accept: boolean): Promise<Payload> {
  const { release: pinned, fallback, updateBlocked: _, firmware, ...details } = payload;
  const repo = payload.source.replace("https://github.com/", "");
  const pattern = new RegExp(`^(?:${payload.asset})$`);
  const matching = ({ assets }: GitHubRelease) => assets.filter((asset) => pattern.test(asset.name));
  // A payload's first release comes from a reviewed pull request, so only updates wait.
  const mustWait = pinned !== null && !accept && !payload.source.startsWith(OWN_SOURCE);
  const newest = await newestRelease(payload, repo);
  const release = mustWait ? await newestSettled(payload, repo, newest, matching) : newest;
  const tag = release.tag_name;
  const commit = payload.rolling ? await tagCommit(repo, tag) : null;
  const version = commit ? `${tag}-${commit.sha.slice(0, 7)}` : tag;
  const block = (reason: string) => new Blocked(version, reason);

  if (!payload.rolling && (release.draft || release.prerelease)) throw block("it is a draft or a prerelease");
  if (!VERSION_RE.test(version)) throw block("the version has unsupported characters");
  const matches = matching(release);
  // Builds often attach their files minutes after publishing, and replacing a file deletes the old one first.
  if (!matches.length && (payload.rolling || Date.now() - Date.parse(release.published_at) < HOUR_MS)) {
    throw new Error(`${tag} has no matching file yet`);
  }
  if (matches.length !== 1) throw block(`${matches.length} files match the asset pattern, expected 1`);
  const [asset] = matches;
  if (asset.state !== "uploaded") throw new Error(`${asset.name} is still being uploaded`);

  const url = asset.browser_download_url;
  const digest = asset.digest?.replace(/^sha256:/, "") ?? null;
  let fetched: Awaited<ReturnType<typeof download>> | null = null;
  if (!digest) {
    if (asset.size > MAX_PAYLOAD_BYTES) throw block("the file is larger than 256 MB");
    fetched = await download(url);
  }
  // The same bytes under a rolling tag's new commit are either a rebuild or a tag that moved before its file did.
  const unchanged = (digest ?? fetched?.sha256) === pinned?.sha256 && (payload.rolling || version === pinned?.version);
  if (pinned && unchanged) {
    return checked({ ...details, release: { ...pinned, url }, ...(fallback && { fallback }), firmware }, version);
  }

  if (pinned?.version === version && !accept) {
    throw block(payload.rolling ? "the file changed but the tag's commit didn't" : "the file was replaced under the same version");
  }
  const settles = settlesAt(release, matches);
  if (mustWait && settles > Date.now()) throw new Waiting(`${version} waits until ${new Date(settles).toISOString()}`);
  if (commit && Date.parse(asset.updated_at) < commit.date) throw new Error(`${asset.name} is older than the commit ${tag} points to`);

  const { full_name, license } = await github<{ full_name: string; license: { spdx_id: string | null } | null }>(repo);
  if (full_name.toLowerCase() !== repo.toLowerCase()) throw block(`the repository is now ${full_name}`);
  const spdx = license?.spdx_id && license.spdx_id !== "NOASSERTION" ? license.spdx_id : null;
  if (spdx !== payload.license && !accept) throw block(`the license is now ${spdx ?? "not recognised"}, approved as ${payload.license ?? "not stated"}`);

  if (asset.size > MAX_PAYLOAD_BYTES) throw block("the file is larger than 256 MB");
  if (pinned && !accept && (asset.size > pinned.size * MAX_SIZE_RATIO || asset.size < pinned.size / MAX_SIZE_RATIO)) {
    throw block(`the size went from ${pinned.size} to ${asset.size} bytes`);
  }

  const { bytes, sha256 } = fetched ?? (await download(url));
  if ((digest && sha256 !== digest) || bytes.length !== asset.size) throw new Error("the download doesn't match GitHub's digest and size");
  if (!isElf(bytes)) throw block("the file isn't an ELF file");
  if (commit && (await tagCommit(repo, tag)).sha !== commit.sha) throw new Error(`${tag} moved during the download`);

  const outgoingWorks = pinned && pinned.version !== version
    && firmware.some((report) => report.payload === pinned.version && (report.status === "works" || report.status === "partial"));
  const kept = outgoingWorks
    ? { ...pinned, file: hostedName(payload.id, payload.license, pinned.sha256) }
    : fallback?.version !== version ? fallback : undefined;
  return checked(
    { ...details, license: spdx, release: { version, url, size: bytes.length, sha256 }, ...(kept && { fallback: kept }), firmware },
    version,
  );
}

/** Upstream chooses some of these values, so the result must pass the same rules as a hand-written file. */
function checked(payload: Payload, version: string): Payload {
  const problems = payloadProblems(payload);
  if (problems.length) throw new Blocked(version, problems.join("; "));
  return payload;
}

/**
 * Returns the payload at its latest upstream release. An update that fails a trust check keeps the old release and
 * records why in updateBlocked, and one that is less than a day old changes nothing yet.
 * Throws when upstream can't be read or is in the middle of changing.
 */
export async function update(payload: Payload, accept = false): Promise<Payload> {
  try {
    return await resolveUpdate(payload, accept);
  } catch (err) {
    if (err instanceof Waiting) {
      console.log(`${payload.id}: ${err.message}`);
      return payload;
    }
    if (!(err instanceof Blocked)) throw err;
    const { firmware, updateBlocked: _, ...rest } = payload;
    // The refused version is upstream's own text and may be anything.
    const version = err.version.replace(/[^\w.+-]/g, "?").slice(0, 64) || "?";
    return { ...rest, updateBlocked: { version, reason: err.message.slice(0, 300) }, firmware };
  }
}

/** Shows up on the run's summary page when GitHub Actions runs this. */
function warn(message: string): void {
  if (!process.env.GITHUB_ACTIONS) return console.warn(`WARNING ${message}`);
  console.log(`::warning::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
}

export interface PinResult {
  payloads: Payload[];
  /** Commit message for the changes, or null when nothing changed. */
  message: string | null;
  failed: string[];
  newlyBlocked: string[];
}

/** Updates every selected payload. One that fails keeps its old pin and doesn't stop the others. */
export async function pinAll(payloads: Payload[], selected: (id: string) => boolean = () => true, accept = false): Promise<PinResult> {
  const result: PinResult = { payloads: [], message: null, failed: [], newlyBlocked: [] };
  const updated: string[] = [];
  const touched: string[] = [];
  for (const before of payloads) {
    const { id } = before;
    let after = before;
    if (selected(id)) {
      try {
        after = await update(before, accept);
      } catch (err) {
        result.failed.push(id);
        warn(`${id}: skipped, ${err instanceof Error ? err.message : err}`);
      }
    }
    result.payloads.push(after);
    if (after.updateBlocked) {
      warn(`${id}: ${after.updateBlocked.version} was NOT published because ${after.updateBlocked.reason}`);
      if (!Bun.deepEquals(after.updateBlocked, before.updateBlocked)) result.newlyBlocked.push(id);
    }
    if (Bun.deepEquals(after, before)) continue;
    touched.push(id);
    if (after.release && !Bun.deepEquals(after.release, before.release)) {
      updated.push(`${id} to ${after.release.version}`);
      console.log(`${id}: ${before.release?.version ?? "unpinned"} -> ${after.release.version} (${after.release.sha256.slice(0, 12)})`);
    }
  }
  if (updated.length) result.message = `chore: update ${updated.join(", ")}`;
  else if (touched.length) result.message = `chore: record update status of ${touched.join(", ")}`;
  return result;
}

/** Downloads a pinned file and checks it, using our published copy once upstream no longer has the same bytes. */
export async function fetchPinned(id: string, { url, size, sha256 }: Release, file: string | null): Promise<Uint8Array> {
  const reasons: string[] = [];
  for (const from of file ? [url, `${PORTAL}/p/${file}`] : [url]) {
    try {
      const got = await download(from);
      if (got.sha256 === sha256 && got.bytes.length === size && isElf(got.bytes)) {
        if (from !== url) warn(`${id}: upstream no longer has this file, used our published copy (${reasons[0]})`);
        return got.bytes;
      }
      reasons.push(`${from} no longer matches the pinned hash`);
    } catch (err) {
      reasons.push(err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`${id}: ${reasons.join("; ")}`);
}

export async function build(catalog: CatalogEntry[], outDir: string): Promise<void> {
  await mkdir(outDir, { recursive: true });
  const failed: string[] = [];
  for (const { id, release, file, fallback } of catalog) {
    for (const pinned of [{ ...release, file }, ...(fallback ? [fallback] : [])]) {
      try {
        const bytes = await fetchPinned(id, pinned, pinned.file);
        if (pinned.file) await Bun.write(`${outDir}/${pinned.file}`, bytes);
        console.log(`${id}: verified ${pinned.version}, ${pinned.file ? "hosted" : "linked"}`);
      } catch (err) {
        failed.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  if (failed.length) throw new Error(`files failed verification:\n  ${failed.join("\n  ")}`);
}

async function main([command, ...args]: string[]): Promise<void> {
  const payloads = await loadAll();
  if (command === "check" && !args.length) {
    const saved = Bun.file(CATALOG_FILE);
    if (!(await saved.exists()) || (await saved.text()) !== asJson(compile(payloads))) {
      throw new Error("catalog.json doesn't match payloads/. Run: bun tools/catalog.ts compile");
    }
    console.log(`${payloads.length} payloads valid`);
  } else if (command === "compile" && !args.length) {
    await Bun.write(CATALOG_FILE, asJson(compile(payloads)));
  } else if (command === "pin") {
    const accept = args[0] === "--accept";
    const ids = accept ? args.slice(1) : args;
    if (accept && !ids.length) throw new Error("--accept needs the ids to approve");
    const unknown = ids.filter((id) => !payloads.some((payload) => payload.id === id));
    if (unknown.length) throw new Error(`unknown payloads: ${unknown.join(", ")}`);

    const result = await pinAll(payloads, (id) => !ids.length || ids.includes(id), accept);
    const catalog = asJson(compile(result.payloads));
    for (const [i, payload] of result.payloads.entries()) {
      if (!Bun.deepEquals(payload, payloads[i])) await Bun.write(`${PAYLOAD_DIR}${payload.id}.json`, asJson(payload));
    }
    await Bun.write(CATALOG_FILE, catalog);
    // The workflow commits with this message, and fails after committing when something new was blocked.
    const { COMMIT_MESSAGE_FILE, GITHUB_OUTPUT } = process.env;
    if (COMMIT_MESSAGE_FILE) await Bun.write(COMMIT_MESSAGE_FILE, `${result.message ?? "chore: rebuild catalog"}\n`);
    if (GITHUB_OUTPUT) await Bun.write(GITHUB_OUTPUT, `newly-blocked=${result.newlyBlocked.join(" ")}\n`);
    if (result.failed.length === (ids.length || payloads.length)) throw new Error("no payload could be checked");
  } else if (command === "build" && args.length === 1) {
    await build(compile(payloads), args[0]);
  } else {
    throw new Error("usage: bun tools/catalog.ts check | compile | pin [--accept] [id...] | build <dir>");
  }
}

if (import.meta.main) await main(process.argv.slice(2));
