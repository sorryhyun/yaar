/**
 * What an app frame's touch relay asks of a drag beyond what the desktop does.
 *
 * `panBlockFrom` and `freePullsFrom` (`@yaar/shared/dom`) are one rule for both documents;
 * the desktop's use of them is covered by PhoneGestures.test.tsx. These are the two
 * answers only the relay supplies: an axis kept by `touch-action`, and a document that
 * itself scrolls.
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { PAN_FREE, freePullsFrom, panBlockFrom } from '@yaar/shared/dom';

/** happy-dom runs no layout, so a scroller gets the box a browser would give it. */
function scrollerAt(top: number): Element {
  const box = { scrollTop: top, scrollHeight: 1000, clientHeight: 400 };
  return Object.defineProperties(
    document.createElement('div'),
    Object.fromEntries(Object.entries(box).map(([k, value]) => [k, { value }])),
  );
}

describe('a touch drag inside an app frame', () => {
  let target: HTMLElement;

  beforeEach(() => {
    document.body.innerHTML = '<section><p>text</p></section>';
    target = document.querySelector('p')!;
  });

  it('is free where nothing scrolls and nothing keeps it', () => {
    expect(panBlockFrom(target)).toEqual(PAN_FREE);
    expect(freePullsFrom(target)).toEqual({ down: true, up: true });
  });

  it('belongs to an ancestor that keeps the axis, on that axis only', () => {
    const asked: string[] = [];
    const keepsY = (_style: CSSStyleDeclaration, axis: string) => {
      asked.push(axis);
      return axis === 'pan-y';
    };
    expect(panBlockFrom(target, keepsY)).toEqual(PAN_FREE);
    expect(freePullsFrom(target, { keepsAxis: keepsY })).toEqual({ down: false, up: false });
    expect(new Set(asked)).toEqual(new Set(['pan-x', 'pan-y']));
  });

  it('belongs to the document while it still has somewhere to scroll', () => {
    const from = (top: number) => freePullsFrom(target, { documentScroller: scrollerAt(top) });
    expect(from(0)).toEqual({ down: true, up: false });
    expect(from(300)).toEqual({ down: false, up: false });
    expect(from(600)).toEqual({ down: false, up: true });
  });
});
