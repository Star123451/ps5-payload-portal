/** One entry of /catalog.json, as written by tools/catalog.ts. */
export interface CatalogItem {
  id: string;
  name: string;
  description: string;
  category: "files" | "games" | "networking" | "system" | "utilities";
  source: string;
  license: string | null;
  args?: string;
  webPort?: number;
  notes?: string;
  release: { version: string; url: string; size: number; sha256: string };
  /** The last version reported to work, kept when a newer release that nobody has reported on replaces it. */
  fallback?: { version: string; url: string; size: number; sha256: string; file: string | null };
  /** Set by preferTested, never in catalog.json: an untested release that is newer than `release`. */
  newer?: { version: string; url: string; size: number; sha256: string; file: string | null };
  /** Reviewed reports only. A firmware without an entry is untested, never assumed to work. */
  firmware: { version: string; status: "works" | "partial" | "broken"; payload: string; evidence: string }[];
  /** Name under /p/ when we host the file, null when it is only linked at release.url. */
  file: string | null;
}

export type Vote = "works" | "broken";

/** GET /api/reports. Outer key "<id>@<version>", inner key firmware such as "14.00". Small samples are left out. */
export type CommunityReports = Record<string, Record<string, { works: number; broken: number }>>;

/** POST /api/reports body. A null result withdraws the vote. */
export interface VoteRequest {
  payload: string;
  version: string;
  firmware: string;
  result: Vote | null;
}

export interface SavedPayload {
  id: string;
  version: string;
  sha256: string;
  size: number;
}

/** "console" is the PS5's own browser talking to itself; "remote" is a phone or PC on the same network. */
export type Target = { kind: "console" } | { kind: "remote"; host: string };

export type FailureReason =
  | "busy" // another operation is still running
  | "unreachable" // nothing answered: loader not running, wrong address, or the browser blocked it
  | "connection-lost" // it answered, then the connection dropped or stalled, so the outcome is unknown
  | "not-a-loader" // something answered, but not like elfldr
  | "loader-error" // elfldr could not fetch or start the payload
  | "hash-mismatch" // the saver refused a download
  | "helper-error"; // the saver or icon helper reported another error

export type Result<T = void> = { ok: true; value: T } | { ok: false; reason: FailureReason; detail: string };

export interface RunOptions {
  /** Called with each piece of payload output, already decoded. */
  onOutput?: (text: string) => void;
  /** Stops listening. The payload keeps running on the console. */
  signal?: AbortSignal;
}

export interface Loader {
  readonly target: Target;
  /** "tab" when this browser can't call the console from the page, so runUrl() has to be opened in a new tab. */
  readonly mode: "fetch" | "tab";
  readonly busy: boolean;
  check(): Promise<Result>;
  /**
   * "running": it printed something and was still running when we stopped listening, which is normal for servers.
   * "silent": nothing was printed before we stopped listening or the connection closed, so we can't tell whether it started.
   */
  run(item: CatalogItem, options?: RunOptions): Promise<Result<"finished" | "running" | "silent">>;
  runSaved(saved: SavedPayload, item: CatalogItem | undefined, options?: RunOptions): Promise<Result<"finished" | "running" | "silent">>;
  runUrl(item: CatalogItem): string;
  list(): Promise<Result<SavedPayload[]>>;
  save(item: CatalogItem, onProgress?: (percent: number) => void): Promise<Result>;
  remove(id: string): Promise<Result>;
  /** Takes about 15 seconds on firmware 14.00. */
  addIcon(): Promise<Result>;
  removeIcon(): Promise<Result>;
  /** Runs a small helper for about half a second, so call it only where the answer changes what is shown. */
  iconInstalled(): Promise<Result<boolean>>;
}
