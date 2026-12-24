import { expect, test } from "bun:test";
import catalog from "../../catalog.json";
import { EXCLUSIVE, offeredPresets, PRESETS, resolvePreset, type PresetOffer } from "./presets";
import type { CatalogItem } from "./types";

const CATALOG = catalog as CatalogItem[];
const ids = (offers: PresetOffer[]) => offers.map(({ preset }) => preset.id);

/** The catalog with one report about one payload and none about any other. */
function reported(id: string, status: "works" | "partial" | "broken"): CatalogItem[] {
  return CATALOG.map((item) => ({
    ...item,
    firmware: item.id === id ? [{ version: "14.00", status, payload: item.release.version, evidence: "" }] : [],
  }));
}

test.each(PRESETS.map((preset) => [preset.id, preset] as const))("%s fits the catalog and never combines payloads that clash", (_, preset) => {
  const payloads = preset.payloads.map(({ id }) => id);
  expect(resolvePreset(preset, CATALOG)?.map(({ id }) => id)).toEqual(payloads);
  expect(new Set(payloads).size).toBe(payloads.length);
  for (const group of EXCLUSIVE) expect(group.filter((id) => payloads.includes(id)).length).toBeLessThan(2);
  // Payload Manager opens the browser when it starts, which would close the guide.
  expect(payloads).not.toContain("payload-manager");
  // The guide gives each text two lines on a TV.
  for (const { does, use } of preset.payloads) {
    expect(does.length).toBeLessThanOrEqual(170);
    expect(use.length).toBeLessThanOrEqual(150);
  }
});

test("a preset with a payload missing from the live catalog isn't offered", () => {
  expect(ids(offeredPresets({ catalog: CATALOG.filter(({ id }) => id !== "web-file-manager"), reports: {}, firmware: "14.00" }))).toEqual(["home-tools"]);
});

test("Home screen tools leads only where AniketosHEN is verified to work", () => {
  const offered = (items: CatalogItem[], firmware: string | null) => ids(offeredPresets({ catalog: items, reports: {}, firmware }));
  expect(offered(reported("aniketoshen", "works"), "14.00")).toEqual(["home-tools", "copy-files"]);
  expect(offered(reported("aniketoshen", "works"), "12.00")).toEqual(["copy-files", "home-tools"]);
  expect(offered(reported("aniketoshen", "works"), null)).toEqual(["copy-files", "home-tools"]);
  expect(offered(reported("aniketoshen", "partial"), "14.00")).toEqual(["copy-files", "home-tools"]);
});

test("a preset with a payload that is verified broken on this firmware isn't offered", () => {
  const offered = (id: string) => ids(offeredPresets({ catalog: reported(id, "broken"), reports: {}, firmware: "14.00" }));
  expect(offered("aniketoshen")).toEqual(["copy-files"]);
  expect(offered("web-file-manager")).toEqual(["home-tools"]);
});
