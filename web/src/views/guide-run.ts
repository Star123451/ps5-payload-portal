import type { AppContext, AppState, Sequence, SequenceStep } from "../app-types";
import { weaveEstimate } from "../cloth";
import { h, setText } from "../dom";
import { operationMessage } from "../messages";
import { payloadKey } from "../store";
import type { Vote } from "../types";
import type { ArtBand } from "./console-art";
import { mayBeThere, resultTitle, stepNote, stepReason } from "./guide-copy";
import { actionRow, button, words, type GuidePage, type Picture } from "./guide-page";
import { updateWebPageLink, webPageLink } from "./web-page";

/** The pages about a set that is being loaded: the restart question, the wait, every pause and the results. */

function sequencePicture(state: AppState, { steps, phase }: Sequence): Picture {
  const over = phase.name === "paused" || phase.name === "done";
  const bands = steps.map((step): ArtBand => {
    const { item, status, answer, at } = step;
    const look = answer === "works" ? "coloured"
      : status === "sending" ? "weaving"
      : status === "failed" ? "failed"
      : mayBeThere(step) ? "plain" : "empty";
    return { id: item.id, name: item.name, note: stepNote(step, over), sha256: item.release.sha256, look, progress: status === "sending" ? weaveEstimate(Date.now() - at) : 0 };
  });
  return { loader: state.loaderStatus.state === "failed" ? "missing" : "ready", bands };
}

export function createAskPage({ state }: AppContext, sequence: Sequence, onAnswer: (restarted: boolean) => void, onBack: () => void): GuidePage {
  const no = button("No, it stayed on", () => onAnswer(false));
  return {
    element: words("Have you restarted your PS5?", "You sent payloads from here before.",
      h("p", null, "A restart stops every payload, so after one we send them again. Without one, we skip what you already have, because a second copy can cause trouble."),
      actionRow(no, button("Yes, I restarted it", () => onAnswer(true)))),
    start: no,
    picture: () => sequencePicture(state, sequence),
    back: { label: "Back", run: onBack },
  };
}

/** One page for the whole set. Only its words change between payloads, so the highlight never moves. */
export function createLoadingPage({ state, actions }: AppContext, sequence: Sequence): GuidePage {
  const { steps } = sequence;
  const title = h("h1", { id: "guide-title" });
  const lead = h("p", { class: "welcome-lead", role: "status" });
  const rows = steps.map((step) => ({ step, note: h("span"), row: h("li") }));
  for (const { step, note, row } of rows) row.append(h("b", null, step.item.name), note);
  const stop = button("", actions.stopSequence);
  return {
    element: words(title, lead, h("ol", { class: "guide-queue" }, ...rows.map(({ row }) => row)),
      h("p", null, "If this page closes, open Payload Portal again and the guide picks up from here."),
      actionRow(stop)),
    start: stop,
    picture: () => sequencePicture(state, sequence),
    update() {
      const waiting = steps.filter(({ status }) => status === "waiting");
      const current = steps.find(({ status }) => status === "sending") ?? waiting[0];
      // Between the last answer and the results there is nothing left to name.
      if (!current) return;
      setText(title, `Starting ${current.item.name}`);
      setText(lead, steps.length === 1 ? "This usually takes about 10 seconds." : `Payload ${steps.indexOf(current) + 1} of ${steps.length}. Each usually takes about 10 seconds.`);
      for (const { step, note, row } of rows) {
        setText(note, step === current ? "Starting" : stepNote(step, false));
        row.classList.toggle("is-now", step === current);
      }
      setText(stop, waiting.some((step) => step !== current) ? "Stop after this one" : "Continue without waiting");
    },
    back: { label: "Stop", run: actions.stopSequence },
  };
}

