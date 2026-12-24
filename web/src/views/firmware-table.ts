import type { AppContext, View } from "../app-types";
import { h } from "../dom";
import {
  communityText,
  firmwareRows,
  statusMark,
  statusText,
  svg,
  tallyLines,
  type CommunityCount,
  type FirmwareRow,
  type FirmwareStatus,
} from "../firmware";
import type { CatalogItem } from "../types";

/** More rows than this start folded, so the table never pushes the rest of the page away. */
const FOLDED_ROWS = 6;
const MAX_TALLY = 40;

function reviewedAnswer({ firmware, verified, community, older }: FirmwareRow, reportsFailed: boolean): HTMLElement | null {
  if (!verified && !older && community) return null;
  const evidence = (verified ?? older)?.evidence;
  const status: FirmwareStatus = verified
    ? { kind: "verified", ...verified }
    : { kind: reportsFailed ? "unavailable" : "untested", firmware, older };
  const { primary, source } = statusText(status);
  const mark = statusMark(status);
  // The source is written out next to the mark here, so screen readers don't need it twice.
  mark.setAttribute("aria-hidden", "true");
  const failed = status.kind === "verified" && status.result === "broken";
  return h(
    "div",
    { class: "fw-answer" },
    // A firmware with a community count isn't untested, so only the older version is mentioned.
    (verified || !community) && mark,
    (verified || !community) && h("span", { class: failed ? "fw-primary fw-is-broken" : "fw-primary" }, primary),
    source && h("span", { class: "dim" }, source),
    evidence &&
      h(
        "a",
        {
          class: "fw-link",
          href: evidence,
          target: "_blank",
          rel: "noreferrer",
          "aria-label": `See the test on ${firmware}`,
          "data-focus-key": `firmware-${firmware}`,
        },
        "See the test",
      ),
  );
}

/** One line per person while they fit. Failed lines hang lower, so colour isn't the only difference. */
function tally(count: CommunityCount): SVGElement {
  const { works, broken } = tallyLines(count, MAX_TALLY);
  const brokenStart = works > 0 ? works * 6 + 6 : 0;
  const width = broken > 0 ? brokenStart + broken * 6 - 2 : works * 6 - 2;
  const chart = svg("svg", { class: "fw-tally", viewBox: `0 0 ${width} 28`, "aria-hidden": "true" });
  chart.style.setProperty("--fw-tally-width", String(width));
  for (let i = 0; i < works; i++) chart.append(svg("rect", { x: i * 6, y: 0, width: 4, height: 20, fill: "currentColor" }));
  for (let i = 0; i < broken; i++) {
    chart.append(svg("rect", { class: "fw-is-broken", x: brokenStart + i * 6, y: 8, width: 4, height: 20, fill: "currentColor" }));
  }
  return chart;
}

function renderRow(row: FirmwareRow, unfolded: boolean, reportsFailed: boolean): HTMLLIElement {
  const { firmware, verified, community, older } = row;
  // A controller scrolls by moving focus, so a long list needs a stop on rows without a link.
  const needsStop = unfolded && !verified && !older;
  return h(
    "li",
    {
      class: row.yours ? "fw-row fw-yours" : "fw-row",
      tabindex: needsStop && 0,
      "data-focus-key": needsStop && `firmware-${firmware}`,
    },
    h("div", null, h("span", { class: "fw-number" }, firmware), row.yours && h("span", { class: "dim fw-owner" }, "Yours")),
    h(
      "div",
      { class: "fw-answers" },
      reviewedAnswer(row, reportsFailed),
      community &&
        h(
          "div",
          { class: "fw-community" },
          tally(community),
          h("div", { class: "fw-answer" }, h("span", { class: "fw-primary" }, communityText(community)), h("span", { class: "dim" }, "Community")),
        ),
    ),
  );
}

function fold(rows: FirmwareRow[]): FirmwareRow[] {
  const shown = rows.slice(0, FOLDED_ROWS);
  const yours = rows.find((row) => row.yours);
  if (yours && !shown.includes(yours)) shown[FOLDED_ROWS - 1] = yours;
  return shown;
}

export function createFirmwareTable(context: AppContext, item: CatalogItem): View {
  const { version } = item.release;
  const root = h("section", { class: "fw-table" });
  let unfolded = false;
  let drawn = "";

  const toggle = (rows: FirmwareRow[]) => {
    unfolded = !unfolded;
    render();
    const folded = fold(rows);
    const firstNew = rows.find((row) => !folded.includes(row));
    const key = unfolded && firstNew ? `firmware-${firstNew.firmware}` : "firmware-fold";
    root.querySelector<HTMLElement>(`[data-focus-key="${key}"]`)?.focus();
  };

  const render = () => {
    const { reports, reportsFailed, firmware } = context.state;
    const rows = firmwareRows(item, reports, firmware);
    const next = JSON.stringify([rows, unfolded, reportsFailed]);
    if (drawn === next) return;
    drawn = next;

    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && root.contains(active) ? active.dataset.focusKey : undefined;

    const parts: HTMLElement[] = [h("h2", null, `Firmware reports for ${version}`)];
    if (rows.some((row) => row.verified || row.community || row.older)) {
      const long = rows.length > FOLDED_ROWS;
      const shown = long && !unfolded ? fold(rows) : rows;
      parts.push(h("ul", { class: "fw-rows" }, ...shown.map((row) => renderRow(row, long && unfolded, reportsFailed))));
      if (long) {
        const label = unfolded ? "Show fewer" : `Show all ${rows.length} firmware versions`;
        parts.push(h("button", { type: "button", class: "btn fw-fold", "data-focus-key": "firmware-fold", click: () => toggle(rows) }, label));
      }
    } else {
      parts.push(
        h(
          "div",
          { class: "fw-empty" },
          statusMark(reportsFailed ? { kind: "unavailable", firmware: firmware ?? "", older: null } : { kind: "untested", firmware, older: null }),
          h(
            "div",
            null,
            h("p", { class: "fw-empty-title" }, reportsFailed ? "Reports unavailable" : firmware ? `Untested on ${firmware}` : "No reports yet"),
            h(
              "p",
              { class: "dim" },
              reportsFailed
                ? `Community counts didn’t load, so we can’t say whether anyone has tried ${version}. It has no verified tests.`
                : `There are no reports for ${version} on any firmware. If you run it, you can say whether it worked. Community counts show once enough people have answered.`,
            ),
          ),
        ),
      );
    }
    if (firmware === null) {
      parts.push(
        h("button", { type: "button", class: "btn", "data-focus-key": "firmware-set", click: () => context.actions.navigate({ name: "connect" }) }, "Set your firmware"),
      );
    }
    root.replaceChildren(...parts);
    if (focusKey) root.querySelector<HTMLElement>(`[data-focus-key="${focusKey}"]`)?.focus({ preventScroll: true });
  };

  render();
  return { element: root, update: render };
}
