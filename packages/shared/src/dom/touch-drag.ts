/**
 * When a touch drag is the phone shell's, and which way it goes.
 *
 * Asked in two documents: by `PhoneGestures` for a touch on the desktop's own DOM, and by
 * the relay in `iframe-scripts/contextmenu.ts` for one inside an app frame, which reaches
 * no listener of the desktop's.
 */

/** Travel before a drag counts as a swipe rather than a tap that wandered. */
export const SWIPE_MIN_PX = 56;

/**
 * How much one axis has to beat the other. A finger arcs; a horizontal swipe that
 * drifts 30px vertically is still horizontal, but a 45° drag is nobody's intent and
 * is better ignored than guessed at.
 */
export const SWIPE_AXIS_RATIO = 1.4;

export type SwipeDirection = 'left' | 'right' | 'up' | 'down';

export interface SwipeOptions {
  /** Minimum travel along the winning axis. Defaults to `SWIPE_MIN_PX`. */
  minDistance?: number;
  /** How far the winning axis must beat the other. Defaults to `SWIPE_AXIS_RATIO`. */
  axisRatio?: number;
}

/**
 * Which way this drag went, or `null` if it went nowhere in particular.
 *
 * `dy` is screen-space: positive is downward, the direction a pull-down travels.
 */
export function swipeDirection(
  dx: number,
  dy: number,
  { minDistance = SWIPE_MIN_PX, axisRatio = SWIPE_AXIS_RATIO }: SwipeOptions = {},
): SwipeDirection | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax >= minDistance && ax >= ay * axisRatio) return dx > 0 ? 'right' : 'left';
  if (ay >= minDistance && ay >= ax * axisRatio) return dy > 0 ? 'down' : 'up';
  return null;
}

/**
 * Travel before a drag has to say which axis it is on.
 *
 * Much smaller than `SWIPE_MIN_PX`, because this is a different question. `SWIPE_MIN_PX`
 * asks "was that a swipe?" once the finger is up; this asks "is the desktop following
 * this finger?" while it is still down, and the answer has to come early enough that the
 * peek looks like it was there from the first pixel.
 */
export const DRAG_INTENT_PX = 10;

/**
 * How far the horizontal axis has to beat the vertical one to claim an undecided drag.
 *
 * Lower than `SWIPE_AXIS_RATIO`: at 10px of travel a finger has barely committed to
 * anything, and the tie goes to vertical — an unwanted page scroll is a smaller mistake
 * than a monitor that slides away under a finger that meant to scroll.
 */
export const DRAG_AXIS_RATIO = 1.2;

/**
 * Which axis an in-flight drag has committed to, or `null` while it is still undecided.
 *
 * Once decided it stays decided — the caller locks it — because a finger arcs, and a
 * pan that re-evaluated every frame would hand the drag back to the page halfway
 * through a swipe that was going fine.
 */
export function dragAxis(dx: number, dy: number): 'x' | 'y' | null {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax >= DRAG_INTENT_PX && ax >= ay * DRAG_AXIS_RATIO) return 'x';
  if (ay >= DRAG_INTENT_PX) return 'y';
  return null;
}

/**
 * The pan directions a touch is refused, in finger-travel terms: `right` is a drag
 * rightwards, which is the one that uncovers the surface on the left.
 */
export interface PanBlock {
  left: boolean;
  right: boolean;
}

export const PAN_FREE: Readonly<PanBlock> = { left: false, right: false };
export const PAN_BLOCKED: Readonly<PanBlock> = { left: true, right: true };

/**
 * Whether an element keeps every drag along `axis` for itself, scroller or not. The app
 * frame's relay passes one that reads `touch-action`, which is all an app has to say it
 * with; the desktop marks its own surfaces `data-no-pan` and passes none.
 */
export type KeepsAxis = (style: CSSStyleDeclaration, axis: 'pan-x' | 'pan-y') => boolean;

/** By `nodeType`, not `instanceof`: see the note on realms in `dom/index.ts`. */
function elementOf(target: EventTarget | null): Element | null {
  return target && (target as Node).nodeType === 1 ? (target as Element) : null;
}

function scrolls(overflow: string): boolean {
  return overflow === 'auto' || overflow === 'scroll';
}

/** A control a sideways drag is already the way of using, scroller or not. */
function isSlider(node: Element): boolean {
  if (node.getAttribute('role') === 'slider') return true;
  return node.tagName === 'INPUT' && (node as HTMLInputElement).type === 'range';
}

