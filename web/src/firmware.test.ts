import { describe, expect, test } from "bun:test";
import { firmwareRows, firmwareStatus, statusText, tallyLines } from "./firmware";
import type { CatalogItem, CommunityReports } from "./types";

type Report = CatalogItem["firmware"][number];

const report = (version: string, status: Report["status"], payload = "v2.0"): Report => ({
  version,
  status,
  payload,
  evidence: `https://example.com/${version}/${payload}`,
});

const item = (...firmware: Report[]): CatalogItem => ({
  id: "demo",
  name: "Demo",
  description: "",
  category: "system",
  source: "https://example.com",
  license: null,
  release: { version: "v2.0", url: "https://example.com/demo.elf", size: 1, sha256: "" },
  firmware,
  file: null,
});

const community = (counts: CommunityReports[string], version = "v2.0"): CommunityReports => ({ [`demo@${version}`]: counts });

describe("firmwareStatus", () => {
  test("a verified test outranks the community count for the same firmware", () => {
    const status = firmwareStatus(item(report("14.00", "broken")), community({ "14.00": { works: 22, broken: 3 } }), "14.00");
    expect(status).toEqual({ kind: "verified", result: "broken", evidence: "https://example.com/14.00/v2.0" });
    expect(statusText(status)).toEqual({ primary: "Doesn’t work", source: "Verified" });
  });

  test("a community count is worded as people's answers, never as a rating", () => {
    const status = firmwareStatus(item(), community({ "14.00": { works: 22, broken: 3 } }), "14.00");
    expect(statusText(status)).toEqual({ primary: "22 of 25 say it works", source: "Community" });
  });

  test("a firmware nobody reported on is untested, however close the others are", () => {
    const status = firmwareStatus(item(report("13.20", "works"), report("14.20", "works")), {}, "14.00");
    expect(status).toEqual({ kind: "untested", firmware: "14.00", older: null });
    expect(statusText(status)).toEqual({ primary: "Untested", source: null });
  });

  test("a test of an older version leaves this version untested and says which version it was", () => {
    const status = firmwareStatus(item(report("14.00", "works", "v1.9")), {}, "14.00");
    expect(status.kind).toBe("untested");
    expect(statusText(status)).toEqual({ primary: "Untested", source: "Worked in v1.9" });
  });

  test("the newest of several older tests is used, comparing version numbers and not text", () => {
    const reports = [report("14.00", "works", "v1.9"), report("14.00", "partial", "v1.10"), report("14.00", "broken", "v1.2")];
    const status = firmwareStatus(item(...reports), {}, "14.00");
    expect(statusText(status).source).toBe("Partly worked in v1.10");
  });

  test("a current community count outranks an older verified test", () => {
    const status = firmwareStatus(item(report("14.00", "works", "v1.9")), community({ "14.00": { works: 1, broken: 9 } }), "14.00");
    expect(status).toEqual({ kind: "community", works: 1, broken: 9 });
  });

  test("community counts for an older version are not used", () => {
    expect(firmwareStatus(item(), community({ "14.00": { works: 9, broken: 0 } }, "v1.9"), "14.00").kind).toBe("untested");
  });

  test("without a known firmware it doesn't claim the payload is untested", () => {
    const status = firmwareStatus(item(report("14.00", "works")), {}, null);
    expect(statusText(status)).toEqual({ primary: "Firmware not set", source: null });
  });
});

describe("when community reports failed to load", () => {
  test("a firmware without a verified test is unavailable, not untested", () => {
    const status = firmwareStatus(item(), {}, "14.00", true);
    expect(status).toEqual({ kind: "unavailable", firmware: "14.00", older: null });
    expect(statusText(status)).toEqual({ primary: "Reports unavailable", source: null });
  });

  test("a verified test still counts", () => {
    expect(firmwareStatus(item(report("14.00", "works")), {}, "14.00", true).kind).toBe("verified");
  });

  test("an older version's test is still mentioned", () => {
    const status = firmwareStatus(item(report("14.00", "works", "v1.9")), {}, "14.00", true);
    expect(statusText(status)).toEqual({ primary: "Reports unavailable", source: "Worked in v1.9" });
  });

  test("an unknown firmware is still reported as not set", () => {
    expect(statusText(firmwareStatus(item(), {}, null, true)).primary).toBe("Firmware not set");
  });
});

describe("firmwareRows", () => {
  test("merges both sources, newest first, and keeps yours when it has no reports", () => {
    const rows = firmwareRows(
      item(report("9.60", "works"), report("12.00", "works")),
      community({ "12.00": { works: 5, broken: 1 }, "10.01": { works: 6, broken: 0 } }),
      "14.00",
    );
    expect(rows.map((row) => row.firmware)).toEqual(["14.00", "12.00", "10.01", "9.60"]);
    expect(rows[0]).toEqual({ firmware: "14.00", yours: true, verified: null, community: null, older: null });
    expect(rows[1].verified?.result).toBe("works");
    expect(rows[1].community).toEqual({ works: 5, broken: 1 });
    expect(rows.filter((row) => row.yours)).toHaveLength(1);
  });

  test("shows an older test beside the current one's absence, not as verified", () => {
    const [row] = firmwareRows(item(report("14.00", "broken", "v1.9")), {}, null);
    expect(row).toMatchObject({ yours: false, verified: null, older: { payloadVersion: "v1.9", result: "broken" } });
  });

  test("no reports and no known firmware gives no rows", () => {
    expect(firmwareRows(item(), {}, null)).toEqual([]);
  });

  test("an empty count adds no row", () => {
    expect(firmwareRows(item(), community({ "12.00": { works: 0, broken: 0 } }), null)).toEqual([]);
  });
});

describe("tallyLines", () => {
  test("draws one line per person while they fit", () => {
    expect(tallyLines({ works: 3, broken: 2 }, 5)).toEqual({ works: 3, broken: 2 });
  });

  test("scaling never hides a lone failure or a lone success", () => {
    expect(tallyLines({ works: 400, broken: 1 }, 5)).toEqual({ works: 4, broken: 1 });
    expect(tallyLines({ works: 1, broken: 400 }, 5)).toEqual({ works: 1, broken: 4 });
    expect(tallyLines({ works: 400, broken: 0 }, 5)).toEqual({ works: 5, broken: 0 });
  });
});
