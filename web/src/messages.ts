import type { AppState, Operation } from "./app-types";
import type { CatalogItem } from "./types";

export interface Message {
  title: string;
  text: string;
}

/** What to tell someone about an operation, from its first moment to its end. */
export function operationMessage(state: AppState, operation: Operation): Message {
  const item = state.catalog.find((entry) => entry.id === operation.payloadId);
  const name = item?.name ?? operation.payloadId ?? "";
  const here = state.onConsole ? "this console" : "your PS5";
  if (operation.outcome === "failed") return failureMessage(state, operation, item, name);

  if (operation.kind === "save") {
    if (operation.outcome === "working") {
      return operation.percent < 100
        ? { title: `Saving ${name}`, text: `Downloading ${item?.release.version ?? "it"} to ${here}.` }
        : { title: `Saving ${name}`, text: "Comparing the file with the published checksum." };
    }
    return { title: `${name} is saved`, text: `Checksum matches. It stays on ${here} until you delete it, and starts only when you run it.` };
  }

  if (state.loader?.mode === "tab") {
    return { title: `${name} opened in a new tab`, text: "That tab shows what the payload prints. This browser can't read it here." };
  }
  if (operation.outcome === "working") {
    return operation.output
      ? { title: `${name} started`, text: "Listening to what it prints." }
      : { title: `Starting ${name}`, text: `Sending it to ${here}. Large payloads take a moment.` };
  }
  if (operation.outcome === "silent") return { title: `${name} was sent`, text: "No output yet, so we can't tell if it started." };
  if (operation.outcome === "running") return { title: `${name} is running`, text: "It keeps running after you leave this page." };
  return { title: `${name} finished`, text: "The loader reported no errors." };
}

function failureMessage(state: AppState, operation: Operation, item: CatalogItem | undefined, name: string): Message {
  const { kind, reason } = operation;
  const list = savedListSentence(state, operation, item);
  const failed = kind === "save" ? `${name} wasn't saved` : kind === "remove" ? `${name} wasn't deleted` : `${name} didn't start`;
  switch (reason) {
    case "unreachable":
      return { title: failed, text: state.onConsole ? "The loader didn't answer. Start elfldr on the console, then try again." : "Nothing answered at your PS5's address. Check the address and that elfldr is running, then try again." };
    case "not-a-loader":
      return { title: failed, text: "Something other than elfldr answered on port 9021. Restart the console, run your jailbreak, then try again." };
    case "busy":
      return { title: failed, text: "The console was still working on something else. Wait a moment, then try again." };
    case "hash-mismatch":
      return { title: failed, text: "The console received a different file from the one we published and threw it away. Try again. If it happens twice, don't run this payload." };
    case "connection-lost":
      return lostMessage(state, operation, name, list);
    case "loader-error":
      return { title: failed, text: "The loader couldn't fetch or start the file. Check that the console is online, then try again." };
    case "helper-error":
      if (kind === "remove") return { title: reachedGoal(state, operation) ? `${name} is deleted` : failed, text: `The console reported a problem. ${list}` };
      return { title: failed, text: `Check the free space on the console, then try again. ${list}` };
    default:
      // Only a tab that the browser refused to open fails without a reason.
      return { title: "The browser blocked the new tab", text: `Allow pop-ups for ${location.host}, then try again.` };
  }
}

/** The connection dropped after the request arrived, so only the saved list can say what happened. */
function lostMessage(state: AppState, operation: Operation, name: string, list: string): Message {
  if (operation.kind === "save") {
    if (reachedGoal(state, operation)) return { title: `${name} is saved`, text: `The connection dropped, but it got there. ${list}` };
    return { title: `Lost contact while saving ${name}`, text: `The connection dropped. ${list} The console may still be downloading, so look again in a moment.` };
  }
  if (operation.kind === "remove") {
    if (reachedGoal(state, operation)) return { title: `${name} is deleted`, text: `The connection dropped. ${list}` };
    return { title: `Lost contact while deleting ${name}`, text: `The connection dropped. ${list}` };
  }
  return { title: `Lost contact with ${name}`, text: "The connection dropped, so we can't tell if it's running. Check on the console before you run it again." };
}

function savedListSentence({ saved }: AppState, { kind, payloadId }: Operation, item: CatalogItem | undefined): string {
  if (!saved) return "The saved list couldn't be read, so we can't tell what is on the console.";
  const copy = saved.find((entry) => entry.id === payloadId);
  if (!copy) return kind === "remove" ? "The saved list no longer shows it." : "The saved list doesn't show it.";
  return `The saved list shows ${copy.version}${item && copy.sha256 === item.release.sha256 ? " with the published checksum" : ""}.`;
}

/** True when the saved list proves that a save or delete worked, whatever the connection said. */
export function reachedGoal({ saved, catalog }: AppState, { kind, payloadId }: Operation): boolean {
  const copy = saved?.find((entry) => entry.id === payloadId);
  if (kind === "remove") return saved !== null && !copy;
  const item = catalog.find((entry) => entry.id === payloadId);
  return kind === "save" && !!copy && copy.sha256 === item?.release.sha256;
}
