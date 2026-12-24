import type { AppContext, Operation, View } from "../app-types";
import { type ClothOptions, drawCloth } from "../cloth";
import { h, REDUCED_MOTION, setText } from "../dom";
import { operationMessage, reachedGoal } from "../messages";
import { hasDialog } from "../store";
import type { CatalogItem, SavedPayload } from "../types";
import { scrollWithArrows } from "./scroll";
import { createVoting } from "./voting";
import { webPageLink } from "./web-page";

const DYE_MS = 1100;

/** Covers the page while the console works on something, and says how it ended. */
export function createOperation(context: AppContext): View {
  const { state } = context;
  const element = h("div", { class: "operation", role: "dialog", "aria-labelledby": "operation-title", hidden: true });
  let shown: Operation | null = null;
  let page: { update(): void; destroy(): void } | null = null;

  return {
    element,
    update() {
      const { operation } = state;
      const visible = operation !== null && hasDialog(operation);
      if (visible && operation === shown) {
        page?.update();
        return;
      }
      page?.destroy();
      page = null;
      shown = visible ? operation : null;
      element.hidden = !visible;
      // Focus is confined to anything marked modal, so the mark must come and go with the dialog.
      if (visible) element.setAttribute("aria-modal", "true");
      else element.removeAttribute("aria-modal");
      if (visible) page = createPage(context, operation, element);
    },
  };
}

