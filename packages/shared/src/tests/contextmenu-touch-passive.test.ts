/**
 * The in-app touch relay never makes a scroll wait for the app's main thread.
 *
 * A non-passive touchmove listener on `window` makes the browser hold every touch scroll
 * in the frame until that frame's main thread has run it. Every isolated app shares one
 * origin, so every app iframe in a tab shares one main thread. With the relay's listener
 * non-passive, one app busy for ten seconds froze touch scrolling in all of them for ten
 * seconds, and tapping did not help. Measured over CDP: a sibling frame busy-looping froze
 * the scroll with the non-passive listener, and did not with a passive one.
 *
 * What is asked is how the shipped script registers: happy-dom has no compositor, so no
 * scroll there can ever be blocked on a listener.
 */
import { describe, it, expect } from 'bun:test';
import { IFRAME_CONTEXTMENU_SCRIPT } from '../injected-scripts.generated.js';

interface Registration {
  type: string;
  options: boolean | AddEventListenerOptions | undefined;
}

/** Everything the script registers and styles on a touch screen. */
function installOnTouchScreen() {
  const onWindow: Registration[] = [];
  const onDocument: Registration[] = [];
  const recorder = (into: Registration[]) => (type: string, _fn: unknown, options: any) =>
    void into.push({ type, options });
  const styles: { textContent?: string }[] = [];
  const window = {
    parent: { postMessage: () => {} },
    matchMedia: () => ({ matches: true }),
    addEventListener: recorder(onWindow),
  };
  const document = {
    addEventListener: recorder(onDocument),
    createElement: () => ({}),
    head: { appendChild: (el: { textContent?: string }) => void styles.push(el) },
  };
  new Function('window', 'document', IFRAME_CONTEXTMENU_SCRIPT)(window, document);
  return { onWindow, onDocument, css: styles.map((s) => s.textContent).join('') };
}

describe('contextmenu script: touch relay', () => {
  it('registers no touch listener that can block scrolling', () => {
    const { onWindow, onDocument } = installOnTouchScreen();
    for (const { options } of [...onWindow, ...onDocument]) {
      expect(typeof options === 'object' && options.passive === false).toBe(false);
    }
    // Left unsaid, passive is up to the browser; the two that sit in a scroll's way say it.
    const blocking = [...onWindow, ...onDocument].filter(
      ({ type }) => type === 'touchstart' || type === 'touchmove',
    );
    expect(blocking.map(({ type }) => type).sort()).toEqual(['touchmove', 'touchstart']);
    for (const { options } of blocking) expect(options).toMatchObject({ passive: true });
  });

  it('keeps the touchmove relay on window, passive and in the bubble phase', () => {
    const { onWindow } = installOnTouchScreen();
    expect(onWindow.find(({ type }) => type === 'touchmove')?.options).toEqual({ passive: true });
  });

  it('keeps an overscroll from chaining out of the frame into the shell', () => {
    expect(installOnTouchScreen().css).toContain('overscroll-behavior:none');
  });
});
