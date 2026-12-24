/** Controller and keyboard input: arrow focus movement plus back, secondary and tertiary actions. */

export type Direction = "up" | "down" | "left" | "right";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface InputOptions {
  onBack?: () => void;
  onSecondary?: () => void;
  onTertiary?: () => void;
  /** Left shoulder (F5): only handled, and only prevented, when given. */
  onPrevious?: () => void;
  /** Right shoulder (F6): only handled, and only prevented, when given. */
  onNext?: () => void;
  /** Minimum gap between held-arrow moves, so a held stick does not skip items. */
  repeatMs?: number;
  /** Shared with the code that moves focus, so programmatic moves can open a grace window. */
  grace?: ActivationGrace;
  /** PS5 only: Cross presses the highlighted control until the cursor moves. Defaults to false. */
  restingCursor?: boolean;
}

export type KeyAction = "back" | "secondary" | "tertiary" | "previous" | "next";

export interface ActivationGrace {
  arm(): void;
  release(): void;
  blocks(): boolean;
}

/**
 * Ignores Enter and clicks for a short window after the program moves focus, so a press still
 * held from the previous screen cannot fire the control that just received focus.
 */
export function createActivationGrace(
  options: { now?: () => number; graceMs?: number } = {},
): ActivationGrace {
  const now = options.now ?? (() => performance.now());
  const graceMs = options.graceMs ?? 500;
  const QUIET_MS = 200;
  let until = -Infinity;
  return {
    arm() {
      until = now() + graceMs;
    },
    release() {
      until = -Infinity;
    },
    blocks() {
      const t = now();
      if (t >= until) return false;
      // A held Cross repeats clicks, so each blocked press pushes the window out until presses stop.
      until = Math.max(until, t + QUIET_MS);
      return true;
    },
  };
}

/** Shared by all views so any module that moves focus can arm the same window. */
export const activationGrace: ActivationGrace = createActivationGrace();

export interface KeyGate {
  /** Returns false for auto-repeat or for a key not yet released since it last acted. */
  press(id: string, repeat: boolean): boolean;
  release(id: string): void;
  isHeld(id: string): boolean;
  clear(): void;
}

/** Stops one physical press from acting twice, since the PS5 browser may not set repeat. */
export function createKeyGate(): KeyGate {
  const held = new Set<string>();
  return {
    press(id, repeat) {
      if (repeat || held.has(id)) return false;
      held.add(id);
      return true;
    },
    release(id) {
      held.delete(id);
    },
    isHeld(id) {
      return held.has(id);
    },
    clear() {
      held.clear();
    },
  };
}

function keyId(event: KeyboardEvent): string {
  return event.code || event.key;
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), ' +
  'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Input types whose Enter key fires a click, so Enter must dispatch that click itself. */
const CLICK_INPUT_TYPES: Record<string, true> = {
  button: true,
  submit: true,
  reset: true,
  image: true,
};

/**
 * Elements where Enter clicks. These are handled by dispatching our own click, because the
 * native click that follows Enter would be dropped by the held-Enter guard.
 */
export function enterClicks(element: Element): boolean {
  if (element instanceof HTMLInputElement) return CLICK_INPUT_TYPES[element.type] === true;
  return element.tagName === "BUTTON" || element.tagName === "A" || element.tagName === "SUMMARY";
}

/** Input types that consume left and right arrows for caret movement. */
const CARET_TYPES: Record<string, true> = {
  "": true,
  text: true,
  search: true,
  url: true,
  tel: true,
  email: true,
  password: true,
  number: true,
};

/**
 * Picks the nearest candidate in a direction. Items well off the travel axis are penalised
 * twice as hard, so a grid moves along its row or column rather than diagonally.
 */
export function pickNext(from: Box, candidates: readonly Box[], direction: Direction): number {
  const fromX = from.x + from.width / 2;
  const fromY = from.y + from.height / 2;
  let best = -1;
  let bestScore = Infinity;
  candidates.forEach((box, index) => {
    const dx = box.x + box.width / 2 - fromX;
    const dy = box.y + box.height / 2 - fromY;
    const horizontal = direction === "left" || direction === "right";
    const sign = direction === "right" || direction === "down" ? 1 : -1;
    const along = (horizontal ? dx : dy) * sign;
    if (along <= 0) return;
    const across = Math.abs(horizontal ? dy : dx);
    const score = along + 2 * across;
    if (score < bestScore) {
      bestScore = score;
      best = index;
    }
  });
  return best;
}