/**
 * Which way a touch that landed on `target` may not pan.
 *
 * A window used to refuse both directions outright — a card is the monitor's *content*,
 * and sliding the desktop out from under something the user is reading is not what the
 * drag meant. But on a phone the card *is* the screen, so that left the pan startable
 * from the wallpaper and little else: with one window open the gesture was gone, and the
 * 20px gutters were the whole of it. What is worth protecting was never the card, it is
 * the drag something under the finger already had a use for, so that is what is asked
 * now — and per direction, because a sideways scroller only has a use for the drags it
 * can still scroll with. One at its right-hand end keeps the drag that scrolls it back
 * and gives away the one that would take it further, which is the bargain `freePullsFrom`
 * makes with a list already at its top. `data-no-pan` and a slider are the outright
 * refusals: the palette, the drawing canvas, and anything whose whole use is a sideways
 * drag that never scrolls.
 */
export function panBlockFrom(target: EventTarget | null, keepsAxis?: KeepsAxis): PanBlock {
  const block: PanBlock = { left: false, right: false };
  for (let node = elementOf(target); node; node = node.parentElement) {
    if (node.hasAttribute('data-no-pan') || isSlider(node)) return PAN_BLOCKED;
    if (keepsAxis?.(getComputedStyle(node), 'pan-x')) return PAN_BLOCKED;
    // getComputedStyle is the expensive half, so only ask it about elements that have
    // somewhere to scroll in the first place.
    if (node.scrollWidth > node.clientWidth + 1 && scrolls(getComputedStyle(node).overflowX)) {
      // Distance from each end, not which side of zero it sits on: a right-to-left
      // scroller counts down from 0 rather than up from it.
      const at = Math.abs(node.scrollLeft);
      // Dragging right scrolls a scroller back towards its start, so it is the one
      // with something still behind it that keeps that drag.
      if (at > 1) block.right = true;
      if (at < node.scrollWidth - node.clientWidth - 1) block.left = true;
      if (block.left && block.right) return PAN_BLOCKED;
    }
  }
  return block;
}

/** Which vertical drags from a touch would have scrolled nothing. */
export interface FreePulls {
  /** Downwards: every scroller under the finger is at its top. */
  down: boolean;
  /** Upwards: every one is at its bottom. */
  up: boolean;
}

export interface PullOptions {
  keepsAxis?: KeepsAxis;
  /**
   * What scrolls the document itself, which scrolls whatever its `overflow` says. An app
   * frame's relay passes it; the desktop's document never scrolls.
   */
  documentScroller?: Element | null;
}

/**
 * Whether a touch that landed on `target` is allowed to pull the shade down, or to raise
 * the palette sheet.
 *
 * The same shape as `panBlockFrom`, one axis over: what is refused is the one thing a
 * vertical drag would otherwise have been — a scroll — and nothing else. The top band of
 * the screen *is* a card's title bar most of the time, and a shade that could not be
 * pulled from there would be a shade with nowhere to pull it from.
 *
 * And only while there is still a scroll to be had. A list already at its top — a home
 * screen with more icons than fit, scrolled back up — has nothing left to give a
 * downward drag, so the drag is the shade's: the same bargain every phone makes with
 * pull-to-refresh, and without it a screenful of icons is a screen with no shade. One
 * already at its bottom gives up the upward drag the same way.
 */
export function freePullsFrom(
  target: EventTarget | null,
  { keepsAxis, documentScroller: doc }: PullOptions = {},
): FreePulls {
  let down = !doc || doc.scrollTop <= 0;
  let up = !doc || doc.scrollTop >= doc.scrollHeight - doc.clientHeight - 1;
  for (let node = elementOf(target); node && (down || up); node = node.parentElement) {
    if (node.hasAttribute('data-no-pan')) return { down: false, up: false };
    if (keepsAxis?.(getComputedStyle(node), 'pan-y')) return { down: false, up: false };
    if (node.scrollHeight <= node.clientHeight + 1) continue;
    // The scroll position first: it is a read, where `getComputedStyle` is a style
    // resolution, and a scroller with nothing to refuse need not be asked for it.
    const above = down && node.scrollTop > 0;
    const below = up && node.scrollTop < node.scrollHeight - node.clientHeight - 1;
    if ((above || below) && scrolls(getComputedStyle(node).overflowY)) {
      if (above) down = false;
      if (below) up = false;
    }
  }
  return { down, up };
}
