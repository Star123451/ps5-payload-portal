/** Weaves a payload's cloth. The SHA-256 is read as a draft for an eight-shaft loom, so the same file always gives the same cloth. */

export interface ClothOptions {
  /** Plain undyed yarn: a file whose checksum isn't known yet. */
  undyed?: boolean;
  /** Warp threads across the canvas. Defaults to 32, or 16 on small swatches. */
  threads?: number;
  /** Draws only the left or right half, with the pattern's centre line on the inner edge. */
  half?: "left" | "right";
  /** Share of the length that is woven, 0 to 1. The rest is bare warp. */
  woven?: number;
  /** Share of the length that has taken its colours, 0 to 1. The rest stays undyed. */
  dyed?: number;
}

export interface Draft {
  /** Colour of each warp thread in half a repeat; the cloth mirrors it. */
  warp: string[];
  weft: string[];
  /** True where the warp thread passes over the weft. */
  warpOnTop(x: number, y: number): boolean;
}

const DARK = ["#B93A26", "#2A4C9B", "#74305A", "#4A2620", "#23786F", "#A9571E"];
const LIGHT = ["#EFE5CC", "#E58FA5", "#8DBBDD", "#A9C48F", "#E0A548", "#C6B2DA"];
/** Lifting orders for eight shafts, chosen because each gives a clear diagonal. */
const TWILLS = [0b11110000, 0b11100100, 0b11011000, 0b11101000, 0b11100010, 0b11000100, 0b11110010, 0b11010100];
const WARP_REPEAT = 16;
const WEFT_REPEAT = 24;
const SMALL_SWATCH = 128;

const UNDYED: Draft = {
  warp: Array<string>(WARP_REPEAT).fill("#CFC8B4"),
  weft: Array<string>(WEFT_REPEAT).fill("#E9E2CE"),
  warpOnTop: (x, y) => ((x + y) & 1) === 1,
};

const drafts = new Map<string, Draft>();

export function draftFor(sha256: string): Draft {
  let draft = drafts.get(sha256);
  if (!draft) {
    draft = makeDraft(sha256);
    drafts.set(sha256, draft);
  }
  return draft;
}

function makeDraft(sha256: string): Draft {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return UNDYED;
  const bytes = Array.from({ length: 32 }, (_, i) => parseInt(sha256.slice(i * 2, i * 2 + 2), 16));
  const bit = (index: number) => (bytes[index >> 3] >> (index & 7)) & 1;
  const another = (index: number, byte: number) => (index + 1 + (byte % 5)) % 6;

  // Neighbouring threads move one shaft at a time, which turns random bytes into diagonals and diamonds instead of noise.
  const walk = (start: number, length: number, firstBit: number) => {
    const shafts: number[] = [];
    let shaft = start;
    let direction = 1;
    for (let i = 0; i < length; i++) {
      shafts.push(shaft);
      if (bit(firstBit + i * 2) && bit(firstBit + i * 2 + 1)) direction = -direction;
      shaft = (shaft + direction + 8) & 7;
    }
    return shafts;
  };

  const dark = bytes[0] % 6;
  const light = bytes[1] % 6;
  const warpStripe = bytes[2] & 1 ? DARK[another(dark, bytes[3])] : LIGHT[another(light, bytes[3])];
  const weftStripe = bytes[2] & 2 ? LIGHT[another(light, bytes[4])] : DARK[another(dark, bytes[4])];
  const twill = TWILLS[bytes[5] & 7];
  const threading = walk(bytes[6] & 7, WARP_REPEAT, 64);
  const treadling = walk(bytes[7] & 7, WEFT_REPEAT, 96);
  return {
    warp: threading.map((_, x) => (bit(144 + (x >> 2)) && bit(150 + (x >> 1)) ? warpStripe : DARK[dark])),
    weft: treadling.map((_, y) => (bit(160 + (y >> 2)) ? weftStripe : LIGHT[light])),
    warpOnTop: (x, y) => ((twill >> ((threading[x] - treadling[y] + 8) & 7)) & 1) === 1,
  };
}

/** Reflects an endless index into one repeat, so edges and centre lines meet without a jump. */
export function mirror(index: number, repeat: number): number {
  const period = repeat * 2;
  const wrapped = ((index % period) + period) % period;
  return wrapped < repeat ? wrapped : period - 1 - wrapped;
}

