/**
 * Text selection for app frames on a phone (#123).
 *
 * The frame half of the shell's own text selection (the frontend's `lib/textSelection.ts`
 * and `PhoneTextSelection.tsx`). A native selection on a phone brings up Chrome's toolbar,
 * which no page can change, so while the desktop says the form factor is `mobile` (the
 * device SDK's `data-form-factor`) app content is `user-select: none` — fields excepted,
 * for the IME — and this script selects instead: a finger held still on a word selects
 * it, painted with `::highlight(yaar-selection)`.
 *
 * The frame keeps only the `Range`. Everything drawn on top of it — the two handles and
 * the Copy / Select all / Ask AI menu — is the desktop's, the same components it uses for
 * windows it renders itself, so the frame reports where the range is (`yaar:text-selection`)
 * and the desktop answers with what to do to it (`yaar:text-selection-command`): clear it,
 * select all, or move one end to where a handle is being dragged. Copy happens in the
 * desktop with the text it was sent, because the tap on Copy is the desktop's user
 * activation, not the frame's.
 *
 * A long-press claims its touch: `window.__yaarTouchClaimed` is what the contextmenu
 * script's touch relay checks before handing a drag to the desktop as a monitor pan or a
 * shade pull. Unlike the desktop, the frame cannot also stop the page scrolling under a
 * claimed finger that moves on — that takes a non-passive `touchmove`, which every
 * isolated app would then wait on (see contextmenu.ts) — so a finger that selects and
 * then slides scrolls the app, and the selection rides along with it.
 */
import { APP_MSG } from '../app-protocol.js';
import { PALETTE_DARK } from '../design/tokens.js';
import {
  LONG_PRESS_MS,
  LONG_PRESS_SLOP_PX,
  NOT_SELECTABLE,
  SELECTION_HIGHLIGHT,
  autoScrollStep,
  caretLine,
  rangeAll,
  scrollerBelow,
  spanBetween,
  textCaretAt,
  wordRangeAt,
  type Caret,
  type CaretLine,
} from '../dom/index.js';
import { installOnce } from './install-once.js';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** What the desktop draws from, in frame client coordinates (`APP_MSG.textSelection`). */
interface SelectionReport {
  start: CaretLine;
  end: CaretLine;
  bounds: Rect;
  clip?: Rect;
  text?: string;
}

/** A handle being dragged: the end that stays put, and where the finger has the other. */
interface EndDrag {
  anchor: Caret;
  scroller: Element | null;
  x: number;
  y: number;
  frame: number;
}

function onPhone(): boolean {
  const root = document.documentElement;
  return !!root && root.getAttribute('data-form-factor') === 'mobile';
}

function post(selection: SelectionReport | null): void {
  window.parent.postMessage({ type: APP_MSG.textSelection, selection }, '*');
}

function claim(on: boolean): void {
  window.__yaarTouchClaimed = on;
}

