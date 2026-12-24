import type { AppContext } from "../app-types";
import { h, setText } from "../dom";
import { activationGrace } from "../input";
import { hasDialog, isIconIdTaken } from "../store";
import type { CatalogItem } from "../types";
import { actionRow, button, words, type GuidePage } from "./guide-page";

/** The pages that explain something: before a set is chosen, and what a restart does afterwards. */

export function createCheckingPage(onSkip: () => void): GuidePage {
  const skip = button("Skip the guide", onSkip);
  return {
    element: words("Looking for the loader", "The loader is a small helper that your jailbreak starts. This page needs it to run anything.", h("p", null, "This takes a few seconds."), actionRow(skip)),
    start: skip,
    picture: () => ({ loader: "checking", bands: [] }),
    back: { label: "Close guide", run: onSkip },
  };
}

export function createStartPage(onNext: () => void, onSkip: () => void): GuidePage {
  const next = button("Next", onNext);
  return {
    element: words("Your jailbreak worked", "It unlocked your PS5, so it can run homebrew: programs made by fans, not by Sony.",
      h("p", null, "A small helper called the loader is running too. You pick a program on this page, and the loader starts it."),
      actionRow(next, button("Skip the guide", onSkip))),
    start: next,
    picture: () => ({ loader: "ready", bands: [] }),
    back: { label: "Close guide", run: onSkip },
  };
}

export function createMissingPage({ state, actions }: AppContext, onSkip: () => void): GuidePage {
  const { firmware } = state;
  let asked = false;
  const lead = h("p", { class: "welcome-lead" });
  // It stays in place while it asks, so the highlight does too.
  const again = button("Check again", () => {
    if (state.loaderStatus.state !== "failed") return;
    asked = true;
    void actions.connect();
  });
  const result = h("p", { class: "welcome-tip", role: "status" });
  return {
    element: words("The loader isn't answering", lead,
      h("ul", { class: "guide-checks" },
        h("li", null, h("b", null, "Restarted since your jailbreak?"), " Run the jailbreak again, then come back here."),
        h("li", null, h("b", null, "Just ran it?"), " Wait a few seconds and check again. Some jailbreaks need you to start the loader yourself. Look for elfldr."),
        h("li", null, h("b", null, "Not jailbroken yet?"), ` Look for a jailbreak made for ${firmware ? `firmware ${firmware}` : "your firmware"}, and don't update the PS5. Updates can block jailbreaks.`)),
      actionRow(again, button("Skip the guide", onSkip), result)),
    start: again,
    picture: () => ({ loader: state.loaderStatus.state === "failed" ? "missing" : "checking", bands: [] }),
    update() {
      const status = state.loaderStatus;
      const checking = status.state !== "failed";
      if (status.state === "failed") {
        setText(lead, status.reason === "not-a-loader"
          ? "Something else answered in its place. Restart the PS5 and run your jailbreak again."
          : "Your jailbreak starts a small helper called the loader. Without it, this page can't run anything.");
      }
      again.setAttribute("aria-disabled", String(checking));
      setText(result, checking ? "Checking." : asked ? "Still no answer." : "");
    },
    back: { label: "Close guide", run: onSkip },
  };
}

export function createPayloadPage(example: CatalogItem, on: { next(): void; skip(): void; back(): void }): GuidePage {
  const next = button("Next", on.next);
  return {
    element: words("A payload is a program you start", "Each one adds something, like a new menu or a way to copy files. It runs until it's done or the PS5 restarts.",
      h("p", null, h("b", null, "Only run what you trust."), " A payload can change anything on your PS5, and a restart doesn't undo that. We check that each file is the one its developer published, not that it's harmless."),
      actionRow(next, button("Skip the guide", on.skip))),
    start: next,
    picture: () => ({ loader: "ready", bands: [{ id: "example", name: "Payload", note: "Gets its colours once you say it works", sha256: example.release.sha256, look: "plain", progress: 1 }] }),
    back: { label: "Back", run: on.back },
  };
}

/** Every set has a missing payload or one that is known not to work on this firmware. */
export function createNoPresetPage(firmware: string | null, onNext: () => void, onBack: () => void): GuidePage {
  const next = button("Next", onNext);
  return {
    element: words(`No starter set for ${firmware ?? "this PS5"} yet`, "We only suggest a set when none of its payloads is known to fail on your firmware.",
      h("p", null, "The full list is still there. Each payload shows what people found on your firmware, and you start them yourself."),
      actionRow(next)),
    start: next,
    picture: () => ({ loader: "ready", bands: [] }),
    back: { label: "Back", run: onBack },
  };
}

export function createRestartPage({ state, actions }: AppContext, onNext: () => void, onBack: () => void): GuidePage {
  let adding = false;
  const add = button("Add icon", () => {
    void actions.addIcon();
    adding = state.operation?.kind === "add-icon";
  });
  const next = button("Not now", onNext);
  const icon = h("p");

  function update(): void {
    const { operation } = state;
    // Behind its dialog the page stays as it was, so nothing shifts when the dialog closes.
    if (operation && hasDialog(operation)) return;
    if (adding) {
      adding = false;
      // This runs inside an update, and the dialog still has to hand back the highlight.
      queueMicrotask(() => element.isConnected && onNext());
      return;
    }
    const installed = state.iconInstalled === true;
    const taken = state.iconInstalled === null && isIconIdTaken(state);
    const offered = !installed && !taken && state.loaderStatus.state === "ready" && operation?.outcome !== "working";
    // The focused button must not vanish under the person's thumb.
    if (!offered && document.activeElement === add) {
      next.focus();
      activationGrace.arm();
    }
    add.hidden = !offered;
    setText(next, offered ? "Not now" : "Next");
    setText(icon, installed ? "Your home screen icon makes step 2 easy. It's in the Media tab and stays there after a restart."
      : taken ? "Another app on this PS5 uses the same ID as our home screen icon, so it can't be added."
      : offered ? "An icon in your Media tab makes step 2 easy. It opens a signed copy kept on this console, so nobody can change it on the way here. Both stay after a restart."
      : "You can add a home screen icon for step 2 later. Once the loader is ready, select its status at the bottom left.");
  }

  const element = words("A restart clears every payload", "The jailbreak and your payloads stop. Your games and files stay as they are. To get going again:",
    h("ol", { class: "guide-again" }, h("li", null, "Run your jailbreak."), h("li", null, "Open Payload Portal."), h("li", null, "Run the payloads you want.")),
    icon,
    actionRow(add, next));
  update();
  return {
    element,
    start: add.hidden ? next : add,
    picture: () => ({ loader: "missing", bands: [] }),
    update,
    back: { label: "Back", run: onBack },
  };
}
