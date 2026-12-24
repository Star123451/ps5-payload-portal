import type { AppContext, View } from "../app-types";
import { glyph, h, setText } from "../dom";
import { servedByHelper } from "../home";
import { activationGrace } from "../input";
import { isIconIdTaken } from "../store";

const FIRMWARE = /^\d{1,2}\.\d{2}$/;

/** Loader status with a way to fix it, plus the settings a phone or PC needs. */
export function createConnect(context: AppContext): View {
  const { state } = context;
  const status = createStatus(context);
  const parts: View[] = [status];
  if (!state.onConsole) parts.push(createAddress(context));
  if (!state.onConsole || !state.firmware) parts.push(createFirmware(context));
  parts.push(createIcon(context));

  const threads = looseThreads();
  const element = h("div", { class: "connect" }, h("div", { class: "connect-main" }, h("button", { class: "btn connect-back", type: "button", click: () => context.actions.back() }, glyph("back"), "Back"), ...parts.map((part) => part.element), h("p", { class: "dim connect-counting" }, "We count visits, launches and saves by firmware and payload, never who you are.")), threads);
  return {
    element,
    update() {
      for (const part of parts) part.update();
      threads.classList.toggle("is-ready", state.loaderStatus.state === "ready");
    },
  };
}

function createStatus({ state, actions }: AppContext): View {
  const title = h("h1");
  const text = h("p", { class: "connect-text", role: "status" });
  const steps = h("ol", { class: "connect-steps" }, ...(state.onConsole
    ? ["Run your jailbreak and wait until it says elfldr has loaded.", "Come back to this page.", "Choose Check again."]
    : ["Compare the address below with the one on the PS5. It can change after a restart.", "Check that the PS5 is on and that this device uses the same network.", "On the PS5, run your jailbreak and wait until it says elfldr has loaded.", "Choose Check again."]
  ).map((step) => h("li", null, step)));
  const check = h("button", { class: "btn primary", type: "button", "data-focus-default": state.onConsole, click: () => state.loaderStatus.state !== "checking" && void actions.connect() }, "Check again");
  const guide = h("button", { class: "btn", type: "button", hidden: !state.onConsole, click: () => actions.openWelcome() }, "How to use this");
  return {
    element: h("section", { class: "connect-status" }, title, text, steps, h("div", { class: "connect-row" }, check, guide)),
    update() {
      const { loaderStatus: status, loader } = state;
      const failed = status.state === "failed";
      const tab = loader?.mode === "tab";
      steps.hidden = !failed || loader === null;
      check.hidden = loader === null || tab;
      check.setAttribute("aria-disabled", String(status.state === "checking"));
      setText(check, status.state === "checking" ? "Checking" : "Check again");
      switch (status.state) {
        case "not-set":
          setText(title, "Connect your PS5");
          setText(text, "Payloads go straight from this device to your console, so both need to be on the same network.");
          break;
        case "checking":
          setText(title, "Looking for the loader");
          setText(text, "Asking elfldr on port 9021. If your browser asks to reach devices on your network, allow it.");
          break;
        case "ready":
          setText(title, tab ? "Address set" : "The loader is ready");
          setText(text, tab ? "This browser can't talk to the console from this page, so Run opens a new tab. To save payloads, open Payload Portal on the PS5 itself, or in Chrome or Edge on a PC." : "You can run and save payloads.");
          break;
        case "failed":
          setText(title, loader === null ? "That address won't work" : status.reason === "not-a-loader" ? "Something else answered" : status.reason === "connection-lost" ? "The loader stopped answering" : loader.target.kind === "remote" && status.reason === "unreachable" ? `No answer from ${loader.target.host}` : "The loader isn't running");
          setText(text, failureText(status.reason, status.detail, loader === null));
      }
    },
  };

  function failureText(reason: string, detail: string, badAddress: boolean): string {
    if (badAddress) return detail;
    if (state.onConsole && location.protocol === "https:") return `This page has to load over HTTP to reach the loader. Open http://${location.host} in this browser.`;
    if (reason === "not-a-loader") return "Port 9021 is in use by something other than elfldr. Restart the console before you try again.";
    if (reason === "connection-lost") return "It answered, then the connection dropped. Check again in a moment.";
    if (reason === "unreachable" && !state.onConsole) return "The address may be wrong, the PS5 may be off, or its loader isn't running.";
    if (reason === "unreachable") return "Nothing answered on port 9021. Running and saving need elfldr, the loader your jailbreak starts. A restart stops it.";
    return `The loader reported a problem: ${detail}`;
  }
}

