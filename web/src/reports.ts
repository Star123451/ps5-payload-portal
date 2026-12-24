import { apiUrl } from "./home";
import type { CommunityReports } from "./types";

const FIRST_RETRY_MS = 15_000;
const MAX_RETRY_MS = 5 * 60_000;

/**
 * Keeps the community counts up to date. A failed load is retried quietly, less often each time.
 * `onFailure` is called only while there are no counts to show; older counts beat none.
 */
export function createReportsFeed(
  onLoad: (reports: CommunityReports) => void,
  onFailure: () => void,
  firstRetryMs = FIRST_RETRY_MS,
): { refresh(): Promise<void> } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = firstRetryMs;
  let loaded = false;
  let latest = 0;

  async function refresh(): Promise<void> {
    clearTimeout(timer);
    const request = ++latest;
    const reports = await fetchReports();
    // A vote can start a newer load while this one is still on its way.
    if (request !== latest) return;
    if (reports) {
      loaded = true;
      delay = firstRetryMs;
      onLoad(reports);
      return;
    }
    timer = setTimeout(() => void refresh(), delay);
    delay = Math.min(delay * 2, MAX_RETRY_MS);
    if (!loaded) onFailure();
  }

  return { refresh };
}

async function fetchReports(): Promise<CommunityReports | null> {
  try {
    const response = await fetch(apiUrl("/api/reports"));
    return response.ok ? ((await response.json()) as CommunityReports) : null;
  } catch {
    return null;
  }
}
