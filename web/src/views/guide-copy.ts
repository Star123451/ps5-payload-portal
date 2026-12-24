import type { AppState, Sequence, SequenceStep, StepStatus } from "../app-types";
import { EXCLUSIVE } from "../presets";

/** What the guide says about payloads it sent. "Started" is the most the loader's answer can support. */

type Standing = "started" | "sent" | "already" | "not-sent";

const STANDING: Record<StepStatus, Standing> = {
  waiting: "not-sent",
  sending: "sent",
  finished: "started",
  running: "started",
  silent: "sent",
  failed: "not-sent",
  lost: "sent",
  "cut-off": "sent",
  "sent-before": "already",
  clash: "not-sent",
  "page-answers": "already",
};

/** Whether it may be on the console now, so there is something to try. */
export const mayBeThere = ({ status }: SequenceStep) => STANDING[status] !== "not-sent";

const SHORT: Record<StepStatus, string> = {
  waiting: "Waiting",
  sending: "Starting",
  // A payload that printed something and then crashed looks just like one that ended well.
  finished: "Started",
  running: "Started",
  silent: "Sent, no answer",
  failed: "Didn't start",
  lost: "Lost contact",
  "cut-off": "Sent, no answer seen",
  "sent-before": "Sent earlier, not again",
  clash: "Not sent",
  "page-answers": "Already there, not sent",
};

export function stepNote({ status, answer }: SequenceStep, over: boolean): string {
  if (answer) return answer === "works" ? "You said it works" : "You said it doesn't work";
  return over && status === "waiting" ? "Not sent" : SHORT[status];
}

/** What to know before following a step's own instructions, or why they don't apply. Null when its note says it all. */
export function stepReason(state: AppState, { item, status, answer }: SequenceStep): string | null {
  if (answer) return null;
  switch (status) {
    case "waiting":
      return "You can run it from the list whenever you like.";
    case "failed":
      return "The loader couldn't start it. You can try again from the list.";
    case "clash":
      return `It can clash with ${rivals(state, item.id)}, which was sent before. Restart the PS5 before you switch.`;
    case "silent":
      return "It printed nothing, so we can't tell if it started.";
    case "lost":
    case "cut-off":
      return "We can't tell if it started.";
    default:
      return null;
  }
}

/** True for a payload that can't run beside certain others. */
export const isExclusive = (id: string) => EXCLUSIVE.some((group) => group.includes(id));

function rivals(state: AppState, id: string): string {
  const ids = EXCLUSIVE.filter((group) => group.includes(id)).flat().filter((other) => other !== id);
  return ids.map((other) => state.catalog.find((entry) => entry.id === other)?.name ?? other).join(" or ");
}

export function resultTitle({ steps }: Sequence): string {
  const count = (standing: Standing) => steps.filter(({ status }) => STANDING[status] === standing).length;
  const total = steps.length;
  const started = count("started");
  const sent = count("sent");
  const already = count("already");
  if (total === 1) {
    const [{ item, status }] = steps;
    if (status === "failed") return `${item.name} didn't start`;
    return `${item.name} ${{ started: "started", sent: "was sent", already: "was already there", "not-sent": "wasn't sent" }[STANDING[status]]}`;
  }
  const all = total === 2 ? "Both" : `All ${total}`;
  if (started === total) return `${all} started`;
  if (already === total) return `${all} were already there`;
  if (started + sent === total) return `${all} were sent`;
  if (started + sent + already === total) return "That's all of them";
  const there = started + sent + already;
  if (there === 0) return "Nothing was started";
  return `${there} of ${total} ${there === started ? "started" : there === 1 ? "was sent" : "were sent"}`;
}
