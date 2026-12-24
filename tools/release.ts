// Usage: bun tools/release.ts <dir> [previous]
//
// Writes the signed release that helpers/portal.c installs on consoles: <dir>/release, and every file it names as
// <dir>/files/<sha256>. Signs with the Ed25519 private key (PEM) in PORTAL_SIGNING_KEY. When nothing changed since the
// signed release in the file `previous`, nothing is written. The format is described in helpers/release.h.
import { createPrivateKey, sign } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { parseCatalog } from "../worker/catalog-rules";
import { parseRelease, RELEASE_HEADER } from "../worker/release-rules";

const ROOT = join(import.meta.dir, "..");
const PORTAL = "https://portal.mart.fyi";

export interface ReleaseFile {
  kind: "site" | "helper";
  name: string;
  bytes: Uint8Array;
}

const hash = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Every line after `seq`. Equal text means nothing a console could see has changed. */
export function releaseLines(files: ReleaseFile[], catalog: unknown, blocked: string[] = []): string {
  const lines = files.map(({ kind, name, bytes }) => `${kind} ${name} ${bytes.length} ${hash(bytes)}`);
  for (const { id, release, file, fallback } of parseCatalog(catalog)) {
    for (const each of [{ ...release, file }, ...(fallback ? [fallback] : [])]) {
      lines.push(`payload ${id} ${each.version} ${each.size} ${each.sha256} ${each.file ? `${PORTAL}/p/${each.file}` : each.url}`);
    }
  }
  // In a fixed order, so that the same blocks don't look like a change.
  lines.push(...blocked.toSorted().map((sha256) => `blocked ${sha256}`));
  return `${lines.join("\n")}\n`;
}

/** The files blocked in admin. Consoles hear of a block straight away, but only one in a signed release can't be hidden from them. */
async function blockedFiles(): Promise<string[]> {
  const response = await fetch(`${PORTAL}/blocked`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${PORTAL}/blocked: HTTP ${response.status}`);
  const lines = (await response.text()).split("\n").filter(Boolean);
  if (lines.some((line) => !/^[0-9a-f]{64}$/.test(line))) throw new Error(`${PORTAL}/blocked: not a list of hashes`);
  return lines;
}

export function signRelease(lines: string, seq: number, privateKey: string): string {
  const body = `${RELEASE_HEADER}\nseq ${seq}\n${lines}`;
  return `sig ${sign(null, Buffer.from(body), createPrivateKey(privateKey)).toString("hex")}\n${body}`;
}

/** The new release, or null when it would only repeat the previous one. */
export function nextRelease(lines: string, previous: string | null, privateKey: string, now = Date.now()): string | null {
  const before = previous === null ? null : parseRelease(previous);
  if (before?.lines === lines) return null;
  return signRelease(lines, Math.max(Math.floor(now / 1000), (before?.seq ?? 0) + 1), privateKey);
}

async function main([dir, previousFile]: string[]): Promise<void> {
  if (!dir) throw new Error("usage: bun tools/release.ts <dir> [previous]");
  const key = process.env.PORTAL_SIGNING_KEY;
  if (!key) throw new Error("PORTAL_SIGNING_KEY is not set");

  const read = async (kind: ReleaseFile["kind"], folder: string, name: string): Promise<ReleaseFile> => ({ kind, name, bytes: await Bun.file(join(ROOT, folder, name)).bytes() });
  const site = (await readdir(join(ROOT, "dist/site"))).sort();
  const files = await Promise.all([
    ...site.map((name) => read("site", "dist/site", name)),
    ...["icon.elf", "portal.elf"].map((name) => read("helper", "helpers/bin", name)),
  ]);

  const previous = previousFile && (await Bun.file(previousFile).exists()) ? await Bun.file(previousFile).text() : null;
  const release = nextRelease(releaseLines(files, await Bun.file(join(ROOT, "catalog.json")).json(), await blockedFiles()), previous, key);
  if (!release) return console.log("Nothing changed.");
  await mkdir(join(dir, "files"), { recursive: true });
  for (const { bytes } of files) await Bun.write(join(dir, "files", hash(bytes)), bytes);
  await Bun.write(join(dir, "release"), release);
  console.log(`Signed release ${parseRelease(release).seq} with ${files.length} files.`);
}

if (import.meta.main) await main(process.argv.slice(2));
