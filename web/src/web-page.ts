import type { CatalogItem, Loader } from "./types";

const PROBE_TIMEOUT_MS = 2_000;
const PROBE_EVERY_MS = 1_000;
const GIVE_UP_MS = 60_000;

export interface Clock {
  now(): number;
  wait(ms: number): Promise<void>;
}

const realClock: Clock = {
  now: () => performance.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The payload's own web page on the console, or null when it has none or we don't know the console's address. */
export function webPageUrl(loader: Loader | null, item: CatalogItem | undefined): string | null {
  if (!item?.webPort || !loader) return null;
  const host = loader.target.kind === "console" ? "127.0.0.1" : loader.target.host;
  return `http://${host}:${item.webPort}/`;
}

/** Whether anything answers at this address. The answer itself is opaque to us, so it says a server is up and no more. */
export async function pageAnswers(url: string, remote: boolean): Promise<boolean> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), PROBE_TIMEOUT_MS);
  const init: RequestInit & { targetAddressSpace?: "local" } = { mode: "no-cors", cache: "no-store", signal: timeout.signal };
  // Chrome lets a public page reach the home network only when it says so.
  if (remote) init.targetAddressSpace = "local";
  try {
    await fetch(url, init);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Asks about once a second until the page answers or a minute has passed. Returns a function that stops asking. */
export function watchWebPage(answers: () => Promise<boolean>, onEnd: (answered: boolean) => void, clock: Clock = realClock): () => void {
  let stopped = false;
  const watch = async () => {
    const start = clock.now();
    while (!stopped) {
      const asked = clock.now();
      const answered = await answers();
      if (stopped) return;
      if (answered || clock.now() - start >= GIVE_UP_MS) return onEnd(answered);
      await clock.wait(Math.max(0, asked + PROBE_EVERY_MS - clock.now()));
    }
  };
  void watch();
  return () => {
    stopped = true;
  };
}
