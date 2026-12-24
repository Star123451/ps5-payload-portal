import type { AppState, Operation } from "./app-types";
import { hadOlderCopy, isIconWork, operationItem } from "./store";
import type { CatalogItem } from "./types";

export interface Message {
  title: string;
  text: string;
}

/** What to tell someone about an operation, from its first moment to its end. */
export function operationMessage(state: AppState, operation: Operation, elapsedMs = 0): Message {
  if (operation.outcome !== "failed" && isIconWork(operation)) return iconMessage(operation, elapsedMs);
  const item = operationItem(state, operation);
  const name = item?.name ?? operation.payloadId ?? "";
  const here = state.onConsole ? "this console" : "your PS5";
  if (operation.outcome === "failed") return failureMessage(state, operation, item, name);

  if (operation.webPage) return webPageMessage(operation, name);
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

/** A page that answers means a server is up. Whether the payload works is for the person to say. */
function webPageMessage(operation: Operation, name: string): Message {
  const { webPage, outcome } = operation;
  const finished = outcome === "finished";
  if (webPage === "ready") {
    if (hadOlderCopy(operation)) return { title: `${name} was already running`, text: "Its web page answered before this launch, so it may belong to the copy you started earlier." };
    return { title: `${name} is running`, text: "Its web page is ready." };
  }
  if (webPage === "no-answer") {
    return { title: finished ? `${name} finished` : `${name} was started`, text: "Its web page never answered. The payload may have stopped or doesn't work on this firmware." };
  }
  if (finished) return { title: `${name} finished`, text: "The loader reported no errors, but its web page isn't ready yet." };
  return { title: `Starting ${name}`, text: "Starting. Its web page isn't ready yet." };
}

/** From here on the icon dialog offers a way out. */
export const ICON_OVERDUE_MS = 60_000;
const ICON_SLOW_MS = 20_000;

function iconMessage({ kind, outcome }: Operation, elapsedMs: number): Message {
  const adding = kind === "add-icon";
  if (outcome !== "working") {
    return adding
      ? { title: "Icon added", text: "Look for Payload Portal in the Media tab of your home screen. If it isn't there yet, give it a few seconds." }
      : { title: "Icon removed", text: "Payload Portal is gone from your home screen. If it's still there, give it a few seconds." };
  }
  const title = adding ? "Adding the icon" : "Removing the icon";
  if (elapsedMs >= ICON_OVERDUE_MS) return { title, text: "This is taking unusually long. You can close this and check the home screen." };
  if (elapsedMs >= ICON_SLOW_MS) return { title, text: "Still working. Some consoles take longer." };
  return { title, text: adding ? "This usually takes about 15 seconds." : "This can take a few seconds." };
}

/** Where files stayed behind after the icon itself was removed, or null. */
export function iconLeftovers({ kind, detail }: Operation): string | null {
  return kind === "remove-icon" ? (/icon removed, but files remain in (.+)$/.exec(detail ?? "")?.[1] ?? null) : null;
}

function failureMessage(state: AppState, operation: Operation, item: CatalogItem | undefined, name: string): Message {
  const { kind, reason } = operation;
  const list = savedListSentence(state, operation, item);
  const icon = kind === "add-icon" ? "added" : kind === "remove-icon" ? "removed" : null;
  const leftovers = iconLeftovers(operation);
  if (leftovers) return { title: "Icon removed", text: `The icon was removed, but some files are still on the console in ${leftovers}.` };
  const failed = icon ? `The icon wasn't ${icon}` : kind === "save" ? `${name} wasn't saved` : kind === "remove" ? `${name} wasn't deleted` : `${name} didn't start`;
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
      if (icon) return { title: `Lost contact while ${kind === "add-icon" ? "adding" : "removing"} the icon`, text: `The connection dropped, so we can't tell if the icon was ${icon}. Look at the home screen.` };
      return lostMessage(state, operation, name, list);
    case "loader-error":
      return { title: failed, text: "The loader couldn't fetch or start the file. Check that the console is online, then try again." };
    case "helper-error":
      if (icon) return { title: failed, text: "The console reported a problem. You can try again." };
      if (operation.detail?.includes("was blocked")) return { title: failed, text: "This version was blocked because something is wrong with it. Delete any saved copy, and look for another version." };
      if (operation.detail?.includes("never checked")) return { title: failed, text: "This copy was saved before the console could check payloads, and its version is no longer listed. Delete it and save the current version." };
      if (operation.detail?.includes("signed list")) return { title: failed, text: "This version isn't in this console's signed list yet. Close Payload Portal, open it again in a few minutes, then try again." };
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
