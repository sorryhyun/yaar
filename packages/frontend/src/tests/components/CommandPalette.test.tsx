import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import { useDesktopStore } from '@/store';

// Stub the connection module — must be before importing CommandPalette
mock.module('@/hooks/useAgentConnection', () => ({
  useIsConnected: () => true,
  sendMessage: mock(() => {}),
  sendWindowMessage: mock(() => {}),
  interrupt: mock(() => {}),
  reset: mock(() => {}),
}));

const { CommandPalette } = await import('@/components/command-palette/CommandPalette');

describe('CommandPalette', () => {
  beforeEach(() => {
    useDesktopStore.setState({
      activeAgents: {},
      hasDrawing: false,
      windows: {},
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders the reset button', () => {
    render(<CommandPalette />);
    expect(screen.getByTitle('Reset windows and context')).toBeInTheDocument();
  });

  // Issue #117: on a phone the reset moved to the pull-down shade and the pen took its
  // slot. The desktop palette keeps both, in their old order.
  it('keeps the reset ahead of the pen on a desktop', () => {
    render(<CommandPalette />);
    const reset = screen.getByTitle('Reset windows and context');
    const pen = screen.getByTitle('Draw on screen');
    expect(reset.compareDocumentPosition(pen) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('puts the pen where the reset was on a phone, and no reset', () => {
    useDesktopStore.setState({ formFactor: 'mobile' });
    try {
      const { container } = render(<CommandPalette />);
      expect(screen.queryByTitle('Reset windows and context')).not.toBeInTheDocument();
      const pen = screen.getByTitle('Draw on screen');
      const closeAll = screen.getByTitle('Close all windows');
      expect(pen.compareDocumentPosition(closeAll) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(container.querySelectorAll('[title="Draw on screen"]').length).toBe(1);
    } finally {
      useDesktopStore.setState({ formFactor: 'desktop' });
    }
  });

  it('renders the input field', () => {
    render(<CommandPalette />);
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });
});

/**
 * Voice input: the mic is offered only where a model can hear it (Codex, every agent on
 * gpt-6.3-astra) and only in a browser that can record. A recording alone is a sendable message.
 */
describe('CommandPalette voice input', () => {
  const g = globalThis as unknown as {
    isSecureContext?: boolean;
    MediaRecorder?: unknown;
  };
  let saved: { secure?: boolean; recorder?: unknown; devices?: PropertyDescriptor };

  function allowRecording(): void {
    g.isSecureContext = true;
    g.MediaRecorder = class {
      static isTypeSupported() {
        return true;
      }
    };
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: async () => ({}) },
      configurable: true,
    });
  }

  beforeEach(() => {
    saved = {
      secure: g.isSecureContext,
      recorder: g.MediaRecorder,
      devices: Object.getOwnPropertyDescriptor(navigator, 'mediaDevices'),
    };
    useDesktopStore.setState({
      activeAgents: {},
      hasDrawing: false,
      windows: {},
      attachedImages: [],
      attachedAudio: [],
    });
  });

  afterEach(() => {
    cleanup();
    g.isSecureContext = saved.secure;
    g.MediaRecorder = saved.recorder;
    if (saved.devices) Object.defineProperty(navigator, 'mediaDevices', saved.devices);
    else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
    useDesktopStore.setState({ providerType: null, attachedAudio: [] });
  });

  it('offers the mic under Codex in a browser that can record', () => {
    allowRecording();
    useDesktopStore.setState({ providerType: 'codex' });
    render(<CommandPalette />);
    expect(screen.getByTitle('Record voice message')).toBeInTheDocument();
  });

  it('offers no mic under Claude, which cannot hear audio', () => {
    allowRecording();
    useDesktopStore.setState({ providerType: 'claude' });
    render(<CommandPalette />);
    expect(screen.queryByTitle('Record voice message')).not.toBeInTheDocument();
  });

  it('offers no mic where the browser cannot record', () => {
    g.MediaRecorder = undefined;
    useDesktopStore.setState({ providerType: 'codex' });
    render(<CommandPalette />);
    expect(screen.queryByTitle('Record voice message')).not.toBeInTheDocument();
  });

  it('lets a recording alone be sent, and lists it with a remove button', () => {
    useDesktopStore.setState({ attachedAudio: ['data:audio/webm;base64,GkXf'] });
    render(<CommandPalette />);
    expect(screen.getByRole('button', { name: 'Send' })).not.toBeDisabled();
    fireEvent.click(screen.getByTitle('Remove recording'));
    expect(useDesktopStore.getState().attachedAudio).toEqual([]);
  });
});

/**
 * The phone bottom sheet, which is a keyboard request as much as it is a panel: the
 * whole point of the pull-up is to get at the input, so anything that makes the keyboard
 * arrive a beat later undoes most of the gesture.
 */
describe('CommandPalette bottom sheet', () => {
  beforeEach(() => {
    useDesktopStore.setState({
      formFactor: 'mobile',
      paletteSheetOpen: false,
      notificationShadeOpen: false,
      activeAgents: {},
      hasDrawing: false,
      windows: {},
    });
  });

  afterEach(() => {
    cleanup();
    useDesktopStore.setState({ formFactor: 'desktop', paletteSheetOpen: false });
  });

  /** happy-dom has no TouchEvent; the handlers only read the two touch lists. */
  function touch(target: EventTarget, type: string, x: number, y: number) {
    const DomEvent = document.defaultView!.Event;
    const event = new DomEvent(type, { bubbles: true, cancelable: true });
    const list = [{ clientX: x, clientY: y, identifier: 0 }];
    Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : list });
    Object.defineProperty(event, 'changedTouches', { value: list });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }

  const handle = () => screen.getByLabelText('Open the input field');

  // Both rows moved into the pull-down shade: two strips of chips stacked on a sheet
  // that is collapsed most of the time were spending a small screen on chrome that is
  // only wanted between one thing and the next.
  it('leaves the monitor and window rows to the shade', () => {
    useDesktopStore.setState({
      paletteSheetOpen: true,
      windows: {
        w1: {
          id: 'w1',
          title: 'Notes',
          monitorId: '0',
          bounds: { x: 0, y: 0, w: 400, h: 300 },
          content: { renderer: 'markdown', data: '' },
          minimized: false,
          maximized: false,
        },
      } as never,
      activeMonitorId: '0',
    });
    render(<CommandPalette />);
    expect(screen.queryByTitle('Create new monitor')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Notes')).not.toBeInTheDocument();
  });

  // Issue #122: the sheet used to go up on touchmove, and the effect that focuses the
  // input on `paletteSheetOpen` put the keyboard up with it, on the first short nudge.
  it('follows the finger up, and opens only when it lifts far enough', () => {
    const { container } = render(<CommandPalette />);
    const textarea = screen.getByRole('textbox');
    const sheet = container.querySelector<HTMLElement>('[data-gesture-layer="palette-pull"]')!;
    touch(handle(), 'touchstart', 200, 600);
    touch(handle(), 'touchmove', 200, 500);
    expect(sheet.style.getPropertyValue('--palette-pull')).toBe('100px');
    expect(document.documentElement.getAttribute('data-palette-pull')).toBe('dragging');
    expect(useDesktopStore.getState().paletteSheetOpen).toBe(false);
    expect(document.activeElement).not.toBe(textarea);

    touch(handle(), 'touchend', 200, 500);
    expect(useDesktopStore.getState().paletteSheetOpen).toBe(true);
    expect(document.activeElement).toBe(textarea);
    expect(document.documentElement.getAttribute('data-palette-pull')).toBeNull();
    expect(sheet.style.getPropertyValue('--palette-pull')).toBe('');
  });

  it('lets a short pull on the handle fall back, and swallows the click after it', () => {
    render(<CommandPalette />);
    touch(handle(), 'touchstart', 200, 600);
    touch(handle(), 'touchmove', 200, 575);
    // The browser's click after a drag would otherwise reach the tap handler and open it.
    const end = touch(handle(), 'touchend', 200, 575);
    expect(end.defaultPrevented).toBe(true);
    expect(useDesktopStore.getState().paletteSheetOpen).toBe(false);
    expect(document.documentElement.getAttribute('data-palette-pull')).toBeNull();
  });

  it('asks for the keyboard from inside the gesture, not from an effect afterwards', () => {
    render(<CommandPalette />);
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;

    // A phone opens its keyboard only for a focus() that a user gesture is still
    // activating. There is no way to observe that policy here, but there is a way to
    // observe the ordering it needs: the handler focuses *before* it reports the sheet
    // open, so a focus that sees `paletteSheetOpen` already true came from the effect.
    const sheetWasOpen: boolean[] = [];
    const realFocus = textarea.focus.bind(textarea);
    textarea.focus = ((options?: FocusOptions) => {
      sheetWasOpen.push(useDesktopStore.getState().paletteSheetOpen);
      realFocus(options);
    }) as typeof textarea.focus;

    touch(handle(), 'touchstart', 200, 600);
    touch(handle(), 'touchend', 200, 520);

    expect(sheetWasOpen[0]).toBe(false);
    expect(document.activeElement).toBe(textarea);
  });

  it('a tap does the same thing as a pull', () => {
    render(<CommandPalette />);
    fireEvent.click(handle());
    expect(useDesktopStore.getState().paletteSheetOpen).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('textbox'));
  });

  // The shade's bargain: the screen behind a raised sheet dims, and a tap there is the
  // backdrop's — it puts the sheet away rather than also pressing the card underneath.
  it('puts a backdrop behind the raised sheet that closes it on a tap', () => {
    const { container } = render(<CommandPalette />);
    const backdrop = () => container.querySelector('[data-palette-backdrop]');
    expect(backdrop()).toBeNull();

    act(() => useDesktopStore.setState({ paletteSheetOpen: true }));
    expect(backdrop()).not.toBeNull();

    fireEvent.click(backdrop()!);
    expect(useDesktopStore.getState().paletteSheetOpen).toBe(false);
    expect(backdrop()).toBeNull();
  });

  it('pulling back down puts it away and takes the keyboard with it', () => {
    useDesktopStore.setState({ paletteSheetOpen: true });
    render(<CommandPalette />);
    const open = screen.getByLabelText('Close the input field');
    touch(open, 'touchstart', 200, 500);
    touch(open, 'touchend', 200, 600);
    expect(useDesktopStore.getState().paletteSheetOpen).toBe(false);
    expect(document.activeElement).not.toBe(screen.getByRole('textbox'));
  });
});