const ESTIMATE_LIMIT = 0.9;
const ESTIMATE_PACE_MS = 12_000;

/**
 * How much to weave for work that reports no progress. It slows down and stays short of complete,
 * because only the console can say that it is done.
 */
export function weaveEstimate(elapsedMs: number): number {
  return ESTIMATE_LIMIT * (1 - Math.exp(-elapsedMs / ESTIMATE_PACE_MS));
}

interface Woven {
  sha256: string;
  options: ClothOptions;
  drawn: string;
}

const canvases = new WeakMap<HTMLCanvasElement, Woven>();
let resizes: ResizeObserver | undefined;

/** Draws at the canvas's CSS size and keeps it sharp when that size changes, also when it is only mounted or shown later. */
export function drawCloth(canvas: HTMLCanvasElement, sha256: string, options: ClothOptions = {}): void {
  const known = canvases.get(canvas);
  if (known) {
    known.sha256 = sha256;
    known.options = options;
  } else {
    canvases.set(canvas, { sha256, options, drawn: "" });
    resizes ??= new ResizeObserver((entries) => {
      for (const entry of entries) paint(entry.target as HTMLCanvasElement);
    });
    resizes.observe(canvas);
  }
  paint(canvas);
}

function paint(canvas: HTMLCanvasElement): void {
  const cloth = canvases.get(canvas);
  const cssWidth = canvas.clientWidth;
  const cssHeight = canvas.clientHeight;
  if (!cloth || !cssWidth || !cssHeight) return;

  const { half, undyed = false, woven = 1, dyed = 1 } = cloth.options;
  const ratio = devicePixelRatio || 1;
  const width = Math.round(cssWidth * ratio);
  const height = Math.round(cssHeight * ratio);
  const threads = cloth.options.threads ?? (cssWidth < SMALL_SWATCH ? 16 : 32);
  const cell = width / threads;
  const rows = Math.ceil(height / cell);
  const wovenRows = Math.round(rows * woven);
  const dyedRows = undyed ? 0 : Math.round(rows * dyed);
  const key = [cloth.sha256, width, height, threads, half, wovenRows, dyedRows].join();
  if (cloth.drawn === key) return;
  cloth.drawn = key;

  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return;

  const pattern = draftFor(cloth.sha256);
  const firstThread = half === "left" ? -threads : half === "right" ? 0 : -threads / 2;
  const shade = Math.max(1, cell * 0.13);
  // Cells rarely fall on whole pixels; rounding both edges avoids hairline gaps between threads.
  const fill = (x: number, y: number, w: number, h: number) => {
    const left = Math.round(x);
    const top = Math.round(y);
    context.fillRect(left, top, Math.round(x + w) - left, Math.round(y + h) - top);
  };

  for (let row = 0; row < rows; row++) {
    const draft = row < dyedRows ? pattern : UNDYED;
    const y = mirror(row, WEFT_REPEAT);
    const top = row * cell;
    for (let column = 0; column < threads; column++) {
      const x = mirror(column + firstThread, WARP_REPEAT);
      const left = column * cell;
      if (row >= wovenRows) {
        context.fillStyle = draft.warp[x];
        fill(left + cell * 0.3, top, cell * 0.4, cell);
        continue;
      }
      const warpOnTop = draft.warpOnTop(x, y);
      context.fillStyle = warpOnTop ? draft.warp[x] : draft.weft[y];
      fill(left, top, cell, cell);
      context.fillStyle = "rgba(255,255,255,.13)";
      if (warpOnTop) fill(left + cell * 0.2, top, cell * 0.25, cell);
      else fill(left, top + cell * 0.2, cell, cell * 0.25);
      context.fillStyle = "rgba(0,0,0,.26)";
      if (warpOnTop) {
        fill(left + cell - shade, top, shade, cell);
        if (!draft.warpOnTop(x, mirror(row - 1, WEFT_REPEAT))) fill(left, top, cell, shade);
        if (!draft.warpOnTop(x, mirror(row + 1, WEFT_REPEAT))) fill(left, top + cell - shade, cell, shade);
      } else {
        fill(left, top + cell - shade, cell, shade);
        if (draft.warpOnTop(mirror(column + firstThread - 1, WARP_REPEAT), y)) fill(left, top, shade, cell);
        if (draft.warpOnTop(mirror(column + firstThread + 1, WARP_REPEAT), y)) fill(left + cell - shade, top, shade, cell);
      }
    }
  }
}
