/** Files the owner has blocked in admin. They leave the catalog and stop being served straight away, without waiting for GitHub. */
import type { CatalogEntry } from "./catalog-rules";
import type { D1Database } from "./reports";

export type BlocksDB = Pick<D1Database, "prepare">;

export async function blockedHashes(db: BlocksDB): Promise<ReadonlySet<string>> {
  const { results } = await db.prepare("SELECT sha256 FROM blocked_files").all<{ sha256: string }>();
  return new Set(results.map((row) => row.sha256));
}

/** `file` is a hosted name, which ends in the first 16 digits of the file's hash. */
export async function isBlockedFile(db: BlocksDB, file: string): Promise<boolean> {
  const digits = file.slice(-".elf".length - 16, -".elf".length);
  return (await db.prepare("SELECT 1 AS found FROM blocked_files WHERE substr(sha256, 1, 16) = ?").bind(digits).first()) !== null;
}

/** A payload whose newest version is blocked goes back to the version before it, or disappears when there is none. */
export function withoutBlocked(items: CatalogEntry[], blocked: ReadonlySet<string>): CatalogEntry[] {
  return items.flatMap((item) => {
    const { fallback, ...rest } = item;
    const older = fallback && !blocked.has(fallback.sha256) ? fallback : undefined;
    if (!blocked.has(item.release.sha256)) return [older === fallback ? item : rest];
    if (!older) return [];
    const { file, ...release } = older;
    return [{ ...rest, release, file }];
  });
}
