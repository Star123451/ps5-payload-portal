/**
 * Our own drawing of a DualSense, with x = 0 down the middle and 704 units from grip to grip.
 * Everything symmetrical is written once for the left half and mirrored.
 */

/** Open at the middle and a hair past it, so the halves meet without a seam. */
const OUTLINE = "M1 175H0C-52 175 -98 179 -124 184.5C-128 185.6 -131 187 -134 187C-182 188 -236 195 -275 208C-318 296 -352 420 -351.5 504C-351 574 -327 630.5 -294 630.5C-283 630.5 -274 631.5 -264 631.5C-254 631.5 -248 627 -243 617C-228 588 -214 546 -200 512C-188.5 484 -168 471 -142 471C-135 471 -131 473.5 -125 473.5H1";
/** The light shell panel. Its seam follows the touchpad, sweeps out round the stick and runs down the grip. */
const WING = "M-134 187C-182 188 -236 195 -275 208C-318 296 -352 420 -351.5 504C-351 574 -327 630.5 -294 630.5C-287.5 630.5 -284 626 -281 618C-262 568 -240 512 -222 472C-205 433 -188 401 -164 370C-150 352 -127 341 -127 306C-129 276 -138 240 -142.5 212C-143.5 202 -140.5 192.5 -134 187Z";
const TOUCHPAD = "M1 178H0C-50 178 -92 181 -115 187C-129 190.5 -134 198 -132 211L-117 297C-113 319 -104 328 -84 328H1Z";
const SHOULDER = "M-265 212V190C-240 173 -206 165.5 -178 169C-176 169.3 -175 170.5 -175 172.5V200Z";
const TRIGGER = "M-254 190C-250 170 -230 157 -202 154.5C-192 153.6 -186 155 -185 161L-182 185Z";
const KEY = "M-13 -63H13C17 -63 19 -61 19 -57V-34C19 -31.5 18.2 -30 16.5 -28.3L4.5 -16C1.700 -13.2 -1.700 -13.2 -4.5 -16L-16.5 -28.3C-18.2 -30 -19 -31.5 -19 -34V-57C-19 -61 -17 -63 -13 -63Z";

const PAD = { x: -219, y: 306 };
const FACE = { x: 219, y: 300, step: 50 };
const STICK = { x: 116, y: 403 };

const control = (name: string, x: number, y: number, shapes: string) => `<g data-control="${name}" transform="translate(${x} ${y})"><g class="pad-face">${shapes}</g></g>`;
const key = (name: string, turn: number) => control(name, PAD.x, PAD.y, `<path class="pad-key" transform="rotate(${turn})" d="${KEY}"/>`);
const face = (name: string, dx: number, dy: number, sign: string) => control(name, FACE.x + dx * FACE.step, FACE.y + dy * FACE.step, `<circle class="pad-key" r="21"/><path class="pad-sign" d="${sign}"/>`);
const both = (shapes: string) => `${shapes}<g transform="scale(-1 1)">${shapes}</g>`;
const shoulder = (name: string, side: 1 | -1) => control(name, 0, 0, `<path class="pad-shoulder" transform="scale(${side} 1)" d="${SHOULDER}"/>`);
const stick = `<circle class="pad-cap" r="47"/><circle class="pad-dish" r="34"/>`;
/** Names every control it belongs to, so the line and words light up with any of them. */
const label = (controls: string, line: string, x: number, y: number, text: string) =>
  `<g class="pad-label" data-label="${controls}"><path d="${line}"/><text x="${x}" y="${y + 9}" text-anchor="${x < 0 ? "end" : "start"}">${text}</text></g>`;

export const CONTROLLER_SVG = `<svg xmlns="http://www.w3.org/2000/svg" class="pad" viewBox="-592 114 1184 522" aria-hidden="true">
${both(`<path class="pad-trigger" d="${TRIGGER}"/>`)}
${shoulder("previous", 1)}${shoulder("next", -1)}
${both(`<path class="pad-dark" d="${OUTLINE}"/>`)}
${both(`<path class="pad-shell" d="${WING}"/><path class="pad-shell" d="${TOUCHPAD}"/>`)}
${both(`<path class="pad-strip" d="M-137.5 214L-122.5 300C-119 318 -114 327 -104 331.5"/><path class="pad-pill" d="M-169 212L-163 238"/>`)}
<path class="pad-detail" d="M-37 350H37M-25 362H25M-19 437H19"/>
${control("stick", -STICK.x, STICK.y, stick)}<g transform="translate(${STICK.x} ${STICK.y})">${stick}</g>
${key("up", 0)}${key("right", 90)}${key("down", 180)}${key("left", 270)}
${face("secondary", 0, -1, "M0 -11.5 10.5 7H-10.5Z")}${face("back", 1, 0, "M0 -10A10 10 0 1 0 0 10A10 10 0 1 0 0 -10")}
${face("cross", 0, 1, "M-8.5 -8.5 8.5 8.5M8.5 -8.5 -8.5 8.5")}${face("tertiary", -1, 0, "M-9 -9H9V9H-9Z")}
${label("previous next", "M-220 166V134H374M220 166V134", 384, 134, "L1 R1 Category")}
${label("secondary", "M242 250H374", 384, 250, "Details")}
${label("back", "M292 300H374", 384, 300, "Go back")}
${label("cross", "M242 350H374", 384, 350, "Select")}
${label("tertiary", "M184 316V400H374", 384, 400, "Save")}
${label("up down left right", "M-284 306H-374", -384, 306, "Move")}
${label("stick", "M-165 403H-374", -384, 403, "Move the cursor")}
</svg>`;
