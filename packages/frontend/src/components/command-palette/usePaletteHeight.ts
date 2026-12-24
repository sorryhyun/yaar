import { useEffect, type RefObject } from 'react';

/**
 * Publish how much of the bottom of the screen the palette occupies, so a phone's
 * full-screen window cards can stop exactly above it — the palette grows with an
 * expanded textarea, attachments, and a status line.
 */
export function usePaletteHeight(
  containerRef: RefObject<HTMLElement | null>,
  handleRef: RefObject<HTMLElement | null>,
  collapsed: boolean,
): void {
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const root = document.documentElement.style;
    const publish = () => {
      // Collapsed, the sheet is translated off the bottom of the screen and the handle
      // is all that is left, so the handle's own height is what a card stops above.
      // Measuring the container would read a rect mid-transition and hand the cards a
      // height that is about to be wrong.
      const handle = handleRef.current;
      const h =
        collapsed && handle
          ? handle.getBoundingClientRect().height
          : Math.max(0, globalThis.innerHeight - el.getBoundingClientRect().top);
      root.setProperty('--palette-h', `${h}px`);
    };
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(el);
    globalThis.addEventListener('resize', publish);
    return () => {
      observer.disconnect();
      globalThis.removeEventListener('resize', publish);
      root.removeProperty('--palette-h');
    };
  }, [containerRef, handleRef, collapsed]);
}
