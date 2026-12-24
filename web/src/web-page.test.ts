import { expect, test } from "bun:test";
import { type Clock, watchWebPage } from "./web-page";

/** Time moves only when the watcher waits or a question takes a while. */
function fakeClock() {
  let time = 0;
  const clock: Clock = {
    now: () => time,
    wait: async (ms) => {
      time += ms;
    },
  };
  return { clock, pass: (ms: number) => (time += ms), now: () => time };
}

function watch(answers: (seconds: number) => boolean, questionMs = 0) {
  const { clock, pass, now } = fakeClock();
  const ended = Promise.withResolvers<{ answered: boolean; at: number; asked: number }>();
  let asked = 0;
  const stop = watchWebPage(
    async () => {
      asked++;
      const answered = answers(now() / 1000);
      pass(questionMs);
      return answered;
    },
    (answered) => ended.resolve({ answered, at: now() / 1000, asked }),
    clock,
  );
  return { ended: ended.promise, stop, asked: () => asked };
}

test("a server that needs 17 s is found within a second of starting", async () => {
  expect(await watch((seconds) => seconds >= 17).ended).toEqual({ answered: true, at: 17, asked: 18 });
});

test("a server that never starts is given up on after a minute", async () => {
  expect(await watch(() => false).ended).toEqual({ answered: false, at: 60, asked: 61 });
});

test("questions that run into their time limit don't stretch the minute by more than one of them", async () => {
  const { answered, at } = await watch(() => false, 2000).ended;
  expect(answered).toBe(false);
  expect(at).toBeLessThanOrEqual(62);
});

test("nothing is reported after the watch was stopped, not even by the question in flight", async () => {
  const question = Promise.withResolvers<boolean>();
  let ended = false;
  const stop = watchWebPage(() => question.promise, () => (ended = true), fakeClock().clock);
  stop();
  question.resolve(true);
  await Bun.sleep(0);
  expect(ended).toBe(false);
});