export function arrowDirection(key: string): Direction | null {
  switch (key) {
    case "ArrowUp":
      return "up";
    case "ArrowDown":
      return "down";
    case "ArrowLeft":
      return "left";
    case "ArrowRight":
      return "right";
    default:
      return null;
  }
}

/** Maps keys to actions. Keycodes cover browsers that report function keys only by number. */
export function keyAction(key: string, keyCode: number): KeyAction | null {
  if (key === "Escape") return "back";
  if (key === "F1" || keyCode === 112) return "secondary";
  if (key === "F2" || keyCode === 113) return "tertiary";
  if (key === "F5" || keyCode === 116) return "previous";
  if (key === "F6" || keyCode === 117) return "next";
  return null;
}

function isCaretInput(element: Element): boolean {
  if (element instanceof HTMLTextAreaElement) return true;
  return element instanceof HTMLInputElement && CARET_TYPES[element.type] === true;
}

function focusScope(): HTMLElement {
  // Hidden overlays stay in the DOM with aria-modal, so only a dialog that renders can take focus.
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"]'),
  ).filter((el) => el.getClientRects().length > 0);
  return dialogs.length ? dialogs[dialogs.length - 1] : document.body;
}

function visibleFocusables(scope: HTMLElement): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.getClientRects().length > 0,
  );
}

