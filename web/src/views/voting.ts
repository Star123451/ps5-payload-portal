import type { AppContext, View } from "../app-types";
import { h, setText } from "../dom";
import { svg } from "../firmware";
import type { CatalogItem, Vote } from "../types";

const LABEL: Record<Vote, string> = { works: "Works", broken: "Doesn’t work" };

/** Shown on the chosen answer, so its colour isn't the only sign. */
function check(): SVGElement {
  const mark = svg("svg", { class: "fw-check", viewBox: "0 0 24 24", "aria-hidden": "true" });
  mark.append(svg("path", { d: "M4 13 9.500 18.500 20 6.500", fill: "none", stroke: "currentColor", "stroke-width": 3.5 }));
  return mark;
}

/** `named` puts the version in the question, for when it isn't the one the page is about. */
export function createVoting(context: AppContext, item: CatalogItem, named = false): View {
  const release = `${item.id}@${item.release.version}`;
  let pending = false;
  let error: { key: string; text: string } | null = null;

  const voteKey = () => `${release} ${context.state.firmware}`;

  const send = async (vote: Vote | null) => {
    const key = voteKey();
    if (pending || vote === (context.state.votes[key] ?? null)) return;
    pending = true;
    error = null;
    update();
    const text = await context.actions.vote(item, vote);
    pending = false;
    if (text !== null) error = { key, text };
    update();
  };

  const works = h("button", { type: "button", class: "btn", "data-focus-key": "vote-works", click: () => void send("works") }, check(), LABEL.works);
  const broken = h("button", { type: "button", class: "btn", "data-focus-key": "vote-broken", click: () => void send("broken") }, check(), LABEL.broken);
  const withdraw = h("button", { type: "button", class: "btn", "data-focus-key": "vote-withdraw", click: () => void send(null) }, "Withdraw");
  const setFirmware = h(
    "button",
    { type: "button", class: "btn", "data-focus-key": "vote-firmware", click: () => context.actions.navigate({ name: "connect" }) },
    "Set your firmware",
  );
  const question = h("h2");
  const message = h("p", { class: "fw-voting-message", role: "status" });
  const root = h("section", { class: "fw-voting" }, h("div", { class: "fw-voting-head" }, question, h("div", { class: "fw-voting-buttons" }, works, broken, withdraw, setFirmware)), message);

  function update(): void {
    const { firmware, launched, votes } = context.state;
    const key = voteKey();
    const chosen = votes[key] ?? null;
    root.hidden = !launched.includes(release);

    const subject = named ? item.release.version : "it";
    setText(question, firmware ? `Did ${subject} work on ${firmware}?` : `Did ${subject} work?`);
    works.setAttribute("aria-pressed", String(chosen === "works"));
    broken.setAttribute("aria-pressed", String(chosen === "broken"));
    // Not `disabled`: that would drop the controller's focus while the vote is sent.
    for (const button of [works, broken, withdraw]) button.setAttribute("aria-disabled", String(pending));

    const withdrawHadFocus = document.activeElement === withdraw;
    works.hidden = broken.hidden = firmware === null;
    withdraw.hidden = firmware === null || chosen === null;
    setFirmware.hidden = firmware !== null;
    if (withdrawHadFocus && withdraw.hidden) works.focus();

    const failure = !pending && error?.key === key ? error.text : null;
    message.classList.toggle("fw-is-broken", failure !== null);
    if (failure !== null) setText(message, failure);
    else if (pending) setText(message, "Sending your answer.");
    else if (firmware === null) setText(message, "Answers are counted per firmware, so set yours first.");
    else if (chosen) setText(message, `You answered “${LABEL[chosen]}” for ${item.release.version}. You can change or withdraw it.`);
    else setText(message, "Your answer joins the community count. It doesn’t make this payload verified.");
  }

  update();
  return { element: root, update };
}
