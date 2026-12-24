type Child = Node | string | null | undefined | false;
type Props = Record<string, string | number | boolean | null | undefined | ((event: never) => void)>;

/** The couch layout; must match the same query in the stylesheets. */
export const TV_LAYOUT = matchMedia("(min-width: 900px) and (min-aspect-ratio: 3/2)");
export const REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)");

/** Creates an element. Functions become listeners for the lower-case event name, true becomes an empty attribute, except for ARIA, which spells booleans out. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === "boolean" && name.startsWith("aria-")) {
      element.setAttribute(name, String(value));
      continue;
    }
    if (value === false) continue;
    if (typeof value === "function") element.addEventListener(name, value as EventListener);
    else element.setAttribute(name, value === true ? "" : String(value));
  }
  element.append(...children.filter((child): child is Node | string => child !== null && child !== undefined && child !== false));
  return element;
}

const GLYPHS = {
  cross: "M5 5 19 19M19 5 5 19",
  circle: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16Z",
  triangle: "M12 4 21 19.5H3Z",
  square: "M5 5h14v14H5Z",
  back: "M15 5 8 12 15 19",
} as const;

export function glyph(name: keyof typeof GLYPHS): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "glyph");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", GLYPHS[name]);
  svg.append(path);
  return svg;
}

export function formatSize(bytes: number): string {
  if (bytes < 1e6) return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e8 ? 1 : 0)} MB`;
}

/** Writes only on change, so screen readers don't repeat unchanged live regions. */
export function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}
