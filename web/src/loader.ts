import type { CatalogItem, FailureReason, Loader, Result, RunOptions, SavedPayload, Target } from "./types";

/** Talks to elfldr on the PS5 and to its saver and icon helpers. */

const ELFLDR_PORT = 9021;
/** elfldr reads each request into a buffer of about 1.2 KB, so longer launches would fail silently. */
const MAX_REQUEST_URL = 1024;
const LISTEN_MS = 10_000;
/** saver.elf reports only at 25/50/75/100 % and gives up a network read after 30 s, so a helper can be silent this long. */
const HELPER_STALL_MS = 180_000;
/** The icon question only improves what is shown, so it must not hold up what the person asks for next. */
const ICON_STATUS_STALL_MS = 8_000;
/** The failure detail when other homebrew has our app ID. */
export const ICON_ID_TAKEN = "used by another app";
/** Chrome's local network prompt can hold the first request until the visitor answers it. */
const REMOTE_CHECK_MS = 45_000;
/** Keeps the start, where elfldr reports its errors, and the end, where helpers report results. */
const KEPT_HEAD = 16 * 1024;
const KEPT_TOTAL = 64 * 1024;
const PROGRESS_LINE_MAX = 64;
const ELFLDR_ERROR = "[elfldr.elf] Error";
const CONNECTION_TEST = "file:/payload-portal-connection-test";
const CONNECTION_TEST_ANSWER = "[elfldr.elf] Error reading HTTP payload";
const READY = "[saver] OK: ready ";
const PORTAL_DIR = "file:/data/payload-portal";
const SAVED_DIR = `${PORTAL_DIR}/payloads`;
const SUPPORTS_TARGET_ADDRESS_SPACE = typeof Request !== "undefined" && "targetAddressSpace" in Request.prototype;

export interface LoaderOptions {
  /** HTTPS origin that serves /p/. Defaults to the page's host. */
  origin?: string;
  /** Origin of portal.elf, when it served this page. It then does the saver's work and checks every payload before it runs. */
  helper?: string;
  /** elfldr port. Only tests change it. */
  port?: number;
  /** How long a payload may stream before we stop listening and report "running". */
  listenMs?: number;
  /** How long a helper may go silent before we give up on it. Helpers have no total limit, since a download can be large. */
  helperStallMs?: number;
}

type Failure = { ok: false; reason: FailureReason; detail: string };
type Cut = "end" | "listen" | "stall" | "user";
type Exchange = { ok: true; text: string; cut: Cut };
interface Limits {
  listenMs?: number;
  stallMs?: number;
  signal?: AbortSignal;
  onText?: (chunk: string) => void;
}

function failure(reason: FailureReason, detail: string): Failure {
  return { ok: false, reason, detail };
}

