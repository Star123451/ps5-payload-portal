import { h } from "../dom";
import { startInput } from "../input";
import { openSignedCopy, setupUrl } from "../opener";

/** Kept so that the browser can't drop a request by collecting its picture. */
const pictures = new Set<HTMLImageElement>();

function loadImage(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const image = new Image();
    pictures.add(image);
    const finish = (loaded: boolean) => {
      clearTimeout(timer);
      pictures.delete(image);
      resolve(loaded);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    image.onload = () => finish(true);
    image.onerror = () => finish(false);
    image.src = url;
  });
}

/** The whole HTTPS page on the PS5: it only opens the signed copy, or says why it can't. */
export function startOpener(): void {
  const main = h("main", { class: "shell-view" });
  document.body.append(h("div", { class: "shell" }, main));
  const nothing = () => {};
  startInput({ restingCursor: true, onBack: nothing, onPrevious: nothing, onNext: nothing, onSecondary: nothing, onTertiary: nothing });
  const show = (...content: Node[]) => main.replaceChildren(h("div", { class: "shell-message" }, ...content));

  const open = async () => {
    show(h("h1", null, "Opening Payload Portal"), h("p", { role: "status" }, "Starting the signed copy on this console."));
    const result = await openSignedCopy({
      loadImage,
      go: (url) => location.replace(url),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
      storage: localStorage,
      page: location,
    });
    if (result !== "failed") return;
    const retry = h("button", { class: "btn primary", type: "button", click: () => void open() }, "Try again");
    const setup = h("button", { class: "btn", type: "button", click: () => location.replace(setupUrl(location)) }, "Set it up again");
    show(
      h("h1", null, "The loader isn't running"),
      h("p", null, "Run your jailbreak and wait until it says elfldr has loaded. Then choose Try again."),
      h("p", { class: "dim" }, "If it is running, the portal's files may be missing from this console. Setting it up again uses a connection that others can tamper with, so only do that on a network you trust."),
      h("div", { class: "shell-message-actions" }, retry, setup),
    );
    retry.focus();
  };
  void open();
}
