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
  /** Closes the guide and remembers that it was seen. */
  closeWelcome(): void;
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
