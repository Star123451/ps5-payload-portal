import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compile, fetchPinned, pinAll, update, type Payload } from "./catalog";

const REPO = "someone/tool";
const SOURCE = `https://github.com/${REPO}`;
const OLD = elf("old", 1000);
const NEW = elf("new", 1200);
const realFetch = globalThis.fetch;

function elf(text: string, size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode(`\x7fELF${text}`));
  return bytes;
}
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const assetUrl = (tag: string, repo = REPO) => `https://github.com/${repo}/releases/download/${tag}/tool.elf`;

function payload(extra: Partial<Payload> = {}): Payload {
  return {
    id: "tool",
    name: "Tool",
    description: "A tool.",
    category: "utilities",
    source: SOURCE,
    license: "MIT",
    asset: "tool\\.elf",
    release: { version: "v1", url: assetUrl("v1"), size: OLD.length, sha256: sha(OLD) },
    firmware: [],
    ...extra,
  };
}

/** Fake GitHub: one repository whose newest release can be changed by each test. Unknown URLs answer 404. */
let upstream: {
  release: Record<string, unknown> & { tag_name: string; assets: Record<string, unknown>[] };
  license: string | null;
  fullName: string;
  commits: string[];
  commitDate: string;
};
let responses: Map<string, () => Response>;
let requested: string[];

function publish(tag: string, bytes: Uint8Array<ArrayBuffer>, served = bytes): void {
  upstream.release = {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-01-02T00:00:00Z",
    assets: [{
      name: "tool.elf",
      size: bytes.length,
      state: "uploaded",
      digest: `sha256:${sha(bytes)}`,
      updated_at: "2026-01-02T00:00:00Z",
      browser_download_url: assetUrl(tag),
    }],
  };
  responses.set(assetUrl(tag), () => new Response(served));
}

