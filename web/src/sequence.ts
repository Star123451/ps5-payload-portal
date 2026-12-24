import type { AppState, Operation, Sequence, SequencePhase, SequenceStep, StepStatus } from "./app-types";
import { EXCLUSIVE, PRESETS, resolvePreset, type PresetOffer } from "./presets";
import type { CatalogItem, Result, Vote } from "./types";

/** Loads a preset one payload at a time. It never sends anything by itself after a failure, a stop or a return to the page. */

/** The loader answers a check only once it has downloaded and started what came before, which can outlast one try. */
const CHECK_TRIES = 3;

export interface Launch {
  operation: Operation;
  /** False when it was stopped before anything was sent. */
  requested: boolean;
}

/** What was sent since the console started, as far as this browser knows. */
export interface Ledger {
  /** When this payload was last sent, by this page or an earlier one. */
  sentAt(id: string): number | undefined;
  /** Whether this very page sent it. The page can't be older than the console's start, so this needs no question. */
  sentHere(id: string): boolean;
  add(id: string): void;
  clear(which: "earlier" | "all"): void;
}

export interface SequencerDeps {
  state: AppState;
  ledger: Ledger;
  emit(): void;
  /** Must be done when it returns, because the PS5 can kill the page right after. Null forgets the record. */
  store(record: SequenceRecord | null): void;
  check(): Promise<Result>;
  noteCheck(result: Result): void;
  /** False for a payload without a web page. */
  pageAnswers(item: CatalogItem): Promise<boolean>;
  /** Null when it couldn't start because something else is under way. */
  launch(item: CatalogItem): Promise<Launch | null>;
  stopListening(): void;
}

export interface SequenceRecord {
  preset: string;
  at: number;
  done: boolean;
  /** The step a pause was about. */
  stepId: string | null;
  steps: { id: string; version: string; status: StepStatus; at: number; answer: Vote | null }[];
}

export interface Sequencer {
  open(offer: PresetOffer): void;
  answerRestart(restarted: boolean): void;
  start(): void;
  stop(): void;
  /** Pauses without waiting for anything, for when the page is going away. */
  leave(): void;
  resume(choice: "continue" | "retry"): void;
  answer(step: SequenceStep, answer: Vote): void;
  close(): void;
}

const groupOf = (id: string) => EXCLUSIVE.find((group) => group.includes(id)) ?? [id];

function classify(sent: Launch | null): StepStatus {
  if (!sent?.requested) return "waiting";
  const { outcome, reason } = sent.operation;
  if (outcome === "finished" || outcome === "running" || outcome === "silent") return outcome;
  // The loader answered a moment ago, so a request that got no answer may still have arrived.
  return reason === "connection-lost" || reason === "unreachable" ? "lost" : "failed";
}

function freshStep(item: CatalogItem): SequenceStep {
  return { item, status: "waiting", at: 0, answer: null };
}

/** Rebuilds a sequence from its record, or returns null when the catalog has moved on since. It never comes back as running. */
export function restoreSequence(record: SequenceRecord, catalog: readonly CatalogItem[], sentAt: Ledger["sentAt"]): Sequence | null {
  const preset = PRESETS.find(({ id }) => id === record.preset);
  const items = preset && resolvePreset(preset, catalog);
  if (!items || items.length !== record.steps.length) return null;
  if (!items.every((item, i) => item.id === record.steps[i].id && item.release.version === record.steps[i].version)) return null;

  let { stepId } = record;
  const steps = record.steps.map(({ id, status, at, answer }, i): SequenceStep => {
    if (status !== "sending") return { item: items[i], status, at, answer };
    stepId = id;
    // Written down just before the request, so its absence proves that nothing was sent.
    return (sentAt(id) ?? 0) >= at ? { item: items[i], status: "cut-off", at, answer } : freshStep(items[i]);
  });
  return { preset: preset!, steps, phase: record.done ? { name: "done" } : { name: "paused", why: "returned", stepId } };
}

