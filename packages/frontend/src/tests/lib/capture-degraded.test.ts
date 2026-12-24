/**
 * A capture that succeeds while omitting content has to say so.
 *
 * The composite screenshot is a reconstruction, and when it fails the script can
 * still rescue pixels by returning the largest `<canvas>` alone. That rescue used
 * to go out as an ordinary success with the failure reason dropped on the floor —
 * so a screenshot taken to check a region came back showing one canvas, none of
 * the surrounding DOM, and nothing marking it as partial. An agent looking at the
 * empty region concluded the app had rendered nothing there.
 *
 * Both halves of the contract are pinned here, on the module the injected script is
 * bundled from:
 *   - a rescued image goes out labelled, never bare
 *   - a rescue that finds no pixels goes out as the failure it is
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { IFRAME_CAPTURE_HELPER_SCRIPT } from '@yaar/shared';
import {
  countVisibleFrames,
  framesNote,
  respond,
  respondWithFallback,
} from '@yaar/shared/iframe-scripts/capture';

interface Posted {
  imageData: string | null;
  reason?: string;
  degraded?: string[];
}

/** What the script posted to its parent window, which in this document is itself. */
let posted: Posted[];
let restore: () => void;

beforeEach(() => {
  posted = [];
  const spy = spyOn(window.parent, 'postMessage').mockImplementation(((msg: Posted) => {
    posted.push(msg);
  }) as typeof window.postMessage);
  restore = () => spy.mockRestore();
});

afterEach(() => {
  restore();
  document.body.innerHTML = '';
});

/** The canvas the rescue finds: the largest in the document, holding these pixels. */
function canvasHolding(pixels: string): void {
  const canvas = document.createElement('canvas');
  canvas.width = 10;
  canvas.height = 10;
  canvas.toDataURL = () => pixels;
  document.body.append(canvas);
}

describe('capture response — degraded successes', () => {
  it('attaches degraded notes to a success', () => {
    respond('req-1', 'data:image/webp;base64,AAA', undefined, ['2 <canvas> came back blank']);
    expect(posted[0]?.imageData).toBe('data:image/webp;base64,AAA');
    expect(posted[0]?.reason).toBeUndefined();
    expect(posted[0]?.degraded).toEqual(['2 <canvas> came back blank']);
  });

  it('leaves an unqualified success unchanged', () => {
    respond('req-2', 'data:image/webp;base64,AAA', undefined, []);
    expect(posted[0]?.degraded).toBeUndefined();
    expect(posted[0]?.reason).toBeUndefined();
  });

  it('never attaches degraded notes to a failure — a null carries a reason instead', () => {
    respond('req-3', null, 'taint', ['something']);
    expect(posted[0]?.imageData).toBeNull();
    expect(posted[0]?.reason).toBe('taint');
    expect(posted[0]?.degraded).toBeUndefined();
  });
});

describe('capture response — largest-canvas rescue', () => {
  it('labels a rescued image with the failure it is standing in for', () => {
    canvasHolding('data:image/png;base64,ZZZ');
    respondWithFallback('req-4', 'img-load-error', []);

    // The pixels arrive — this is still a success, not an error.
    expect(posted[0]?.imageData).toBe('data:image/png;base64,ZZZ');
    // ...but never bare: the label is what stops the missing DOM from reading as
    // an app that drew nothing.
    const notes = posted[0]?.degraded ?? [];
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('fallback:largest-canvas');
    expect(notes[0]).toContain('img-load-error');
  });

  it('keeps the notes the composite had already accumulated', () => {
    canvasHolding('data:image/png;base64,ZZZ');
    respondWithFallback('req-5', 'serialize-error', ['3 <img> element(s) could not be inlined']);

    const notes = posted[0]?.degraded ?? [];
    expect(notes).toHaveLength(2);
    expect(notes[0]).toContain('could not be inlined');
    expect(notes[1]).toContain('fallback:largest-canvas');
  });

  it('reports the original failure when the rescue finds no pixels', () => {
    respondWithFallback('req-6', 'taint', ['a note nobody will read']);

    // No image means the reason is the answer, and it must be the *composite's*
    // reason — the fallback's own emptiness is not the diagnosis.
    expect(posted[0]?.imageData).toBeNull();
    expect(posted[0]?.reason).toBe('taint');
    expect(posted[0]?.degraded).toBeUndefined();
  });
});

/**
 * A child frame never makes it into the composite: an SVG-as-image renders no nested
 * browsing context. An app hosting a sandboxed user-content iframe came back as a blank
 * window with nothing saying why (GitHub issue #182), so a visible frame is now a
 * degraded note of its own.
 */
describe('capture — nested frames', () => {
  /** happy-dom runs no layout, so each element gets the box a browser would give it. */
  function sized<T extends Element>(el: T, w: number, h: number): T {
    el.getBoundingClientRect = () => ({ width: w, height: h }) as DOMRect;
    return el;
  }

  it('counts every visible frame-like element', () => {
    const root = document.createElement('div');
    root.append(
      sized(document.createElement('iframe'), 600, 400),
      sized(document.createElement('embed'), 100, 100),
      sized(document.createElement('object'), 50, 50),
    );
    expect(countVisibleFrames(root)).toBe(3);
  });

  it('skips frames that leave no hole in the picture', () => {
    const root = document.createElement('div');
    const hiddenByStyle = sized(document.createElement('iframe'), 600, 400);
    hiddenByStyle.style.display = 'none';
    const invisible = sized(document.createElement('iframe'), 600, 400);
    invisible.style.visibility = 'hidden';
    const zeroSize = sized(document.createElement('iframe'), 0, 0);
    root.append(hiddenByStyle, invisible, zeroSize);
    document.body.append(root);
    try {
      expect(countVisibleFrames(root)).toBe(0);
    } finally {
      root.remove();
    }
  });

  it('reports zero for a document with no frames', () => {
    const root = document.createElement('div');
    root.append(sized(document.createElement('img'), 100, 100));
    expect(countVisibleFrames(root)).toBe(0);
  });

  it('names the count and the way out', () => {
    const note = framesNote(2);
    expect(note).toContain('2 nested frame(s)');
    expect(note).toContain('defineApp({ onCapture })');
  });

  it('is wired into the default capture, counted on the live document', () => {
    // The shipped bundle: a run of defaultCapture needs layout and an image decoder.
    expect(IFRAME_CAPTURE_HELPER_SCRIPT).toContain('countVisibleFrames(docEl)');
    expect(IFRAME_CAPTURE_HELPER_SCRIPT).toContain('notes.push(framesNote(framesMissing))');
  });
});