beforeEach(() => {
  requested = [];
  responses = new Map();
  upstream = { release: { tag_name: "", assets: [] }, license: "MIT", fullName: REPO, commits: ["abcdef1234"], commitDate: "2026-01-01T00:00:00Z" };
  publish("v1", OLD);
  const api = `https://api.github.com/repos/${REPO}`;
  responses.set(api, () => Response.json({ full_name: upstream.fullName, license: upstream.license && { spdx_id: upstream.license } }));
  responses.set(`${api}/releases/latest`, () => Response.json(upstream.release));
  responses.set(`${api}/releases/tags/evergreen`, () => Response.json(upstream.release));
  responses.set(`${api}/releases?per_page=1`, () => Response.json([upstream.release]));
  responses.set(`${api}/releases?per_page=30`, () => Response.json([upstream.release]));
  responses.set(`${api}/commits/tags/evergreen`, () => {
    const sha = upstream.commits.length > 1 ? upstream.commits.shift() : upstream.commits[0];
    return Response.json({ sha, commit: { committer: { date: upstream.commitDate } } });
  });
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    return responses.get(url)?.() ?? new Response("not found", { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("fixed releases", () => {
  test("moves to a new release", async () => {
    publish("v2", NEW);
    const { release, updateBlocked } = await update(payload({ updateBlocked: { version: "v1.5", reason: "old news" } }));
    expect(release).toEqual({ version: "v2", url: assetUrl("v2"), size: NEW.length, sha256: sha(NEW) });
    expect(updateBlocked).toBeUndefined();
  });

  test("doesn't download or change anything when already current", async () => {
    expect(await update(payload())).toEqual(payload());
    expect(requested).toEqual([`https://api.github.com/repos/${REPO}/releases/latest`]);
  });

  test("skips a download that doesn't match GitHub's digest", async () => {
    publish("v2", NEW, elf("bad", NEW.length));
    await expect(update(payload())).rejects.toThrow("doesn't match GitHub's digest");
  });

  const refused = async (item = payload()) => {
    const after = await update(item);
    expect(after.release).toEqual(item.release);
    return after.updateBlocked!;
  };

  test("refuses a file replaced under the same version", async () => {
    publish("v1", NEW);
    expect(await refused()).toEqual({ version: "v1", reason: "the file was replaced under the same version" });
  });

  test("refuses a replaced file when GitHub has no digest for it", async () => {
    publish("v1", NEW);
    upstream.release.assets[0].digest = null;
    expect((await refused()).reason).toContain("replaced under the same version");
  });

  test("refuses a prerelease and a draft", async () => {
    publish("v2", NEW);
    upstream.release.prerelease = true;
    expect((await refused()).reason).toContain("prerelease");
    upstream.release.prerelease = false;
    upstream.release.draft = true;
    expect((await refused()).reason).toContain("draft");
  });

  test("refuses a changed or unrecognised license", async () => {
    publish("v2", NEW);
    upstream.license = "GPL-3.0";
    expect((await refused()).reason).toContain("GPL-3.0");
    upstream.license = "NOASSERTION";
    expect((await refused()).reason).toContain("not recognised");
  });

  test("refuses a moved repository", async () => {
    publish("v2", NEW);
    upstream.fullName = "stranger/tool";
    expect((await refused()).reason).toContain("stranger/tool");
  });

  test("refuses sizes past four times or under a quarter, and allows the limits themselves", async () => {
    for (const [size, ok] of [[4001, false], [4000, true], [250, true], [249, false]] as const) {
      publish("v2", elf("sized", size));
      const after = await update(payload());
      expect(after.release?.version).toBe(ok ? "v2" : "v1");
      expect(after.updateBlocked === undefined).toBe(ok);
    }
  });

  test("refuses files that aren't ELF, and several matching files", async () => {
    publish("v2", new Uint8Array(1200));
    expect((await refused()).reason).toContain("ELF");
    publish("v2", NEW);
    upstream.release.assets.push(upstream.release.assets[0]);
    expect((await refused()).reason).toContain("2 files match");
  });

  test("waits for the file of a release published minutes ago", async () => {
    publish("v2", NEW);
    upstream.release.assets = [];
    upstream.release.published_at = new Date().toISOString();
    await expect(update(payload())).rejects.toThrow("no matching file yet");
    upstream.release.published_at = "2026-01-02T00:00:00Z";
    expect((await refused()).reason).toContain("0 files match");
  });

  test("cleans up an unusable version before recording it", async () => {
    publish("v2`$(id)`<b>", NEW);
    expect((await refused()).version).toBe("v2???id???b?");
  });

  test("--accept approves a new license, size and same-version replacement", async () => {
    publish("v1", elf("huge", 9000));
    upstream.license = "GPL-3.0";
    const after = await update(payload(), true);
    expect(after.release?.size).toBe(9000);
    expect(after.license).toBe("GPL-3.0");
    expect(after.fallback).toBeUndefined();
  });
});

describe("waiting a day", () => {
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  const list = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
  /** Publishes a release at a given age and returns it for the list of recent ones. */
  const released = (tag: string, bytes: Uint8Array<ArrayBuffer>, hours: number) => {
    publish(tag, bytes);
    upstream.release.published_at = hoursAgo(hours);
    upstream.release.assets[0].updated_at = hoursAgo(hours);
    return upstream.release;
  };

  test("a release is left alone until it is 24 hours old", async () => {
    const pinned = released("v1", OLD, 100);
    const fresh = released("v2", NEW, 23);
    responses.set(list, () => Response.json([fresh, pinned]));
    const result = await pinAll([payload()]);
    expect(result).toMatchObject({ payloads: [payload()], message: null, failed: [], newlyBlocked: [] });
    expect(requested).not.toContain(assetUrl("v2"));
    released("v2", NEW, 25);
    expect((await update(payload())).release?.version).toBe("v2");
  });

  test("a file that was replaced later starts the wait again", async () => {
    const pinned = released("v1", OLD, 100);
    const swapped = released("v2", NEW, 90);
    swapped.assets[0].updated_at = hoursAgo(1);
    responses.set(list, () => Response.json([swapped, pinned]));
    expect(await update(payload())).toEqual(payload());
  });

  test("frequent releases don't hold everything back: the newest one that is old enough is used", async () => {
    const releases = [released("v0", OLD, 200), released("v1", OLD, 100), released("v2", NEW, 50), released("v3", NEW, 30), released("v4", NEW, 2)];
    responses.set(list, () => Response.json(releases.toReversed()));
    expect((await update(payload())).release?.version).toBe("v3");
    // Never backwards: with nothing newer than the pin that is old enough, nothing changes.
    responses.set(list, () => Response.json([releases[4], releases[1], releases[0]]));
    expect(await update(payload())).toEqual(payload());
  });

  test("a first release, an approved one and the maintainer's own don't wait", async () => {
    released("v2", NEW, 1);
    expect((await update(payload({ release: null }))).release?.version).toBe("v2");
    expect((await update(payload(), true)).release?.version).toBe("v2");
    const own = "mja00/tool";
    upstream.fullName = own;
    upstream.release.assets[0].browser_download_url = assetUrl("v2", own);
    for (const [url, respond] of [...responses]) responses.set(url.replace(REPO, own), respond);
    const mine = payload({ source: `https://github.com/${own}`, release: { ...payload().release!, url: assetUrl("v1", own) } });
    expect((await update(mine)).release?.version).toBe("v2");
  });
});

describe("rolling releases", () => {
  const rolling = (extra: Partial<Payload> = {}) =>
    payload({ rolling: true, release: { version: "evergreen-0000000", url: assetUrl("evergreen"), size: OLD.length, sha256: sha(OLD) }, ...extra });

  test("names the version after the tag's commit, even on a prerelease", async () => {
    publish("evergreen", NEW);
    upstream.release.prerelease = true;
    expect((await update(rolling())).release).toEqual({ version: "evergreen-abcdef1", url: assetUrl("evergreen"), size: NEW.length, sha256: sha(NEW) });
    expect((await update(rolling({ release: null }))).release?.version).toBe("evergreen-abcdef1");
  });

  test("keeps the pin while the tag has moved but the file hasn't", async () => {
    publish("evergreen", OLD);
    expect(await update(rolling())).toEqual(rolling());
  });

  test("skips while the file is older than the tag's commit, missing, or the tag is moving", async () => {
    publish("evergreen", NEW);
    upstream.commitDate = "2026-01-03T00:00:00Z";
    await expect(update(rolling())).rejects.toThrow("older than the commit");
    upstream.commitDate = "2026-01-01T00:00:00Z";
    upstream.commits = ["abcdef1234", "fedcba4321"];
    await expect(update(rolling())).rejects.toThrow("moved during the download");
    upstream.release.assets = [];
    await expect(update(rolling())).rejects.toThrow("no matching file yet");
  });

  test("refuses different bytes for a commit that is already published", async () => {
    publish("evergreen", NEW);
    upstream.commits = ["0000000fff"];
    const after = await update(rolling());
    expect(after.release).toEqual(rolling().release);
    expect(after.updateBlocked?.reason).toContain("commit didn't");
  });
});

describe("fallback", () => {
  const report = (status: "works" | "partial" | "broken", version = "v1") => ({ version: "14.00", status, payload: version, evidence: "https://example.com" });
  const v0 = { version: "v0", url: assetUrl("v0"), size: 900, sha256: "0".repeat(64), file: "tool-0000000000000000.elf" };

  test("becomes the outgoing version when it was reported to work", async () => {
    publish("v2", NEW);
    for (const status of ["works", "partial"] as const) {
      const after = await update(payload({ firmware: [report(status)], fallback: v0 }));
      expect(after.fallback).toEqual({ ...payload().release!, file: `tool-${sha(OLD).slice(0, 16)}.elf` });
    }
  });

  test("stays when the outgoing version is untested, broken, or only an older version worked", async () => {
    publish("v2", NEW);
    for (const firmware of [[], [report("broken")], [report("works", "v0")]]) {
      expect((await update(payload({ firmware, fallback: v0 }))).fallback).toEqual(v0);
    }
  });

  test("is dropped when upstream goes back to that version", async () => {
    publish("v0", NEW);
    const after = await update(payload({ fallback: v0 }));
    expect(after.release?.version).toBe("v0");
    expect(after.fallback).toBeUndefined();
  });
});

describe("pinAll", () => {
  test("one upstream being down doesn't stop the others", async () => {
    publish("v2", NEW);
    const down = payload({ id: "down", source: "https://github.com/someone/down", release: { ...payload().release!, url: assetUrl("v1", "someone/down") } });
    const result = await pinAll([down, payload()]);
    expect(result.failed).toEqual(["down"]);
    expect(result.payloads[0]).toEqual(down);
    expect(result.payloads[1].release?.version).toBe("v2");
    expect(result.message).toBe("chore: update tool to v2");
  });

  test("has no message without changes and reports a block only once", async () => {
    expect((await pinAll([payload()])).message).toBeNull();
    publish("v1", NEW);
    const first = await pinAll([payload()]);
    expect(first.newlyBlocked).toEqual(["tool"]);
    const second = await pinAll(first.payloads);
    expect(second.newlyBlocked).toEqual([]);
    expect(second.message).toBeNull();
  });
});

describe("build", () => {
  const pinned = payload().release!;
  const file = `tool-${pinned.sha256.slice(0, 16)}.elf`;

  test("uses the published copy when upstream replaced the file", async () => {
    publish("v1", NEW);
    responses.set(`https://portal.mart.fyi/p/${file}`, () => new Response(OLD));
    expect(sha(await fetchPinned("tool", pinned, file))).toBe(pinned.sha256);
  });

  test("fails when neither copy matches, or the file is only linked", async () => {
    publish("v1", NEW);
    responses.set(`https://portal.mart.fyi/p/${file}`, () => new Response(NEW));
    await expect(fetchPinned("tool", pinned, file)).rejects.toThrow("no longer matches");
    responses.set(`https://portal.mart.fyi/p/${file}`, () => new Response(OLD));
    await expect(fetchPinned("tool", pinned, null)).rejects.toThrow("no longer matches");
  });
});

test("a hidden payload stays out of the catalog but keeps following releases", async () => {
  const hidden = payload({ hidden: "never starts" });
  expect(compile([hidden, payload({ id: "shown" })]).map((item) => item.id)).toEqual(["shown"]);
  publish("v2", NEW);
  expect(await update(hidden)).toMatchObject({ hidden: "never starts", release: { version: "v2" } });
});

test("compile leaves out unpinned payloads and tool-only fields, and only links unlicensed files", () => {
  const [hosted, linked, ...rest] = compile([
    payload({ rolling: true }),
    payload({ id: "linked", license: null }),
    payload({ id: "unpinned", release: null }),
  ]);
  expect(rest).toEqual([]);
  expect(hosted.file).toBe(`tool-${sha(OLD).slice(0, 16)}.elf`);
  expect(hosted).not.toHaveProperty("asset");
  expect(hosted).not.toHaveProperty("rolling");
  expect(linked.file).toBeNull();
});