export function createSequencer({ state, ledger, ...deps }: SequencerDeps): Sequencer {
  /** A newer turn ends the older one at its next step. */
  let turn = 0;
  /** Turns never overlap, so continuing right after a stop can't send the same payload twice. */
  let turns = Promise.resolve();

  function save(): void {
    const { sequence } = state;
    if (!sequence || sequence.phase.name === "review") return deps.store(null);
    const { preset, steps, phase } = sequence;
    deps.store({
      preset: preset.id,
      at: Date.now(),
      done: phase.name === "done",
      stepId: phase.name === "paused" ? phase.stepId : null,
      steps: steps.map(({ item, status, at, answer }) => ({ id: item.id, version: item.release.version, status, at, answer })),
    });
  }

  function enter(sequence: Sequence, phase: SequencePhase): void {
    sequence.phase = phase;
    save();
    deps.emit();
  }

  function go(sequence: Sequence): void {
    const mine = ++turn;
    enter(sequence, { name: "running" });
    turns = turns.then(() => drive(sequence, () => turn === mine));
  }

  /** Ends the running turn. Whatever it was waiting for still records its own result. */
  function halt(why: "stopped" | "returned"): void {
    const { sequence } = state;
    if (sequence?.phase.name !== "running") return;
    turn++;
    enter(sequence, { name: "paused", why, stepId: sequence.steps.find(({ status }) => status === "sending")?.item.id ?? null });
  }

  /** Leaves out what must not be sent again or beside something that was sent. */
  function skipSent(steps: SequenceStep[], sent: (id: string) => boolean): void {
    for (const step of steps) {
      const { id } = step.item;
      if (sent(id)) step.status = "sent-before";
      else if (groupOf(id).some(sent)) step.status = "clash";
    }
  }

  async function drive(sequence: Sequence, current: () => boolean): Promise<void> {
    while (current()) {
      const step = sequence.steps.find(({ status }) => status === "waiting");
      if (!step) return enter(sequence, { name: "done" });
      const { item } = step;
      const pause = (why: "failed" | "lost" | "loader" | "busy") => enter(sequence, { name: "paused", why, stepId: item.id });

      let free = await deps.check();
      for (let tries = 1; tries < CHECK_TRIES && current() && !free.ok && free.reason === "unreachable"; tries++) free = await deps.check();
      if (!current()) return;
      deps.noteCheck(free);
      if (!free.ok) return pause("loader");

      const taken = await deps.pageAnswers(item);
      if (!current()) return;
      if (taken) {
        step.status = "page-answers";
        save();
        deps.emit();
        continue;
      }

      // Saved before the request, because the PS5 may kill the page without any event.
      step.status = "sending";
      step.at = Date.now();
      save();
      const sent = await deps.launch(item);
      // Recorded even if this turn is over by now, since the request may have gone out.
      step.status = classify(sent);
      step.operation = sent?.operation;
      if (step.status === "lost") ledger.add(item.id);
      if (current()) {
        if (!sent) return pause("busy");
        if (step.status === "failed") return pause(sent.operation.reason === "not-a-loader" ? "loader" : "failed");
        if (step.status === "lost") return pause("lost");
      }
      save();
      deps.emit();
    }
  }

  const sequencer: Sequencer = {
    open({ preset, items }) {
      const steps = items.map(freshStep);
      skipSent(steps, ledger.sentHere);
      // We can't see a restart, so what an earlier visit sent may be running or gone.
      const related = items.flatMap(({ id }) => groupOf(id));
      const askRestart = related.some((id) => ledger.sentAt(id) !== undefined && !ledger.sentHere(id));
      state.sequence = { preset, steps, phase: { name: "review", askRestart } };
      save();
      deps.emit();
    },

    answerRestart(restarted) {
      const { sequence } = state;
      if (!sequence || sequence.phase.name === "running") return;
      if (sequence.phase.name !== "review") {
        if (!restarted) return;
        // The console restarted after this sequence, so nothing it sent is left.
        ledger.clear("all");
        sequence.steps = sequence.steps.map(({ item }) => freshStep(item));
      } else if (restarted) ledger.clear("earlier");
      else skipSent(sequence.steps, (id) => ledger.sentAt(id) !== undefined);
      enter(sequence, { name: "review", askRestart: false });
    },

    start() {
      const { sequence } = state;
      if (sequence?.phase.name !== "review" || sequence.phase.askRestart) return;
      if (state.loaderStatus.state !== "ready" || state.operation?.outcome === "working") return;
      go(sequence);
    },

    stop() {
      const { sequence } = state;
      if (sequence?.phase.name === "paused") {
        if (sequence.steps.every(({ status }) => status === "waiting")) return sequencer.close();
        return enter(sequence, { name: "done" });
      }
      halt("stopped");
      deps.stopListening();
    },

    leave() {
      halt("returned");
    },

    resume(choice) {
      const { sequence } = state;
      if (sequence?.phase.name !== "paused") return;
      const { stepId } = sequence.phase;
      const index = sequence.steps.findIndex(({ item }) => item.id === stepId);
      // A step that still reads "sending" was only just stopped, and what became of it isn't known yet.
      if (choice === "retry" && index >= 0 && sequence.steps[index].status !== "sending") sequence.steps[index] = freshStep(sequence.steps[index].item);
      go(sequence);
    },

    answer(step, answer) {
      step.answer = answer;
      save();
      deps.emit();
    },

    close() {
      const listening = state.sequence?.phase.name === "running";
      turn++;
      state.sequence = null;
      save();
      if (listening) deps.stopListening();
      deps.emit();
    },
  };
  return sequencer;
}