function field(id: string, label: string, help: string, props: Record<string, string | boolean | null>, submit: string, onSubmit: (value: string) => string | null): { element: HTMLFormElement; input: HTMLInputElement } {
  const input = h("input", { id, autocomplete: "off", spellcheck: "false", "aria-describedby": `${id}-help ${id}-error`, ...props });
  const error = h("p", { id: `${id}-error`, class: "connect-error", role: "alert" });
  const form = h(
    "form",
    {
      class: "connect-field",
      novalidate: true,
      submit: (event: SubmitEvent) => {
        event.preventDefault();
        const problem = onSubmit(input.value.trim().replace(/,/g, "."));
        setText(error, problem ?? "");
        input.setAttribute("aria-invalid", String(problem !== null));
      },
    },
    h("label", { for: id }, label),
    h("p", { id: `${id}-help`, class: "dim" }, help),
    h("div", { class: "connect-row" }, input, h("button", { class: "btn", type: "submit" }, submit)),
    error,
  );
  return { element: form, input };
}

function createAddress({ state, actions }: AppContext): View {
  const { element, input } = field(
    "connect-address",
    "PS5 address",
    "On the PS5: Settings, Network, Connection Status, View Connection Status.",
    { inputmode: "decimal", placeholder: "192.168.1.20", "data-focus-default": true },
    "Connect",
    (host) => {
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return "Enter four numbers with dots, like 192.168.1.20.";
      void actions.connect(host);
      return null;
    },
  );
  if (state.loader?.target.kind === "remote") input.value = state.loader.target.host;
  return { element, update() {} };
}

function createFirmware({ state, actions }: AppContext): View {
  const saved = h("p", { class: "dim", role: "status" });
  const { element, input } = field(
    "connect-firmware",
    "Your firmware",
    "Used to show whether a payload works for you. On the PS5: Settings, System, System Software, Console Information.",
    { inputmode: "decimal", placeholder: "14.00", maxlength: "5" },
    "Set",
    (firmware) => {
      if (!FIRMWARE.test(firmware)) return "Enter it like 14.00, with two digits after the dot.";
      actions.setFirmware(firmware);
      return null;
    },
  );
  input.value = state.firmware ?? "";
  element.append(saved);
  return {
    element,
    update() {
      setText(saved, state.firmware ? `Showing reports for ${state.firmware}.` : "");
    },
  };
}

const ICON_TEXT = {
  offer: "Adds a Payload Portal icon and keeps a signed copy of the portal on this console, so nobody can change it on the way here. On firmware 13.00 and later, leftover icons from other homebrew can appear with it.",
  installed: "The Payload Portal icon is in your Media tab.",
  signed: "The Payload Portal icon is in your Media tab. This is the signed copy on your console, and it checks every payload before it runs.",
  taken: "Another app on this console uses the same ID, so the icon can't be added or removed from here.",
};

function createIcon({ state, actions }: AppContext): View {
  const text = h("p", { class: "connect-icon-text dim" });
  const add = h("button", { class: "btn", type: "button", click: () => idle() && void actions.addIcon() });
  const remove = h("button", { class: "btn", type: "button", click: () => idle() && void actions.removeIcon() }, "Remove icon");
  const idle = () => state.operation?.outcome !== "working";
  const element = h("section", { class: "connect-icon" }, h("h2", null, "Home screen icon"), text, h("div", { class: "connect-row" }, add, remove));
  return {
    element,
    update() {
      element.hidden = state.loaderStatus.state !== "ready" || state.loader?.mode === "tab";
      const installed = state.iconInstalled;
      setText(text, installed ? (servedByHelper() ? ICON_TEXT.signed : ICON_TEXT.installed) : installed === null && isIconIdTaken(state) ? ICON_TEXT.taken : ICON_TEXT.offer);
      // Both buttons keep their places, so an answer that arrives late never puts another action under a press.
      setText(add, installed ? "Add it again" : "Add icon");
      add.classList.toggle("quiet", installed === true);
      if (installed === false && document.activeElement === remove) {
        add.focus({ preventScroll: true });
        activationGrace.arm();
      }
      remove.hidden = installed === false;
      for (const button of [add, remove]) button.setAttribute("aria-disabled", String(!idle()));
    },
  };
}

/** A strung loom with nothing woven on it: the page is here, the loader is not. The threads hang straight once it answers. */
function looseThreads(): HTMLElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 384 1008");
  svg.setAttribute("preserveAspectRatio", "xMidYMin slice");
  for (let i = 0; i < 20; i++) {
    const x = 9.6 + i * 19.2;
    const end = 440 + 420 * Math.abs(Math.sin(i * 2.4));
    const sway = Math.sin(i * 1.7) * 28 * Math.min(1, i * 0.3, (19 - i) * 0.3);
    const path = (d: string, state: string) => {
      const thread = document.createElementNS(namespace, "path");
      thread.setAttribute("d", d);
      thread.setAttribute("class", `connect-thread-${state}`);
      svg.append(thread);
    };
    path(`M${x} -10V${end * 0.55}C${x} ${end * 0.8} ${x + sway} ${end * 0.8} ${x + sway * 0.6} ${end}`, "loose");
    path(`M${x} -10V1020`, "taut");
  }
  return h("div", { class: "connect-threads", "aria-hidden": "true" }, svg);
}
