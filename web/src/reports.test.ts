import { afterEach, expect, test } from "bun:test";
import { createReportsFeed } from "./reports";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const COUNTS = { "ftpsrv@v0.23": { "14.00": { works: 9, broken: 1 } } };

/** Answers each request in turn, repeating the last answer. */
function serve(...answers: (() => Response | Promise<Response>)[]) {
  let requests = 0;
  globalThis.fetch = (async () => answers[Math.min(requests++, answers.length - 1)]()) as unknown as typeof fetch;
}

const down = () => new Response("", { status: 503 });
const up = () => Response.json(COUNTS);

function feed() {
  const events: string[] = [];
  const recovered = Promise.withResolvers<void>();
  const { refresh } = createReportsFeed(
    (reports) => {
      events.push(`loaded ${Object.keys(reports)}`);
      recovered.resolve();
    },
    () => events.push("failed"),
    1,
  );
  return { events, refresh, recovered: recovered.promise };
}

test("a failed load is reported and retried until it works", async () => {
  serve(down, () => Promise.reject(new TypeError("offline")), () => new Response("<html>"), up);
  const { events, refresh, recovered } = feed();
  await refresh();
  expect(events).toEqual(["failed"]);
  await recovered;
  expect(events).toEqual(["failed", "failed", "failed", "loaded ftpsrv@v0.23"]);
});

test("a failed refresh keeps the counts that are already shown", async () => {
  serve(up, down, up);
  const { events, refresh } = feed();
  await refresh();
  await refresh();
  expect(events).toEqual(["loaded ftpsrv@v0.23"]);
});

test("a slow older answer never replaces a newer one", async () => {
  const slow = Promise.withResolvers<Response>();
  serve(() => slow.promise, up);
  const { events, refresh } = feed();
  const first = refresh();
  await refresh();
  slow.resolve(Response.json({ old: {} }));
  await first;
  expect(events).toEqual(["loaded ftpsrv@v0.23"]);
});
