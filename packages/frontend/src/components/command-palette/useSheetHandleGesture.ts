import { useCallback, useRef, type TouchEvent } from 'react';
import { useDesktopStore } from '@/store';
import { dragAxis, swipeDirection } from '@/lib/gestures';
import {
  cancelPaletteRaise,
  finishPaletteRaise,
  openPaletteSheetWithKeyboard,
  trackPaletteRaise,
} from '@/lib/palette-sheet';

/**
 * Pull-up / pull-down on the phone sheet's handle. The handle is the bottom edge of the
 * screen when the sheet is down and the top edge of the sheet when it is up, so one element
 * carries both directions and neither needs an overlay over the app.
 *
 * The pull-up is a request for the keyboard as much as for the panel. The sheet follows
 * the finger up, as the shade follows it down, and only on touchend does it either open —
 * keyboard included, because that is the last moment a phone will still open one — or
 * fall back; see `lib/palette-sheet`. The push down just decides. A pull up from anywhere
 * else on the screen raises it too (`PhoneGestures`): the bottom edge is also the system's,
 * and a pull that starts there keeps bringing up the phone's own navigation bar.
 */
export function useSheetHandleGesture() {
  const setPaletteSheetOpen = useDesktopStore((state) => state.setPaletteSheetOpen);
  const dragRef = useRef<{
    x: number;
    y: number;
    at: number;
    axis: 'x' | 'y' | null;
    /** Down when the touch landed, so an upward drag is a pull on the collapsed sheet. */
    raising: boolean;
  } | null>(null);

  const onTouchStart = useCallback((e: TouchEvent) => {
    const touch = e.touches[0];
    dragRef.current = touch
      ? {
          x: touch.clientX,
          y: touch.clientY,
          at: performance.now(),
          axis: null,
          raising: !useDesktopStore.getState().paletteSheetOpen,
        }
      : null;
  }, []);

  const onTouchMove = useCallback((e: TouchEvent) => {
    const drag = dragRef.current;
    const touch = e.touches[0];
    if (!drag?.raising || !touch) return;
    const dy = touch.clientY - drag.y;
    drag.axis ??= dragAxis(touch.clientX - drag.x, dy);
    // The sheet moves and nothing else: no store change until the lift, so nothing can
    // focus the textarea — and raise the keyboard — while the finger is still deciding.
    if (drag.axis === 'y') trackPaletteRaise(-dy);
  }, []);

  const onTouchEnd = useCallback(
    (e: TouchEvent) => {
      const drag = dragRef.current;
      dragRef.current = null;
      const touch = e.changedTouches[0];
      if (!drag || !touch) return;
      const dx = touch.clientX - drag.x;
      const dy = touch.clientY - drag.y;
      if (drag.raising && drag.axis === 'y') {
        // The drag has already decided, either way. Without this the browser follows it
        // with a click, which the tap handler would read as a request to open.
        e.preventDefault();
        finishPaletteRaise(-dy, performance.now() - drag.at);
        return;
      }
      if (drag.axis === 'x') return;
      // A flick the browser coalesced into a start and an end — nothing to have followed —
      // or a push down on the raised sheet.
      const direction = swipeDirection(dx, dy);
      if (direction !== 'up' && direction !== 'down') return;
      e.preventDefault();
      if (direction === 'up') openPaletteSheetWithKeyboard();
      else setPaletteSheetOpen(false);
    },
    [setPaletteSheetOpen],
  );

  const onTouchCancel = useCallback(() => {
    if (dragRef.current?.raising) cancelPaletteRaise();
    dragRef.current = null;
  }, []);

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel };
}
