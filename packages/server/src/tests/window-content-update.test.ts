/**
 * The registry's copy of a window's content is what a reconnecting client is given, so an
 * update must leave it as valid as the one on screen. It used to have its own rules: `clear`
 * turned a table into `''` and an `append` replaced it with the appended text, neither of
 * which the live desktop did — and the next resync rendered "Invalid table data".
 */
import { describe, it, expect } from 'bun:test';
import type { OSAction, WindowCreateAction } from '@yaar/shared';
import { WindowStateRegistry, windowCreateAction } from '../session/window-state.js';
import { handleUpdate } from '../features/window/update.js';
import { runWithAgentContext } from '../agents/agent-context.js';
import { actionEmitter, type ActionEvent } from '../session/action-emitter.js';
import type { SessionId } from '../session/types.js';

const TABLE = { headers: ['A', 'B'], rows: [['1', '2']] };

function registryWith(renderer: string, data: unknown): WindowStateRegistry {
  const reg = new WindowStateRegistry();
  reg.handleAction(
    {
      type: 'window.create',
      windowId: 'w',
      title: 'w',
      bounds: { x: 0, y: 0, w: 100, h: 100 },
      content: { renderer, data },
    },
    '0',
  );
  return reg;
}

/** What a resync would tell the client this window holds. */
const snapshotContent = (reg: WindowStateRegistry) =>
  reg.listWindows().map((win) => (windowCreateAction(win) as WindowCreateAction).content)[0];

/** Run the verb as a monitor agent, applying what it emits the way `LiveSession` does. */
async function update(reg: WindowStateRegistry, payload: Record<string, unknown>) {
  const emitted: OSAction[] = [];
  const listen = (e: ActionEvent) => {
    emitted.push(e.action);
    reg.handleAction(e.action, '0');
  };
  actionEmitter.on('action', listen);
  try {
    const result = await runWithAgentContext(
      { agentId: 'monitor:0', sessionId: 'sess-content' as SessionId, monitorId: '0' },
      () => handleUpdate(reg, 'w', payload),
    );
    return { result, emitted };
  } finally {
    actionEmitter.off('action', listen);
  }
}

describe('a table window in the registry', () => {
  it('is still a table after a clear', () => {
    const reg = registryWith('table', TABLE);
    reg.handleAction(
      { type: 'window.updateContent', windowId: 'w', operation: { op: 'clear' } },
      '0',
    );
    expect(snapshotContent(reg)).toEqual({ renderer: 'table', data: { headers: [], rows: [] } });
  });

  it('keeps its rows when an append is refused', () => {
    const reg = registryWith('table', TABLE);
    reg.handleAction(
      {
        type: 'window.updateContent',
        windowId: 'w',
        operation: { op: 'append', data: 'x' },
      },
      '0',
    );
    expect(snapshotContent(reg)).toEqual({ renderer: 'table', data: TABLE });
  });

  it('is not made of a document that never became one', () => {
    const reg = registryWith('markdown', 'body');
    reg.handleAction(
      {
        type: 'window.updateContent',
        windowId: 'w',
        renderer: 'table',
        operation: { op: 'replace', data: 'x' },
      },
      '0',
    );
    expect(snapshotContent(reg)).toEqual({ renderer: 'markdown', data: 'body' });
  });
});

describe('the update verb', () => {
  it('tells the agent when the renderer cannot take the operation, and emits nothing', async () => {
    const reg = registryWith('table', TABLE);
    const append = await update(reg, { operation: 'append', content: 'x' });
    expect(append.result.isError).toBe(true);
    expect(append.emitted).toEqual([]);

    const replace = await update(reg, {
      operation: 'replace',
      content: { headers: ['A'], rows: [[{ nested: 1 }]] },
    });
    expect(replace.result.isError).toBe(true);
    expect(JSON.stringify(replace.result.content)).toContain('cells are strings');
    expect(snapshotContent(reg)?.data).toEqual(TABLE);
  });

  it('refuses a position that is not a number instead of losing the document', async () => {
    const reg = registryWith('markdown', 'body');
    const { result } = await update(reg, { operation: 'insertAt', position: 'end', content: 'x' });
    expect(result.isError).toBe(true);
    expect(snapshotContent(reg)?.data).toBe('body');
  });

  it('takes the cells a create takes, as text', async () => {
    const reg = registryWith('table', TABLE);
    const { result } = await update(reg, {
      operation: 'replace',
      content: {
        headers: ['n', 2026],
        rows: [
          [1.5, true],
          [null, 'x'],
        ],
      },
    });
    expect(result.isError ?? false).toBe(false);
    expect(snapshotContent(reg)?.data).toEqual({
      headers: ['n', '2026'],
      rows: [
        ['1.5', 'true'],
        ['', 'x'],
      ],
    });
  });

  it('still takes the table payloads that work', async () => {
    const next = { headers: ['C'], rows: [['3'], ['4']] };
    for (const operation of ['replace', 'append']) {
      const reg = registryWith('table', TABLE);
      const { result } = await update(reg, { operation, content: next });
      expect(result.isError ?? false).toBe(false);
      expect(snapshotContent(reg)?.data).toEqual(next);
      // An append that replaced must not read back to the agent as rows added.
      if (operation === 'append') {
        expect(JSON.stringify(result.content)).toContain('content was replaced');
      }
    }

    const doc = registryWith('markdown', 'body');
    const switched = await update(doc, { operation: 'replace', renderer: 'table', content: TABLE });
    expect(switched.result.isError ?? false).toBe(false);
    expect(snapshotContent(doc)).toEqual({ renderer: 'table', data: TABLE });
  });
});
