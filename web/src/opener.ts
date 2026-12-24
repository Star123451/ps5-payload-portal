/**
 * The HTTPS page on the PS5. It can't talk to the loader, because browsers block HTTP requests from HTTPS pages, but pictures
 * are exempt. So it asks for a "picture" that makes the loader start portal.elf from the console's own disk, then hands over
 * to the signed copy of the site that portal.elf serves.
 */
import { HELPER_ORIGIN } from "./home";

const START_URL = `http://127.0.0.1:9021/?uri=${encodeURIComponent("file:/data/payload-portal/portal.elf")}`;
/** Set once the signed copy has opened here. From then on this page never sends anyone to the unprotected site by itself. */
const KNOWN_KEY = "secured";
const PROBE_MS = 2_000;
const KNOWN_WAIT_MS = 25_000;
const UNKNOWN_WAIT_MS = 8_000;

export interface OpenerOptions {
  /** Resolves to whether the picture loaded in time. */
  loadImage(url: string, timeoutMs: number): Promise<boolean>;
  go(url: string): void;
  wait(ms: number): Promise<void>;
  now(): number;
  storage: Pick<Storage, "getItem" | "setItem">;
  page: { host: string; search: string; hash: string };
}

/** Resolves to "opened", "setup" when this console never had the signed copy, or "failed" when it had but didn't answer. */
export async function openSignedCopy({ loadImage, go, wait, now, storage, page }: OpenerOptions): Promise<"opened" | "setup" | "failed"> {
  const recall = () => {
    try {
      return storage.getItem(KNOWN_KEY) !== null;
    } catch {
      return false;
    }
  };
  // Only the icon that comes with the signed copy opens this page over HTTPS.
  const known = recall() || new URLSearchParams(page.search).get("from") === "icon";
  const answers = () => loadImage(`${HELPER_ORIGIN}/ok.png?${now()}`, PROBE_MS);

  const end = now() + (known ? KNOWN_WAIT_MS : UNKNOWN_WAIT_MS);
  let up = await answers();
  // The PS5 never reports how this request ends, so the only useful sign is the helper answering.
  if (!up) void loadImage(START_URL, KNOWN_WAIT_MS);
  while (!up && now() < end) {
    await wait(500);
    up = await answers();
  }
  if (up) {
    try {
      storage.setItem(KNOWN_KEY, "1");
    } catch {
      // Without storage the icon's mark still tells.
    }
    go(`${HELPER_ORIGIN}/${page.search}${page.hash}`);
    return "opened";
  }
  if (known) return "failed";
  go(setupUrl(page));
  return "setup";
}

/** The marker stops a loop if something forces HTTP back to HTTPS. */
export const setupUrl = ({ host, search, hash }: OpenerOptions["page"]) => `http://${host}/?http=1${search.replace("?", "&")}${hash}`;

