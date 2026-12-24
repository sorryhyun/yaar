/**
 * Text selection on a phone, over any document.
 *
 * The desktop selects in the windows it renders (the frontend's `lib/textSelection.ts`),
 * and an app frame in itself (`iframe-scripts/text-selection.ts`). What a word is, where
 * the ends of a range sit and how a dragged end scrolls have to feel like one selection,
 * so they are decided here; who holds the range, and who is told, is each side's own.
 */

/** The `::highlight()` a selection is painted with, in either document. */
export const SELECTION_HIGHLIGHT = 'yaar-selection';

/** How long a finger holds still before it selects: Android's own long-press timeout. */
export const LONG_PRESS_MS = 400;
/** How far it may wander meanwhile. Under `DRAG_INTENT_PX`, so no pan has begun yet. */
export const LONG_PRESS_SLOP_PX = 8;

/** How close to the edge of what scrolls a dragged handle starts scrolling it. */
const AUTO_SCROLL_EDGE_PX = 40;
/** The most one frame of that scroll moves, reached at the edge itself. */
const AUTO_SCROLL_MAX_PX = 16;

/** Which end of a selection: the handles are named after them. */
export type SelectionEnd = 'start' | 'end';

/** A vertical line at one end of a selection — where the caret would sit, top to bottom. */
export interface CaretLine {
  x: number;
  top: number;
  bottom: number;
}

export interface Caret {
  node: Node;
  offset: number;
}

let segmenter: Intl.Segmenter | null = null;

/**
 * The word around caret position `offset` in `text`, as `[start, end)`, or null when the
 * caret touches none. A caret sits *between* characters, and the one the finger was on can
 * be either side of it — right half of the last letter of a word puts the caret after it —
 * so the character after the caret is tried first and the one before it second.
 *
 * `Intl.Segmenter` is what makes this work for text with no spaces to split on (Chinese,
 * Japanese) and for Hangul, where a space-separated run is one word. Without it there is
 * no word to give, and a long-press selects nothing.
 */
export function wordBounds(text: string, offset: number): [number, number] | null {
  if (typeof Intl === 'undefined' || !Intl.Segmenter) return null;
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' });
  const segments = segmenter.segment(text);
  for (const at of [offset, offset - 1]) {
    if (at < 0 || at >= text.length) continue;
    const seg = segments.containing(at);
    if (seg?.isWordLike) return [seg.index, seg.index + seg.segment.length];
  }
  return null;
}

/** Where selecting is not ours: fields keep the native selection, controls are pressed. */
export const NOT_SELECTABLE =
  'input, textarea, select, button, [contenteditable]:not([contenteditable="false"]), [data-no-select]';

type CaretDocument = Document & {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/**
 * The caret position under a point. The hit test ignores `user-select: none` — checked
 * against Chrome 151, it lands on the letter under the point either way — so the content
 * can stay unselectable while it is probed.
 */
export function caretAt(x: number, y: number): Caret | null {
  const doc = document as CaretDocument;
  if (doc.caretPositionFromPoint) {
    const pos = doc.caretPositionFromPoint(x, y);
    return pos ? { node: pos.offsetNode, offset: pos.offset } : null;
  }
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/**
 * The caret under a point, if it sits in text a selection may hold: not a field's, which
 * keeps the native one, and not outside `within` when the caller has one content box in a
 * larger document. An app frame selects from its whole document and passes none.
 */
export function textCaretAt(x: number, y: number, within?: Node): Caret | null {
  const caret = caretAt(x, y);
  if (!caret || caret.node.nodeType !== 3 /* TEXT_NODE */) return null;
  if (within && !within.contains(caret.node)) return null;
  const parent = caret.node.parentElement;
  return !parent || parent.closest(NOT_SELECTABLE) ? null : caret;
}

/** The word under a point, as a range, or null over anything but a word. */
export function wordRangeAt(x: number, y: number, within?: Node): Range | null {
  const caret = textCaretAt(x, y, within);
  if (!caret) return null;
  const bounds = wordBounds(caret.node.textContent ?? '', caret.offset);
  if (!bounds) return null;
  const range = document.createRange();
  range.setStart(caret.node, bounds[0]);
  range.setEnd(caret.node, bounds[1]);
  return range;
}

function shown(node: Text): boolean {
  const el = node.parentElement;
  if (!el || el.closest(`script, style, noscript, template, ${NOT_SELECTABLE}`)) return false;
  return typeof el.checkVisibility !== 'function' || el.checkVisibility();
}

/**
 * The menu's "Select all": from the first piece of text inside `within` that shows to the
 * last. Not `selectNodeContents`, whose ends sit on the element either side of the text
 * and so give the handles no line to hang from. Null when there is no text at all.
 */
export function rangeAll(within: Node): Range | null {
  const walker = document.createTreeWalker(within, 4 /* SHOW_TEXT */, null);
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (/\S/.test((n as Text).data)) nodes.push(n as Text);
  }
  const first = nodes.find(shown);
  let last: Text | undefined;
  for (let i = nodes.length - 1; i >= 0 && !last; i--) if (shown(nodes[i])) last = nodes[i];
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first, 0);
  range.setEnd(last, last.data.length);
  return range;
}

/** The range from one caret to another, whichever comes first; null if they meet. */
export function spanBetween(a: Caret, b: Caret): Range | null {
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  // An end before the start collapses the range onto it: then the two are the other way round.
  range.setEnd(b.node, b.offset);
  if (range.collapsed) {
    range.setStart(b.node, b.offset);
    range.setEnd(a.node, a.offset);
  }
  return range.collapsed ? null : range;
}

/**
 * The caret line at one end of a range. A collapsed range measures as the caret itself;
 * one that measures nothing — its end is on an element, not in text — falls back to the
 * edge of the first or last box the range covers.
 */
export function caretLine(range: Range, end: SelectionEnd): CaretLine {
  const atStart = end === 'start';
  const caret = range.cloneRange();
  caret.collapse(atStart);
  const box = caret.getBoundingClientRect();
  if (box.height) return { x: box.left, top: box.top, bottom: box.bottom };
  const rects = range.getClientRects();
  const edge = rects.length ? rects[atStart ? 0 : rects.length - 1] : range.getBoundingClientRect();
  return { x: atStart ? edge.left : edge.right, top: edge.top, bottom: edge.bottom };
}

/** How far to scroll this frame for a finger at `y` over a scroller spanning `top`–`bottom`. */
export function autoScrollStep(y: number, top: number, bottom: number): number {
  const edge = AUTO_SCROLL_EDGE_PX;
  if (y < top + edge) {
    return -Math.ceil(AUTO_SCROLL_MAX_PX * Math.min(1, (top + edge - y) / edge));
  }
  if (y > bottom - edge) {
    return Math.ceil(AUTO_SCROLL_MAX_PX * Math.min(1, (y - bottom + edge) / edge));
  }
  return 0;
}

/**
 * What scrolls the text at `node`: the nearest scroller below `within`, or null when only
 * `within` itself does.
 */
export function scrollerBelow(node: Node, within: Node): Element | null {
  for (
    let el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    el && el !== within && el !== el.ownerDocument.documentElement;
    el = el.parentElement
  ) {
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    const { overflowY } = getComputedStyle(el);
    if (overflowY === 'auto' || overflowY === 'scroll') return el;
  }
  return null;
}
