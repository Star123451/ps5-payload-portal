import type { AppState, Preset } from "./app-types";
import { firmwareStatus } from "./firmware";
import type { CatalogItem } from "./types";

export interface PresetOffer {
  preset: Preset;
  /** In launch order. */
  items: CatalogItem[];
}

/** Reviewed by hand. Nobody has tested a preset as a set, so the copy must not say so. */
export const PRESETS: readonly Preset[] = [
  {
    id: "home-tools",
    name: "Home screen tools",
    purpose: "Add a toolbox to the PS5's own menus.",
    payloads: [
      {
        id: "aniketoshen",
        does: "Adds a toolbox to the PS5's menus. By default it blocks PSN sign-in, the store and updates. It clashes with another homebrew enabler or kstuff.",
        use: "Go to the home screen and look for its toolbox in the PS5's menus. It can take up to a minute to appear.",
      },
    ],
  },
  {
    id: "copy-files",
    name: "Copy files",
    purpose: "Copy files between this PS5 and a computer.",
    payloads: [
      {
        id: "ftpsrv",
        does: "Lets a computer on your network copy files to and from the PS5. It has no password, so use it only on a home network you trust.",
        use: "On a computer, connect an FTP app to your PS5's address, port 2121. The address is under Settings, Network, Connection Status.",
      },
      {
        id: "web-file-manager",
        does: "Shows the PS5's files on a web page, where you can copy, edit and delete them. Other devices on your network can reach it too.",
        use: "Open its web page to browse and copy files. A computer can open it too, at your PS5's address, usually port 8888.",
      },
    ],
  },
];

/** At most one of each group per console start. AniketosHEN includes its own kstuff, and two of them can crash the console. */
export const EXCLUSIVE: readonly (readonly string[])[] = [["aniketoshen", "kstuff-ng"]];

/** Null when any payload is missing, because a partial set isn't the one we described. */
export function resolvePreset(preset: Preset, catalog: readonly CatalogItem[]): CatalogItem[] | null {
  const items = preset.payloads.flatMap(({ id }) => catalog.find((item) => item.id === id) ?? []);
  return items.length === preset.payloads.length ? items : null;
}

/** The presets to offer on this firmware, in display order. */
export function offeredPresets({ catalog, reports, firmware }: Pick<AppState, "catalog" | "reports" | "firmware">): PresetOffer[] {
  const verified = (item: CatalogItem) => {
    const status = firmwareStatus(item, reports, firmware);
    return status.kind === "verified" ? status.result : null;
  };
  const offered = PRESETS.flatMap((preset) => {
    const items = resolvePreset(preset, catalog);
    return items && !items.some((item) => verified(item) === "broken") ? [{ preset, items }] : [];
  });
  // Changing the system's menus is only a good first suggestion where someone has checked that it works.
  const waits = ({ preset, items }: PresetOffer) => preset.id === "home-tools" && !items.every((item) => verified(item) === "works");
  return [...offered.filter((offer) => !waits(offer)), ...offered.filter(waits)];
}
