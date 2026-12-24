/**
 * A pointer-locked app keeps its window when Ctrl+W reaches it.
 *
 * A game holds W down to walk forward, so Ctrl+W there is a chord the player never
 * meant to type — and the escape hatch the shell offers other apps is closed to it:
 * `keybindingsClaimKey` only backs off for an app that *declares* a `w` combo, while
 * held-key movement is sampled through `createKeyState` and is never a command.
 * `ctrl+w` itself is reserved, so the app cannot declare its way out either.
 *
 * The order is the whole fix. `preventDefault()` must still run — unclaimed, Chrome
 * takes Ctrl+W and closes the YAAR browser window, which is a far worse outcome than
 * a dead shortcut — and only the *forward* to the shell is withheld. Folding the
 * pointer-lock test into the `dominated` check would read as the same behaviour and
 * silently restore that bug, so this asserts the guard sits below preventDefault.
 *
 * Run over a stub window: happy-dom has no pointer lock to drive it with.
 */
import { describe, it, expect } from 'bun:test';
import { IFRAME_CONTEXTMENU_SCRIPT } from '../injected-scripts.generated.js';

type Handler = (e: Record<string, unknown>) => void;

/** Press a key inside the frame, and list what the script did about it, in order. */
function press(key: string, mods: Record<string, boolean>, locked: boolean): string[] {
  const did: string[] = [];
  const keydown: Handler[] = [];
  const window: Record<string, unknown> = {
    parent: { postMessage: () => did.push('told the parent') },
    top: { postMessage: () => did.push('forwarded') },
    addEventListener: (type: string, fn: Handler) => void (type === 'keydown' && keydown.push(fn)),
  };
  const document = { addEventListener: () => {}, pointerLockElement: locked ? {} : null };
  new Function('window', 'document', IFRAME_CONTEXTMENU_SCRIPT)(window, document);
  const event = {
    key,
    ...mods,
    preventDefault: () => did.push('prevented'),
    stopImmediatePropagation: () => did.push('stopped'),
  };
  // The first of the two is the reserved-shortcut listener; stopped, the event ends there.
  keydown[0](event);
  return did;
}

describe('contextmenu script: Ctrl+W under pointer lock', () => {
  it('withholds the close forward while an element holds the lock', () => {
    expect(press('w', { ctrlKey: true }, true)).not.toContain('forwarded');
    expect(press('w', { ctrlKey: true }, false)).toContain('forwarded');
  });

  it('still claims the key from Chrome before withholding it', () => {
    expect(press('w', { ctrlKey: true }, true)).toEqual(['prevented', 'stopped']);
    expect(press('w', { ctrlKey: true }, false)).toEqual(['prevented', 'stopped', 'forwarded']);
  });

  it('leaves Shift+Tab and Ctrl+1-9 reachable, so the lock is escapable', () => {
    expect(press('Tab', { shiftKey: true }, true)).toContain('forwarded');
    expect(press('1', { ctrlKey: true }, true)).toContain('forwarded');
    expect(press('9', { ctrlKey: true }, true)).toContain('forwarded');
  });
});
