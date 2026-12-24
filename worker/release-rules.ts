/** The signed release for consoles, as text. helpers/release.h describes the format, and helpers/release.c is what consoles trust. */

export const RELEASE_HEADER = "payload-portal-release 1";

/** Public half of the signing key, as in helpers/release_key.h. The private half is a secret of the GitHub `signing` environment. */
export const RELEASE_KEY = "cdb26cbb2be8785b2a553d38b1e22798c7792e4f6a51a662cab32ad4f328ef62";

export interface ReleaseFile {
  name: string;
  size: number;
  sha256: string;
}

export interface ParsedRelease {
  seq: number;
  /** Everything after the seq line. */
  lines: string;
  /** Files served from /c/<sha256>. */
  files: ReleaseFile[];
  /** Payload downloads, by URL. */
  payloads: { url: string; size: number; sha256: string }[];
}

/** Reads a release without checking who signed it. */
export function parseRelease(text: string): ParsedRelease {
  const match = /^sig [0-9a-f]{128}\n(.+)\nseq (\d{1,15})\n([^]+\n)$/.exec(text);
  if (!match || match[1] !== RELEASE_HEADER) throw new Error("not a release");
  const release: ParsedRelease = { seq: Number(match[2]), lines: match[3], files: [], payloads: [] };
  for (const line of match[3].trimEnd().split("\n")) {
    const file = /^(?:site|helper) (\S+) (\d+) ([0-9a-f]{64})$/.exec(line);
    const payload = /^payload \S+ \S+ (\d+) ([0-9a-f]{64}) (https:\/\/\S+)$/.exec(line);
    if (file) release.files.push({ name: file[1], size: Number(file[2]), sha256: file[3] });
    else if (payload) release.payloads.push({ size: Number(payload[1]), sha256: payload[2], url: payload[3] });
    else if (!/^blocked [0-9a-f]{64}$/.test(line)) throw new Error(`not a release line: ${line.slice(0, 100)}`);
  }
  return release;
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

/** Whether the text was signed with the private half of the key. */
export async function isSigned(text: string, publicKey = RELEASE_KEY): Promise<boolean> {
  const line = /^sig ([0-9a-f]{128})\n/.exec(text);
  if (!line) return false;
  const key = await crypto.subtle.importKey("raw", fromHex(publicKey), { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, fromHex(line[1]), new TextEncoder().encode(text.slice(line[0].length)));
}