function boxOf(el: Element): Box {
  const rect = el.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

/** How long after Enter a click still counts as the same press. */
const ENTER_CLICK_MS = 700;

/**
 * Installs the handlers and returns a stop function. Focus stays inside the open dialog
 * (or the page) so arrows never wander to controls hidden behind a modal.
 */
export function startInput(options: InputOptions): () => void {
  const repeatMs = options.repeatMs ?? 120;
  const keys = createKeyGate();
  const grace = options.grace ?? activationGrace;
  let lastArrow = -Infinity;
  const activationBlocked = (): boolean => grace.blocks();

  const moveFocus = (direction: Direction): void => {
    const scope = focusScope();
    const items = visibleFocusables(scope);
    if (items.length === 0) return;
    const current = document.activeElement;
    const index = current instanceof HTMLElement ? items.indexOf(current) : -1;
    if (index === -1) {
      items[0].focus();
      return;
    }
    const next = pickNext(boxOf(items[index]), items.map(boxOf), direction);
    if (next !== -1) items[next].focus();
  };

  const callbacks: Record<KeyAction, (() => void) | undefined> = {
    back: options.onBack,
    secondary: options.onSecondary,
    tertiary: options.onTertiary,
    previous: options.onPrevious,
    next: options.onNext,
  };
  // Set while we emit a click ourselves, so the click guard does not block the click we asked for.
  let enterClick = false;
  let lastEnter = -Infinity;
  // On the PS5, Cross clicks wherever the cursor rests, even after the D-pad has highlighted something else.
  // restingCursor makes a first-visit Cross press the highlighted control; trackPointer clears it on real cursor movement.
  let arrowsLead = options.restingCursor ?? false;
  let pointerAt: { x: number; y: number } | null = null;

  const trackPointer = (event: MouseEvent): void => {
    const { screenX: x, screenY: y } = event;
    // Browsers also send moves when the page shifts under a still cursor, so only a new position counts.
    const moved = pointerAt !== null && (pointerAt.x !== x || pointerAt.y !== y);
    if (moved || (event instanceof PointerEvent && event.pointerType === "touch")) arrowsLead = false;
    pointerAt = { x, y };
  };

  /** The highlighted control a resting-cursor press is meant for, or null when the press means what it points at. */
  const pressTarget = (event: MouseEvent): HTMLElement | null => {
    if (!event.isTrusted) return null;
    trackPointer(event);
    const active = document.activeElement;
    if (!arrowsLead || !(active instanceof HTMLElement) || active === document.body) return null;
    return event.target instanceof Node && active.contains(event.target) ? null : active;
  };

  // Without this, the press would take focus away from the highlighted control before its click arrives.
  const onPress = (event: MouseEvent): void => {
    if (!pressTarget(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  // Capture phase: Enter must be stopped before a native button's default click, which a bubble listener runs too late to prevent.
  const onKeyCapture = (event: KeyboardEvent): void => {
    // Noted here because views handle some arrows themselves and stop them from bubbling.
    if (arrowDirection(event.key)) arrowsLead = true;
    if (event.key !== "Enter") return;
    // Blocking a native button's Enter needs preventDefault, which also suppresses its click.
    const fresh = keys.press(keyId(event), event.repeat);
    lastEnter = performance.now();
    if (!fresh || activationBlocked()) {
      event.preventDefault();
      return;
    }
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    // Text fields keep Enter for implicit form submission, which the click guard lets through.
    if (!enterClicks(active)) return;
    event.preventDefault();
    enterClick = true;
    try {
      active.click();
    } finally {
      enterClick = false;
    }
  };

  // Bubble phase, so a view's keydown handler that calls stopPropagation() still takes precedence.
  const onKeyDown = (event: KeyboardEvent): void => {
    const active = document.activeElement;
    const direction = arrowDirection(event.key);

    if (direction) {
      if (active && isCaretInput(active) && (direction === "left" || direction === "right")) return;
      // PS5 reports repeat as false while held, so a key already down is treated as a repeat by time.
      const fresh = keys.press(keyId(event), event.repeat);
      const now = performance.now();
      event.preventDefault();
      if (!fresh && now - lastArrow < repeatMs) return;
      lastArrow = now;
      grace.release();
      moveFocus(direction);
      return;
    }

    const action = keyAction(event.key, event.keyCode);
    if (!action) return;
    const callback = callbacks[action];
    if (!callback) return;
    event.preventDefault();
    if (!keys.press(keyId(event), event.repeat)) return;
    // Triangle and Square launch and save, so they wait out the grace like Enter; navigation keys do not.
    const waits = action === "secondary" || action === "tertiary";
    if (waits && activationBlocked()) return;
    callback();
  };

  /** Keeps Tab and programmatic focus inside the active dialog. */
  const onFocusIn = (event: FocusEvent): void => {
    const scope = focusScope();
    const target = event.target;
    if (!(target instanceof Node) || scope.contains(target)) return;
    const fallback = scope.querySelector<HTMLElement>("[data-focus-default]");
    grace.arm();
    (fallback ?? visibleFocusables(scope)[0])?.focus();
  };

  const onKeyUp = (event: KeyboardEvent): void => keys.release(keyId(event));
  const onBlur = (): void => keys.clear();
  // Capture phase, so the guard runs before a native button's own click or its controls' listeners.
  const onClick = (event: MouseEvent): void => {
    if (enterClick) return;
    const highlighted = event.detail > 0 ? pressTarget(event) : null;
    if (highlighted) {
      event.preventDefault();
      event.stopImmediatePropagation();
      // If a press ever sends both Enter and a click, Enter has already acted.
      if (activationBlocked() || performance.now() - lastEnter < ENTER_CLICK_MS) return;
      enterClick = true;
      try {
        highlighted.click();
      } finally {
        enterClick = false;
      }
      return;
    }
    // A click with no pointer detail comes from the keyboard, so a still-held Enter blocks it like Enter itself.
    // Implicit form submission from a text field is also keyboard-made, so it is let through.
    const active = document.activeElement;
    const implicitSubmit = active instanceof HTMLElement && isCaretInput(active);
    const keyboardHeld =
      event.detail === 0 &&
      !implicitSubmit &&
      (keys.isHeld("Enter") || keys.isHeld("NumpadEnter"));
    if (!activationBlocked() && !keyboardHeld) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  document.addEventListener("keydown", onKeyCapture, true);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("keyup", onKeyUp);
  document.addEventListener("focusin", onFocusIn);
  document.addEventListener("click", onClick, true);
  document.addEventListener("pointermove", trackPointer, true);
  document.addEventListener("pointerdown", onPress, true);
  document.addEventListener("mousedown", onPress, true);
  window.addEventListener("blur", onBlur);
  return () => {
    document.removeEventListener("keydown", onKeyCapture, true);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("keyup", onKeyUp);
    document.removeEventListener("focusin", onFocusIn);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("pointermove", trackPointer, true);
    document.removeEventListener("pointerdown", onPress, true);
    document.removeEventListener("mousedown", onPress, true);
    window.removeEventListener("blur", onBlur);
  };
}
