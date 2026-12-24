import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { act, render, screen, cleanup, fireEvent } from '@testing-library/react';
import { useDesktopStore } from '@/store';

const sent: string[] = [];
const sentToWindow: [string, string][] = [];
const interrupt = mock(() => {});

mock.module('@/hooks/useAgentConnection', () => ({
  useIsConnected: () => true,
  sendMessage: (msg: string) => sent.push(msg),
  sendWindowMessage: (windowId: string, msg: string) => sentToWindow.push([windowId, msg]),
  interrupt,
  reset: () => {},
}));

const { CommandPalette } = await import('@/components/command-palette/CommandPalette');

function appWindow(id: string, appId: string, title: string) {
  return {
    id,
    appId,
    title,
    monitorId: '0',
    bounds: { x: 0, y: 0, w: 400, h: 300 },
    content: { renderer: 'markdown', data: '' },
    minimized: false,
    maximized: false,
  };
}

describe('CommandPalette @mention', () => {
  beforeEach(() => {
    sent.length = 0;
    sentToWindow.length = 0;
    interrupt.mockClear();
    useDesktopStore.setState({
      activeAgents: { a1: { id: 'a1', status: 'thinking' } } as never,
      hasDrawing: false,
      windows: {
        w1: appWindow('w1', 'memo', 'Memo'),
        w2: appWindow('w2', 'storage', 'Files'),
      } as never,
    });
  });

  afterEach(() => {
    cleanup();
    useDesktopStore.setState({ activeAgents: {}, windows: {} });
  });

  function type(value: string) {
    const textarea = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value } });
    return textarea;
  }

  const option = (appId: string) =>
    screen.queryByText(`@${appId}`)?.closest('button')?.getAttribute('data-active') ?? null;

  it('moves through the matches with the arrows, wrapping at both ends', () => {
    render(<CommandPalette />);
    const textarea = type('@');
    expect([option('memo'), option('storage')]).toEqual(['true', 'false']);

    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect([option('memo'), option('storage')]).toEqual(['false', 'true']);
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect([option('memo'), option('storage')]).toEqual(['true', 'false']);
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect([option('memo'), option('storage')]).toEqual(['false', 'true']);
  });

  it('stays on a match when the selected app closes under the open dropdown', () => {
    render(<CommandPalette />);
    const textarea = type('@');
    fireEvent.keyDown(textarea, { key: 'ArrowDown' });
    expect(option('storage')).toBe('true');

    act(() =>
      useDesktopStore.setState({ windows: { w1: appWindow('w1', 'memo', 'Memo') } as never }),
    );
    expect(option('memo')).toBe('true');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('@memo ');
  });

  it('completes on Enter instead of sending, then sends to that app', () => {
    render(<CommandPalette />);
    // Matches on the title as well as the id.
    const textarea = type('@fil');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('@storage ');
    expect(option('storage')).toBeNull();
    expect(sent).toEqual([]);

    type('@storage open it');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(sentToWindow).toEqual([['w2', 'open it']]);
    expect(sent).toEqual([]);
  });

  it('spends Escape on the dropdown before it interrupts the agents', () => {
    render(<CommandPalette />);
    const textarea = type('@me');
    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(textarea.value).toBe('');
    expect(interrupt).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: 'Escape' });
    expect(interrupt).toHaveBeenCalledTimes(1);
  });

  it('leaves the keys to the IME while a syllable is composing', () => {
    render(<CommandPalette />);
    const textarea = type('@me');
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 });
    expect(textarea.value).toBe('@me');
  });
});
