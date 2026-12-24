import { drawCloth, type ClothOptions } from "../cloth";
import { REDUCED_MOTION, h, setText } from "../dom";

export interface ArtBand {
  id: string;
  name: string;
  note: string;
  sha256: string;
  look: "empty" | "weaving" | "plain" | "coloured" | "failed";
  /** 0 to 1, for weaving. */
  progress: number;
}

interface ArtPicture {
  loader: "ready" | "checking" | "missing";
  bands: readonly ArtBand[];
}

export interface ConsoleArt {
  readonly element: HTMLElement;
  update(picture: ArtPicture): void;
  destroy(): void;
}

/** The drawing's size, with x = 0 down the middle of the core. The stand reaches further right, under the disc side. */
const LEFT = 144;
const WIDTH = 300;
const HEIGHT = 640;

/** Mirrors a shape drawn for the left half. */
const both = (shape: string) => `${shape}<g transform="scale(-1 1)">${shape}</g>`;

/** Bends gently inwards at half height, then out again to the stand. */
const PANEL = "M-91 6C-85 60 -77 110 -71 185C-67 240 -67 330 -69 400C-70 470 -73 540 -77 590C-74 604 -60 616 -38 623C-33 624 -30 622 -30 617C-31 560 -33 510 -36 461C-41 370 -55 250 -65 160C-69 122 -74 86 -75 56C-75 47 -73 44 -68 42L-56 37C-72 32 -82 20 -86 6C-87 3 -91 3 -91 6Z";
/** Shares the left panel's inner edge, but swells outwards over the disc drive. */
const DISC_PANEL = "M91 6C85 60 78 110 77 160C77 240 91 300 104 370C112 410 114.5 440 114.5 480V616C114.5 620 113 622 109 622L38 624C33 624 30 622 30 617C31 560 33 510 36 461C41 370 55 250 65 160C69 122 74 86 75 56C75 47 73 44 68 42L56 37C72 32 82 20 86 6C87 3 91 3 91 6Z";
/** The collar's inside, which faces the core and so lies in shade. */
const COLLAR = "M-86 9C-82 20 -72 32 -56 37L-68 42C-73 44 -75 47 -75 56C-74 86 -69 122 -65 160L-60 206C-72 140 -82 70 -86 9Z";
const CORE = "M-52 25H52Q56 25 56 30C54 130 47 220 38 323C33 400 28 500 26 610H-26C-28 500 -33 400 -38 323C-47 220 -54 130 -56 30Q-56 25 -52 25Z";
const STAND = "M-82 571C-110 574 -122 580 -125 588L-135 621C-120 630 -60 635 8 635S136 630 150 621L140 590C136 581 128 576 114 573Z";
/** Slanted fins in the gap between panel and core. The gap leans inwards, so each lower fin sits closer to the middle. */
const VENTS = Array.from({ length: 13 }, (_, i) => {
  const outer = 74 - i * 2.3;
  const inner = 53.4 - i * 1.36;
  const y = 56 + i * 22;
  return `M${-outer} ${y + 8}Q${-(outer + inner) / 2} ${y + 4} ${-inner} ${y - 8}`;
}).join("");

/**
 * Our own drawing of the first PS5 from the front, a quarter wider than the real one so its core can hold cloth.
 * Proportions and details were judged by eye from product photos and dimension drawings; no paths were traced or copied.
 */
const CONSOLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-LEFT} 0 ${WIDTH} ${HEIGHT}">
<path class="console-stand" d="${STAND}"/>
<path class="console-core" d="M-76 40H76L40 400L30 616H-30L-40 400Z"/>${both(`<path class="console-vents" d="${VENTS}"/>`)}
<path class="console-core" d="${CORE}"/>
<path class="console-loader" d="M-51 28H51L50 78H-50Z"/><circle class="console-lamp" cx="0" cy="54" r="8"/>
${both(`<path class="console-light" d="M-56 34C-54 130 -47 220 -39.5 312"/>`)}
<path class="console-ports" d="M-6 320H6V343H-6ZM-4 355H4V371H-4Z"/><path class="console-buttons" d="M0 512V525M0 542V564"/>
<path class="console-shell" d="${PANEL}"/><path class="console-shell" d="${DISC_PANEL}"/>${both(`<path class="console-collar" d="${COLLAR}"/>`)}
<path class="console-collar" d="M66 380H76V578H66Z"/><path class="console-disc" d="M58 380H68V580H58Z"/>
</svg>`;

/** Where the cloth hangs in the drawing, between the loader and the buttons. The stylesheet cuts it to the same shape. */
const CLOTH_TOP = 86;
const CLOTH_BOTTOM = 500;
/** Half the cloth's width at a height in the drawing. It narrows with the core. */
const clothHalf = (y: number) => 49 - (y - CLOTH_TOP) * 0.05;
const LOADER_Y = 54;
const THREADS = 16;
const DYE_MS = 1100;
/** Width that a name like Web File Manager and its line need, in the labels' own font size. */
const LABEL_EM = 11;

const LOADER_NOTES = { ready: "Ready and waiting", checking: "Looking for it", missing: "No answer" };

interface Label {
  element: HTMLElement;
  update(y: number, name: string, note: string): void;
}

function createLabel(kind: string): Label {
  const name = h("b");
  const note = h("span");
  const element = h("div", { class: `console-label ${kind}` }, name, note);
  return {
    element,
    update(y, nameText, noteText) {
      element.style.setProperty("--y", String(y));
      // The line ends just inside the cloth, whose edge moves inwards further down.
      element.style.setProperty("--reach", String(LEFT - clothHalf(y) + 8));
      setText(name, nameText);
      setText(note, noteText);
    },
  };
}

interface Band {
  canvas: HTMLCanvasElement;
  label: Label;
  update(band: ArtBand): void;
  stop(): void;
}

function createBand(): Band {
  const canvas = h("canvas");
  let look: ArtBand["look"] | null = null;
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
  };

  return {
    canvas,
    label: createLabel("is-band"),
    stop,
    update(band) {
      const draw = (options: ClothOptions) => drawCloth(canvas, band.sha256, { threads: THREADS, ...options });
      const before = look;
      look = band.look;
      canvas.dataset.look = look;
      if (look === "coloured") {
        // Repeated updates leave a running dye alone.
        if (before === look && frame) return;
        if (before !== "plain" || REDUCED_MOTION.matches) {
          draw({});
          return;
        }
        const start = performance.now();
        const step = (now: number) => {
          const dyed = Math.min(1, Math.max(0, (now - start) / DYE_MS));
          draw({ dyed });
          frame = dyed < 1 ? requestAnimationFrame(step) : 0;
        };
        frame = requestAnimationFrame(step);
        return;
      }
      stop();
      draw({ undyed: true, woven: look === "plain" ? 1 : look === "weaving" ? band.progress : 0 });
    },
  };
}

/** The guide's picture of the console: its core is a loom, and every payload is a band of cloth on it. */
export function createConsoleArt(): ConsoleArt {
  const drawing = h("div", { class: "console-drawing" });
  drawing.innerHTML = CONSOLE_SVG;
  const bare = h("canvas", { class: "console-bare" });
  const cloth = h("div", { class: "console-cloth" });
  const loaderLabel = createLabel("is-loader");
  const roomLabel = createLabel("is-band");
  const labels = h("div", { class: "console-labels" });
  const stage = h("div", { class: "console-stage" }, drawing, cloth, labels);
  const element = h("div", { class: "console-art", "aria-hidden": true }, stage);

  const bands = new Map<string, Band>();
  let views: Band[] = [];
  let shown: string | null = null;

  // --unit is one unit of the drawing in CSS pixels, so cloth, lines and labels all follow the drawing's size.
  const resizes = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = element;
    const labelWidth = LABEL_EM * parseFloat(getComputedStyle(labels).fontSize);
    const full = Math.min(height / HEIGHT, width / WIDTH);
    const beside = Math.min(full, (width - labelWidth) / WIDTH);
    // The guide says the same in its text, so a narrow place drops the labels rather than shrink the console a lot.
    const isNarrow = beside < full * 0.65;
    const unit = isNarrow ? full : beside;
    element.classList.toggle("is-narrow", isNarrow);
    stage.style.setProperty("--unit", `${unit}px`);
    labels.style.width = `${width - WIDTH * unit}px`;
  });
  resizes.observe(element);

  return {
    element,
    update(picture) {
      element.dataset.loader = picture.loader;
      // Without a loader nothing can run, so there is no room to point at.
      const hasRoom = picture.bands.length === 0 && picture.loader !== "missing";
      const order = [hasRoom, ...picture.bands.map((band) => band.id)].join();

      if (order !== shown) {
        for (const [id, band] of bands) {
          if (picture.bands.some((wanted) => wanted.id === id)) continue;
          band.stop();
          bands.delete(id);
        }
        views = picture.bands.map(({ id }) => {
          const view = bands.get(id) ?? createBand();
          bands.set(id, view);
          return view;
        });
        cloth.replaceChildren(...views.map((view) => view.canvas), bare);
        labels.replaceChildren(loaderLabel.element, ...(hasRoom ? [roomLabel.element] : views.map((view) => view.label.element)));
        element.classList.toggle("is-empty", picture.bands.length === 0);
        shown = order;
      }

      const isWeaving = picture.bands.some((band) => band.look === "weaving");
      loaderLabel.update(LOADER_Y, "Loader", isWeaving ? "Starting a payload" : LOADER_NOTES[picture.loader]);
      roomLabel.update((CLOTH_TOP + CLOTH_BOTTOM) / 2, "Room to run", "Payloads go here");
      // Some threads always stay bare below the cloth: there is room for more.
      const share = Math.min(0.37, 0.94 / Math.max(1, views.length));
      cloth.style.setProperty("--share", String(share));
      picture.bands.forEach((band, index) => {
        views[index].label.element.dataset.look = band.look;
        views[index].label.update(CLOTH_TOP + (CLOTH_BOTTOM - CLOTH_TOP) * share * (index + 0.5), band.name, band.note);
        views[index].update(band);
      });
      drawCloth(bare, "", { threads: THREADS, undyed: true, woven: 0 });
    },
    destroy() {
      resizes.disconnect();
      for (const band of bands.values()) band.stop();
    },
  };
}