function createPage(context: AppContext, operation: Operation, root: HTMLElement): { update(): void; destroy(): void } {
  const { state, actions } = context;
  const item = state.catalog.find((entry) => entry.id === operation.payloadId);
  const saved = state.saved?.find((entry) => entry.id === operation.payloadId);
  const isLaunch = operation.kind === "run" || operation.kind === "run-saved";
  const sha256 = (operation.kind === "save" || operation.kind === "run" ? item?.release.sha256 : (saved?.sha256 ?? item?.release.sha256)) ?? "";

  const title = h("h1", { id: "operation-title", tabindex: "-1" });
  const text = h("p", { class: "operation-text", role: "status" });
  const percent = h("p", { class: "operation-percent" });
  const detail = h("p", { class: "operation-detail" });
  const output = h("pre", { class: "operation-output" });
  const stopScrolling = scrollWithArrows(output, "Payload output");
  const buttons = h("div", { class: "operation-actions" });
  const extra = h("div", { class: "operation-extra" });
  const left = h("canvas");
  const right = h("canvas");
  const cloth = h("div", { class: "operation-cloth", "aria-hidden": "true" }, left, right);
  const voting = isLaunch && item && operation.kind === "run" ? createVoting(context, item) : null;
  if (voting) extra.append(voting.element);

  root.replaceChildren(h("div", { class: "operation-main" }, title, text, percent, detail, output, buttons, extra), cloth);
  root.dataset.kind = operation.kind;

  const drawRight = (options: ClothOptions, sum = sha256) => drawCloth(right, sum, { half: "right", threads: 16, ...options });
  drawCloth(left, sha256, { half: "left", threads: 16 });
  if (operation.kind !== "save") drawRight({});

  let frame = 0;
  /** The console has checked the file: its half takes the colours of the published one, then the seam closes. */
  const dye = () => {
    if (REDUCED_MOTION.matches) {
      drawRight({});
      cloth.dataset.seam = "closed";
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      const progress = Math.min(1, Math.max(0, (now - start) / DYE_MS));
      drawRight({ dyed: progress });
      if (progress < 1) frame = requestAnimationFrame(step);
      else cloth.dataset.seam = "closed";
    };
    frame = requestAnimationFrame(step);
  };

  let outcome: Operation["outcome"] | null = null;
  const settle = () => {
    outcome = operation.outcome;
    root.dataset.outcome = outcome;
    if (operation.kind === "save") {
      if (outcome === "finished" || (outcome === "failed" && operation.reason === "connection-lost" && reachedGoal(state, operation))) dye();
      else if (operation.reason === "hash-mismatch") {
        drawRight({}, receivedChecksum(operation) ?? "");
        cloth.dataset.seam = "broken";
      } else cloth.dataset.seam = "open";
    }
    const next = buttonsFor(operation, item, saved);
    buttons.replaceChildren(...next);
    buttons.hidden = next.length === 0;
    (next[0] ?? title).focus({ preventScroll: true });
  };

  const update = () => {
    const atEnd = output.scrollTop + output.clientHeight >= output.scrollHeight - 8;
    if (outcome !== operation.outcome) settle();
    const message = operationMessage(state, operation);
    setText(title, message.title);
    setText(text, message.text);

    const downloading = operation.kind === "save" && operation.outcome === "working";
    percent.hidden = !downloading;
    setText(percent, `${operation.percent}%`);
    if (downloading) drawRight({ undyed: true, woven: operation.percent / 100 });

    // Nobody spoke when nothing answered, and the text above already says so.
    detail.hidden = operation.outcome !== "failed" || !operation.detail || operation.reason === "unreachable" || operation.reason === "connection-lost" || operation.reason === "busy";
    const received = receivedChecksum(operation);
    setText(detail, detail.hidden ? "" : received ? `Published ${sha256}\nReceived ${received}` : `The console said: ${operation.detail}`);

    const heard = readable(operation.output);
    output.hidden = !isLaunch || state.loader?.mode === "tab" || (operation.outcome === "failed" && !heard);
    setText(output, heard || (operation.outcome === "working" ? "Waiting for output" : "It printed nothing."));

    voting?.update();
    extra.hidden = operation.outcome === "working" || operation.outcome === "failed";
    // Last, because new buttons and the question make the output box shorter.
    if (atEnd) output.scrollTop = output.scrollHeight;
  };
  update();

  return {
    update,
    destroy() {
      cancelAnimationFrame(frame);
      stopScrolling();
      voting?.destroy?.();
      delete root.dataset.outcome;
    },
  };

  function button(label: string, onClick: () => void, primary = false): HTMLButtonElement {
    return h("button", { class: primary ? "btn primary" : "btn", type: "button", click: onClick }, label);
  }

  function buttonsFor(current: Operation, payload: CatalogItem | undefined, copy: SavedPayload | undefined): HTMLElement[] {
    const close = (label: string, primary = false) => button(label, () => actions.dismissOperation(), primary);
    if (current.outcome === "working") return isLaunch ? [close("Stop listening")] : [];

    if (current.outcome === "failed" && (current.kind === "save" || current.kind === "remove") && current.reason !== "hash-mismatch" && reachedGoal(state, current)) return [close("Done", true)];
    if (current.outcome === "failed") {
      const again = () => {
        if (current.kind === "run" && payload) void actions.run(payload);
        else if (current.kind === "run-saved" && copy) void actions.runSaved(copy);
        else if (current.kind === "save" && payload) void actions.save(payload);
        else if (current.kind === "remove" && current.payloadId) void actions.remove(current.payloadId);
      };
      // It may well be running, so launching it again must not be the first choice.
      if (current.reason === "connection-lost") return [close("Close", true), button("Try again", again)];
      const noLoader = current.reason === "unreachable" || current.reason === "not-a-loader";
      return [button("Try again", again, true), ...(noLoader ? [button("Fix the connection", () => actions.navigate({ name: "connect" }))] : []), close("Close")];
    }

    // Close comes first, so pressing Cross twice after a save never starts the payload.
    if (current.kind === "save") return [close("Done", true), ...(payload ? [button("Run", () => void actions.run(payload))] : [])];
    const link = webPageLink(context, payload);
    link?.classList.add("primary");
    return [...(link ? [link] : []), close("Done", !link)];
  }
}

function receivedChecksum({ reason, detail }: Operation): string | null {
  return reason === "hash-mismatch" ? (/got ([0-9a-f]{64})/.exec(detail ?? "")?.[1] ?? null) : null;
}

/** Payloads print colour codes and stray control characters that would show up as boxes. */
function readable(output: string): string {
  return output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trimEnd();
}