function rectOf(r: DOMRect): Rect {
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** What scrolls the text at `node`, or null when the document itself does. */
function scrollerOf(node: Node): Element | null {
  return scrollerBelow(node, document.body);
}

export function install(): void {
  if (!installOnce('__yaarTextSelectionInstalled')) return;

  // !important because an app's own `user-select: text` on some element would otherwise
  // bring the native selection, and Chrome's toolbar with it, back for that element.
  const style = document.createElement('style');
  style.textContent =
    'html[data-form-factor="mobile"], html[data-form-factor="mobile"] * {' +
    '-webkit-user-select:none !important;user-select:none !important}' +
    'html[data-form-factor="mobile"] :is(input, textarea, ' +
    '[contenteditable]:not([contenteditable="false"]), ' +
    '[contenteditable]:not([contenteditable="false"]) *) {' +
    '-webkit-user-select:text !important;user-select:text !important}' +
    `::highlight(${SELECTION_HIGHLIGHT}){background-color:` +
    `color-mix(in srgb, var(--yaar-accent, ${PALETTE_DARK.accent}) 35%, transparent);` +
    'color:inherit}';
  (document.head || document.documentElement).appendChild(style);

  let sel: Range | null = null;
  let textSent = false;
  let start: { x: number; y: number } | null = null;
  let moved = false;
  let press: ReturnType<typeof setTimeout> | 0 = 0;
  let drag: EndDrag | null = null;

  function paint() {
    const highlights = typeof CSS !== 'undefined' && CSS.highlights;
    if (!highlights) return;
    if (sel) highlights.set(SELECTION_HIGHLIGHT, new Highlight(sel));
    else highlights.delete(SELECTION_HIGHLIGHT);
  }

  function report() {
    if (sel && !(sel.startContainer.isConnected && sel.endContainer.isConnected)) {
      // The text under it was re-rendered away.
      sel = null;
      paint();
    }
    if (!sel) {
      post(null);
      return;
    }
    const out: SelectionReport = {
      start: caretLine(sel, 'start'),
      end: caretLine(sel, 'end'),
      bounds: rectOf(sel.getBoundingClientRect()),
    };
    // What scrolls the text, so a handle whose end scrolled out of it is not drawn over
    // the app's own header or footer; the frame's edges are the desktop's to add.
    const scroller = scrollerOf(sel.commonAncestorContainer);
    if (scroller) out.clip = rectOf(scroller.getBoundingClientRect());
    if (!textSent) out.text = sel.toString();
    textSent = true;
    post(out);
  }

  function select(range: Range): void {
    sel = range;
    textSent = false;
    paint();
    report();
  }

  let reportQueued = false;
  function reportSoon() {
    if (!sel || reportQueued) return;
    reportQueued = true;
    requestAnimationFrame(() => {
      reportQueued = false;
      if (sel) report();
    });
  }

  function cancelPress() {
    if (press) clearTimeout(press);
    press = 0;
  }

  document.addEventListener(
    'touchstart',
    (e) => {
      claim(false);
      cancelPress();
      moved = false;
      start = null;
      const t = e.touches[0];
      if (!t || e.touches.length > 1 || !onPhone()) return;
      start = { x: t.clientX, y: t.clientY };
      const target = e.target as Element | null;
      if (!target || target.nodeType !== 1 || target.closest(NOT_SELECTABLE)) return;
      const x = t.clientX,
        y = t.clientY;
      press = setTimeout(() => {
        press = 0;
        const range = wordRangeAt(x, y);
        if (!range) return;
        claim(true);
        select(range);
      }, LONG_PRESS_MS);
    },
    { capture: true, passive: true },
  );

  // Passive, like the relay's in contextmenu.ts, and for the same reason.
  document.addEventListener(
    'touchmove',
    (e) => {
      const t = e.touches[0];
      if (!start || !t || moved) return;
      if (
        Math.abs(t.clientX - start.x) > LONG_PRESS_SLOP_PX ||
        Math.abs(t.clientY - start.y) > LONG_PRESS_SLOP_PX
      ) {
        moved = true;
        cancelPress();
      }
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'touchend',
    (e) => {
      cancelPress();
      const tapped = start && !moved;
      start = null;
      if (window.__yaarTouchClaimed) {
        // The browser would follow the lift with a click on whatever held the word.
        if (e.cancelable) e.preventDefault();
        return;
      }
      if (tapped && sel) {
        sel = null;
        paint();
        report();
      }
    },
    true,
  );

  document.addEventListener(
    'touchcancel',
    () => {
      cancelPress();
      start = null;
    },
    true,
  );

  document.addEventListener('scroll', reportSoon, { capture: true, passive: true });
  window.addEventListener('resize', reportSoon);

  // The part of the frame the dragged end can be probed in: what scrolls the text, as
  // much of it as the frame shows.
  function probeBox({ scroller }: EndDrag) {
    const box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      box.left = Math.max(box.left, r.left);
      box.top = Math.max(box.top, r.top);
      box.right = Math.min(box.right, r.right);
      box.bottom = Math.min(box.bottom, r.bottom);
    }
    return box;
  }

  function extend(drag: EndDrag): void {
    const box = probeBox(drag);
    const caret = textCaretAt(
      clamp(drag.x, box.left + 1, box.right - 1),
      clamp(drag.y, box.top + 1, box.bottom - 1),
    );
    if (!caret) return;
    const range = spanBetween(drag.anchor, caret);
    if (range) select(range);
  }

  function autoScroll() {
    if (!drag) return;
    drag.frame = 0;
    const box = probeBox(drag);
    const step = autoScrollStep(drag.y, box.top, box.bottom);
    if (!step) return;
    const scroller = drag.scroller || document.scrollingElement || document.documentElement;
    const before = scroller.scrollTop;
    scroller.scrollTop = before + step;
    if (scroller.scrollTop === before) return;
    extend(drag);
    drag.frame = requestAnimationFrame(autoScroll);
  }

  function endDrag() {
    if (drag && drag.frame) cancelAnimationFrame(drag.frame);
    drag = null;
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== APP_MSG.textSelectionCommand || e.source !== window.parent) return;
    if (d.op === 'clear') {
      // The desktop let go of it already, so nothing is reported back.
      endDrag();
      sel = null;
      paint();
    } else if (d.op === 'selectAll') {
      const all = document.body && rangeAll(document.body);
      if (all) select(all);
    } else if (d.op === 'dragStart' && sel) {
      endDrag();
      const anchor =
        d.end === 'start'
          ? { node: sel.endContainer, offset: sel.endOffset }
          : { node: sel.startContainer, offset: sel.startOffset };
      drag = { anchor: anchor, scroller: scrollerOf(anchor.node), x: 0, y: 0, frame: 0 };
    } else if (d.op === 'drag' && drag) {
      drag.x = Number(d.x) || 0;
      drag.y = Number(d.y) || 0;
      extend(drag);
      if (!drag.frame) drag.frame = requestAnimationFrame(autoScroll);
    } else if (d.op === 'dragEnd') {
      endDrag();
    }
  });
}