export function createPausedPage({ state, actions }: AppContext, sequence: Sequence): GuidePage {
  const { steps, phase } = sequence;
  const why = phase.name === "paused" ? phase.why : "stopped";
  const step = steps.find(({ item }) => phase.name === "paused" && item.id === phase.stepId);
  const waiting = steps.filter(({ status }) => status === "waiting");
  const name = step?.item.name ?? waiting[0]?.item.name ?? sequence.preset.name;
  const others = waiting.filter((each) => each !== step).length;
  const sent = steps.filter(mayBeThere);

  const again = button("Try again", () => actions.resumeSequence("retry"));
  const goOn = (label: string) => button(label, () => actions.resumeSequence("continue"));
  const finish = button("Finish here", actions.stopSequence);
  const rest = waiting.find((each) => each !== step)?.item.name;
  const unsent = others === 0 ? null : others === 1 ? `${rest} hasn't been sent yet.` : `The other ${others} haven't been sent yet.`;
  const kept = sent.length ? `${sent.map(({ item }) => item.name).join(" and ")} ${sent.length === 1 ? "was" : "were"} already sent. We can't take that back.` : null;

  const page = {
    failed: () => ({ title: `${name} didn't start`, lead: step?.operation ? operationMessage(state, step.operation).text : "The loader couldn't start it.", more: unsent, buttons: [again, others ? goOn("Go on without it") : null, finish] }),
    lost: () => ({ title: `Lost contact with ${name}`, lead: "The connection dropped, so we can't tell if it's running.", more: "Look for it on the console before you send it again.", buttons: others ? [goOn("Go on"), again, finish] : [finish, again] }),
    loader: () => ({ title: "The loader stopped answering", lead: `${name} wasn't started. Wait a few seconds, then try again.`, more: "If your PS5 restarted, run your jailbreak first. If that doesn't help, look for elfldr and start it yourself.", buttons: [again, finish] }),
    busy: () => ({ title: "The console is still busy", lead: `It's working on something else, so ${name} wasn't sent.`, more: "Wait a moment, then try again.", buttons: [again, finish] }),
    stopped: () => ({ title: "Stopped", lead: `${waiting.length === 1 ? `${waiting[0].item.name} wasn't` : `${waiting.length} payloads weren't`} sent.`, more: kept, buttons: [goOn("Continue"), finish] }),
    returned: () => ({
      title: "Welcome back",
      lead: step && step.status !== "waiting" ? `This page closed while ${name} was starting.` : `This page closed before ${name} was sent.`,
      more: "If your PS5 restarted, everything has to be sent again. Otherwise you can carry on with the rest.",
      buttons: [goOn("Carry on"), button("I restarted my PS5", () => {
        actions.answerRestart(true);
        actions.startSequence();
      }), finish],
    }),
  }[why]();

  return {
    element: words(page.title, page.lead, page.more ? h("p", null, page.more) : null, actionRow(...page.buttons)),
    start: page.buttons[0]!,
    picture: () => sequencePicture(state, sequence),
    back: { label: "Finish here", run: actions.stopSequence },
  };
}

const VOTES: Record<Vote, string> = { works: "Works", broken: "Doesn't work" };

export function createResultsPage(context: AppContext, sequence: Sequence, on: { next(): void; close(): void }): GuidePage {
  const { state, actions } = context;
  const { steps, phase, preset } = sequence;
  const title = h("h1", { id: "guide-title" });
  const lead = h("p", { class: "welcome-lead" });
  const message = h("p", { class: "guide-message", role: "status" });
  const next = button("Next", on.next);
  const cutOff = phase.name === "paused" && phase.why === "returned" ? steps.find(({ item }) => item.id === phase.stepId) : undefined;

  const rows = steps.map((step) => {
    const { item } = step;
    const note = h("p", { class: "guide-state" });
    const how = h("p");
    const link = webPageLink(context, item);
    let sending = false;
    const answer = async (vote: Vote) => {
      if (sending || step.answer === vote) return;
      sending = true;
      setText(message, "Sending your answer.");
      update();
      const error = await actions.answerStep(item.id, vote);
      sending = false;
      setText(message, error ?? "Thanks, your answer counts for others on your firmware.");
      update();
    };
    const votes = (Object.keys(VOTES) as Vote[]).map((vote) => ({ vote, element: button(VOTES[vote], () => void answer(vote)) }));
    const question = h("div", { class: "guide-votes", role: "group", "aria-label": `Did ${item.name} work?` }, h("span", null, "Did it work?"), ...votes.map(({ element }) => element));
    const row = h("li", null, h("div", { class: "guide-result-head" }, h("h2", null, item.name), note), how, h("div", { class: "guide-result-actions" }, question, link));

    const updateRow = () => {
      const there = mayBeThere(step);
      setText(note, stepNote(step, true));
      const reason = stepReason(state, step);
      const use = there ? preset.payloads.find(({ id }) => id === item.id)!.use : null;
      setText(how, [reason, use].filter(Boolean).join(" "));
      // Voting needs a launch from this browser. An older one doesn't count for a step that wasn't sent now.
      question.hidden = !there || step.status === "sending" || state.firmware === null || !state.launched.includes(payloadKey(item));
      for (const { vote, element } of votes) {
        element.setAttribute("aria-pressed", String(step.answer === vote));
        // Not `disabled`: that would drop the controller's focus while the vote is sent.
        element.setAttribute("aria-disabled", String(sending));
      }
      if (link) {
        link.hidden = !there;
        // Only the console's latest launch is still being watched, so an older one may wait for an answer that never comes.
        updateWebPageLink(link, step.operation && step.operation === state.operation ? step.operation.webPage : undefined);
      }
    };
    return { row, question, updateRow };
  });

  function update(): void {
    for (const { updateRow } of rows) updateRow();
    const askable = rows.filter(({ question }) => !question.hidden).length;
    setText(title, cutOff ? "Welcome back" : resultTitle(sequence));
    setText(lead, cutOff ? `This page closed while ${cutOff.item.name} was starting. Did it work?`
      : askable ? `Try ${askable === 1 ? "it now or later, then say if it" : "them now or later, then say if they"} worked.`
      : steps.some(mayBeThere) ? "You can use what is already on your PS5." : "You can start something else from the list.");
  }

  update();
  return {
    element: words(title, lead, h("ul", { class: "guide-results" }, ...rows.map(({ row }) => row)), actionRow(next, message)),
    start: next,
    picture: () => sequencePicture(state, sequence),
    update,
    back: { label: "Go to list", run: on.close },
  };
}
