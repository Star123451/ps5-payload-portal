import type { CatalogItem, CommunityReports, FailureReason, Loader, SavedPayload, Vote } from "./types";

export type Category = CatalogItem["category"];

/** Mirrors the URL hash: #/, #/<category>, #/p/<id>, #/saved, #/connect. */
export type Route =
  | { name: "browse"; category: Category | null }
  | { name: "detail"; id: string }
  | { name: "saved" }
  | { name: "connect" };

export type LoaderStatus =
  | { state: "not-set" } // a phone or PC that has no console address yet
  | { state: "checking" }
  | { state: "ready" }
  | { state: "failed"; reason: FailureReason; detail: string };

export type OperationKind = "run" | "run-saved" | "save" | "remove" | "add-icon" | "remove-icon";

/** The one thing the console is doing or last did. Only one runs at a time. */
export interface Operation {
  kind: OperationKind;
  /** Null for the icon operations. */
  payloadId: string | null;
  output: string;
  /** Download progress while saving, 0 to 100. */
  percent: number;
  /** "silent" and a failed operation with reason "connection-lost" both mean the real outcome is unknown. */
  outcome: "working" | "finished" | "running" | "silent" | "failed";
  reason?: FailureReason;
  detail?: string;
  /** Whether the payload's own web page answers yet. Absent when it has none or we can't check from this browser. */
  webPage?: "waiting" | "ready" | "no-answer";
}

/** A reviewed set of payloads for one purpose, offered in the first-visit guide. */
export interface Preset {
  id: string;
  name: string;
  /** What the person can do afterwards. */
  purpose: string;
  /** In launch order. */
  payloads: readonly { id: string; does: string; use: string }[];
}

export type StepStatus =
  | "waiting"
  | "sending"
  | "finished"
  | "running"
  | "silent"
  | "failed"
  | "lost" // the connection dropped or never answered, so it may be running
  | "cut-off" // our page went away after it may have been sent
  | "sent-before" // not sent, because this console start already had it
  | "clash" // not sent, because a payload it can't run beside was sent
  | "page-answers"; // not sent, because something already answers at its address

export interface SequenceStep {
  /** A copy, so the version and the vote match what was sent. */
  item: CatalogItem;
  status: StepStatus;
  /** When sending began, 0 before. */
  at: number;
  /** What the person said about it here. Kept apart from votes, which may be from an earlier day. */
  answer: Vote | null;
  /** Output and failure reason. Only known to the page that sent it. */
  operation?: Operation;
}

export type SequencePhase =
  | { name: "review"; askRestart: boolean }
  | { name: "running" }
  | { name: "paused"; why: "failed" | "lost" | "loader" | "busy" | "stopped" | "returned"; stepId: string | null }
  | { name: "done" };

/** One preset being loaded, one payload at a time. */
export interface Sequence {
  preset: Preset;
  steps: SequenceStep[];
  phase: SequencePhase;
}

export interface AppState {
  route: Route;
  catalog: CatalogItem[];
  reports: CommunityReports;
  /** True when community reports could not be loaded, so their absence says nothing about a payload. */
  reportsFailed: boolean;
  /** The console's own firmware, or the one a phone or PC visitor picked. */
  firmware: string | null;
  onConsole: boolean;
  loader: Loader | null;
  loaderStatus: LoaderStatus;
  /** Null until the console has been asked. */
  saved: SavedPayload[] | null;
  /** This browser's own votes, keyed "<id>@<version> <firmware>". */
  votes: Record<string, Vote>;
  /** "<id>@<version>" of payloads launched from this browser. Voting is offered only for these. */
  launched: string[];
  operation: Operation | null;
  /** Whether the home screen icon is installed. Null until known, and when the console can't say. */
  iconInstalled: boolean | null;
  /** The first-visit guide is open. Only ever set on the console. */
  welcome: boolean;
  /** The preset the guide is reviewing, loading or reporting on. */
  sequence: Sequence | null;
}

export interface Actions {
  navigate(route: Route): void;
  back(): void;
  /** Checks the loader; on phones and PCs also sets the console address first. */
  connect(host?: string): Promise<void>;
  setFirmware(firmware: string): void;
  run(item: CatalogItem): Promise<void>;
  runSaved(saved: SavedPayload): Promise<void>;
  save(item: CatalogItem): Promise<void>;
  remove(id: string): Promise<void>;
  refreshSaved(): Promise<void>;
  addIcon(): Promise<void>;
  removeIcon(): Promise<void>;
  /** Null withdraws the vote. Resolves to an error message, or null when it was counted. */
  vote(item: CatalogItem, result: Vote | null): Promise<string | null>;
  dismissOperation(): void;
  /** Opens the guide again from the connection page. */
  openWelcome(): void;
  /** Closes the guide, forgets its sequence and remembers that it was seen. */
  closeWelcome(): void;
  /** Starts reviewing a preset. Does nothing when it can't be offered. */
  openPreset(id: string): void;
  /** Whether the console restarted since payloads were last sent from here. */
  answerRestart(restarted: boolean): void;
  startSequence(): void;
  /** Sends nothing more. What was already sent can't be taken back. */
  stopSequence(): void;
  /** "retry" sends the paused step again, "continue" leaves it as it is. */
  resumeSequence(choice: "continue" | "retry"): void;
  /** Records the answer and sends it as a vote. Resolves like vote(). */
  answerStep(payloadId: string, answer: Vote): Promise<string | null>;
  closeSequence(): void;
}

export interface AppContext {
  readonly state: AppState;
  readonly actions: Actions;
}

/**
 * A view builds its DOM once and patches it in update(), so focus and scroll survive state changes.
 * Give focusable elements that may be rebuilt a stable data-focus-key.
 */
export interface View {
  readonly element: HTMLElement;
  update(): void;
  /** Triangle and Square. Return a short label for the button hint bar, or omit when unused. */
  readonly secondary?: { label: string; run(): void };
  readonly tertiary?: { label: string; run(): void };
  destroy?(): void;
}

export type ViewFactory = (context: AppContext) => View;