function withArgs(url: string, args: string | undefined): string {
  if (!args) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}args=${encodeURIComponent(args)}`;
}

/** Drops the middle once the text passes KEPT_TOTAL, so a noisy payload cannot grow memory without limit. */
function keep(kept: string, chunk: string): string {
  const joined = kept + chunk;
  if (joined.length <= KEPT_TOTAL) return joined;
  return joined.slice(0, KEPT_HEAD) + joined.slice(-(KEPT_TOTAL - KEPT_HEAD));
}

function findElfldrError(text: string): string | undefined {
  return text.split("\n").find((line) => line.includes(ELFLDR_ERROR))?.trim();
}

/** A page's own user agent tells us it is the PS5 browser, and which firmware it runs. */
export function detectConsole(userAgent: string): { firmware: string | null } | null {
  if (!userAgent.includes("PlayStation 5")) return null;
  const match = /PlayStation 5\/(\d+\.\d+)/.exec(userAgent);
  return { firmware: match ? match[1] : null };
}

/** True only for IPv4 literals in RFC 1918 ranges; names are never guessed. */
export function isPrivateAddress(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function createLoader(target: Target, options: LoaderOptions = {}): Loader {
  const origin = options.origin ?? `https://${location.host}`;
  const local = options.helper;
  const host = target.kind === "console" ? "127.0.0.1" : target.host;
  const base = `http://${host}:${options.port ?? ELFLDR_PORT}`;
  const listenMs = options.listenMs ?? LISTEN_MS;
  const helperStallMs = options.helperStallMs ?? HELPER_STALL_MS;
  const checkMs = options.listenMs ?? (target.kind === "remote" ? REMOTE_CHECK_MS : LISTEN_MS);
  // Phones and PCs reach the console over the LAN. Only Chrome lets the page call it without a new tab.
  const mode: "fetch" | "tab" = target.kind === "console" || SUPPORTS_TARGET_ADDRESS_SPACE ? "fetch" : "tab";
  let busy = false;

  function hostedOrLinked(item: CatalogItem): string {
    return item.file ? `${origin}/p/${item.file}` : item.release.url;
  }

  /** One operation at a time, so two requests never fight over the console's single loader. */
  async function locked<T>(task: () => Promise<Result<T>>): Promise<Result<T>> {
    if (busy) return failure("busy", "another operation is still running");
    if (mode === "tab") {
      return failure("unreachable", "this browser cannot reach the console from the page; open the launch URL in a new tab");
    }
    busy = true;
    try {
      return await task();
    } finally {
      busy = false;
    }
  }

  async function exchange(uri: string, limits: Limits): Promise<Exchange | Failure> {
    const requestUrl = `${base}/?uri=${encodeURIComponent(uri)}`;
    if (requestUrl.length > MAX_REQUEST_URL) {
      return failure("loader-error", `launch URL is ${requestUrl.length} bytes; elfldr accepts about ${MAX_REQUEST_URL}`);
    }
    return request(requestUrl, target.kind === "remote" && SUPPORTS_TARGET_ADDRESS_SPACE ? { targetAddressSpace: "local" } : {}, limits);
  }

  async function request(requestUrl: string, how: RequestInit & { targetAddressSpace?: "local" }, limits: Limits): Promise<Exchange | Failure> {
    if (limits.signal?.aborted) return { ok: true, text: "", cut: "user" };

    const controller = new AbortController();
    let cut: Cut = "end";
    const stop = (reason: Cut) => {
      if (cut === "end") cut = reason;
      controller.abort();
    };
    const onAbort = () => stop("user");
    limits.signal?.addEventListener("abort", onAbort);

    let listenTimer: number | undefined;
    if (limits.listenMs) listenTimer = setTimeout(() => stop("listen"), limits.listenMs);
    let stallTimer: number | undefined;
    const armStall = () => {
      clearTimeout(stallTimer);
      if (limits.stallMs) stallTimer = setTimeout(() => stop("stall"), limits.stallMs);
    };
    // Armed before fetch: WebKit resolves fetch only with the first body bytes, so a silent helper would otherwise never time out.
    armStall();

    try {
      let response: Response;
      try {
        response = await fetch(requestUrl, { ...how, signal: controller.signal });
      } catch {
        if (cut !== "end") return { ok: true, text: "", cut };
        return failure("unreachable", `nothing answered at ${new URL(requestUrl).origin}`);
      }
      const body = response.body;
      if (response.status !== 200 || !body) {
        return failure("not-a-loader", `answered with HTTP ${response.status}`);
      }

      // elfldr sends 200 before it downloads, so the outcome only appears in the body.
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let kept = "";
      const take = (chunk: string) => {
        const clean = chunk.replace(/\0/g, "");
        kept = keep(kept, clean);
        limits.onText?.(clean);
      };
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          armStall();
          take(decoder.decode(value, { stream: true }));
        }
        take(decoder.decode());
      } catch {
        // Our own stop() aborts the read on purpose; only a failure we did not cause is an error.
        // Bytes before the drop mean a lost connection; none means the connection closed with nothing printed.
        if (cut === "end" && kept !== "") return failure("connection-lost", "the connection to elfldr dropped mid-output");
        if (cut === "end") return { ok: true, text: "", cut };
      }
      return { ok: true, text: kept, cut };
    } finally {
      clearTimeout(listenTimer);
      clearTimeout(stallTimer);
      limits.signal?.removeEventListener("abort", onAbort);
    }
  }

  type Launched = Result<"finished" | "running" | "silent">;

  async function listen(uri: string, options: RunOptions = {}): Promise<Launched> {
    const result = await exchange(uri, { listenMs, signal: options.signal, onText: options.onOutput });
    if (!result.ok) return result;
    const error = findElfldrError(result.text);
    if (error) return failure("loader-error", error);
    // Nothing printed means the payload never reported in, so neither "running" nor "finished" is true.
    if (result.text === "") return { ok: true, value: "silent" };
    return { ok: true, value: result.cut === "end" ? "finished" : "running" };
  }

  const launch = (uri: string, options?: RunOptions) => locked(() => listen(uri, options));

  /** Launches from the console's disk, once portal.elf has the file there and it matches the signed list. */
  function launchChecked(command: "ready" | "check", id: string, version: string, args: string | undefined, options?: RunOptions): Promise<Launched> {
    return locked(async () => {
      const result = await ask("saver", `${command} ${id} ${version}`, READY);
      if (!result.ok) return result;
      const uri = /^\[saver\] OK: ready (file:\S+)$/m.exec(result.value)?.[1];
      return uri ? listen(withArgs(uri, args), options) : failure("helper-error", "portal gave no file");
    });
  }

  interface HelperOptions {
    onText?: (chunk: string) => void;
    /** A problem starting with this text means the item was already absent, which the caller treats as success. */
    absentPrefix?: string;
    /** Overrides how long the helper may stay silent. */
    stallMs?: number;
  }

  type Script = "saver" | "icon" | "portal";

  /** Helpers print their result on stdout, so a successful run must contain the success marker. */
  async function ask(script: Script, args: string, success: string, options: HelperOptions = {}): Promise<Result<string>> {
    const limits = { stallMs: options.stallMs ?? helperStallMs, onText: options.onText };
    const result = local && script === "saver"
      // The header proves to portal.elf that its own page is asking.
      ? await request(`${local}/saver?args=${encodeURIComponent(args)}`, { method: "POST", headers: { "X-Payload-Portal": "1" } }, limits)
      : await exchange(withArgs(local ? `${PORTAL_DIR}/${script}.elf` : `${origin}/p/${script}.elf`, args), limits);
    if (!result.ok) return result;
    const error = findElfldrError(result.text);
    if (error) return failure("loader-error", error);
    // Any stall or cut short means the helper may still be working on the console, so the outcome is unknown.
    if (result.cut !== "end") {
      return failure("connection-lost", `${script} stopped sending output; it may still be finishing on the console, since we only stopped listening`);
    }
    const problem = /^\[(?:saver|icon|portal)\] ERROR: (.+)$/m.exec(result.text);
    if (problem) {
      if (options.absentPrefix && problem[1].startsWith(options.absentPrefix)) return { ok: true, value: result.text };
      return problem[1].startsWith("hash mismatch") ? failure("hash-mismatch", problem[1]) : failure("helper-error", problem[1]);
    }
    if (!result.text.includes(success)) return failure("helper-error", `${script} gave no result`);
    return { ok: true, value: result.text };
  }

  const helper = (script: Script, args: string, success: string, options?: HelperOptions) => locked(() => ask(script, args, success, options));

  function voided(result: Result<string>): Result {
    return result.ok ? { ok: true, value: undefined } : result;
  }

  return {
    target,
    mode,
    get busy() {
      return busy;
    },

    check() {
      return locked<void>(async () => {
        const result = await exchange(CONNECTION_TEST, { listenMs: checkMs });
        if (!result.ok) return result;
        if (!result.text.includes(CONNECTION_TEST_ANSWER)) {
          // Silence until our own limit is no answer from the console, not a wrong answer from something else.
          if (result.cut === "listen" && result.text === "") {
            return failure("unreachable", `no answer from ${base} within ${checkMs / 1000} s`);
          }
          return failure("not-a-loader", result.text.trim().split("\n")[0] || "no answer");
        }
        return { ok: true, value: undefined };
      });
    },

    run(item, options) {
      if (local) return launchChecked("ready", item.id, item.release.version, item.args, options);
      return launch(withArgs(hostedOrLinked(item), item.args), options);
    },

    runSaved(saved: SavedPayload, item, options) {
      if (local) return launchChecked("check", saved.id, saved.version, item?.args, options);
      return launch(withArgs(`${SAVED_DIR}/${saved.id}@${saved.version}.elf`, item?.args), options);
    },

    runUrl(item) {
      return `${base}/?uri=${encodeURIComponent(withArgs(hostedOrLinked(item), item.args))}`;
    },

    async list() {
      const result = await helper("saver", "list", "[saver] OK: listed");
      if (!result.ok) return result;
      const items = [...result.value.matchAll(/^\[saver\] item (\S+) (\S+) (\S+) (\d+)$/gm)].map((match) => ({
        id: match[1],
        version: match[2],
        sha256: match[3],
        size: Number(match[4]),
      }));
      return { ok: true, value: items };
    },

    async save(item, onProgress) {
      const wanted = `save ${item.id} ${item.release.version}`;
      // portal.elf takes the hash and address from the signed list, never from a page.
      const args = local ? wanted : `${wanted} ${item.release.sha256} ${hostedOrLinked(item)}`;
      let reported = 0;
      // A progress line can split across chunks, so only the unfinished last line is carried between them.
      let carry = "";
      const result = await helper("saver", args, "[saver] OK: saved ", {
        onText: (chunk) => {
          const lines = (carry + chunk).split("\n");
          carry = (lines.pop() ?? "").slice(-PROGRESS_LINE_MAX);
          for (const line of lines) {
            const match = /^\[saver\] downloaded (\d+)%$/.exec(line);
            if (!match) continue;
            const percent = Number(match[1]);
            if (percent > reported) {
              reported = percent;
              onProgress?.(percent);
            }
          }
        },
      });
      return voided(result);
    },

    async remove(id) {
      // saver.elf reports "not saved" when the id is already absent, which is the state a removal aims for.
      return voided(await helper("saver", `delete ${id}`, "[saver] OK: deleted ", { absentPrefix: "not saved" }));
    },

    async iconInstalled() {
      const result = await helper("icon", "status", "[icon] OK: ", { stallMs: Math.min(helperStallMs, ICON_STATUS_STALL_MS) });
      if (!result.ok) return result;
      const answer = /^\[icon\] OK: (.+)$/m.exec(result.value)?.[1].trim();
      // An outdated icon opens the HTTP site, so it is offered again like a missing one.
      if (answer === "installed" || answer === "not installed" || answer === "outdated") return { ok: true, value: answer === "installed" };
      return failure("helper-error", answer ?? "icon gave no result");
    },

    async addIcon() {
      // The icon opens the signed copy, so that has to be on the console first.
      if (!local) {
        const installed = await helper("portal", "install", "[portal] OK: installed");
        if (!installed.ok) return installed;
      }
      return voided(await helper("icon", "install", "[icon] OK: install accepted"));
    },

    async removeIcon() {
      return voided(await helper("icon", "remove", "[icon] OK: icon removed"));
    },
  };
}
