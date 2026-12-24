/**
 * A table window is created holding data its renderer and `update` both accept. The content
 * used to go through unread, so a malformed table was reported as created and drawn as
 * "Invalid table data", and one with numeric cells could not be updated with its own shape.
 */
import { describe, it, expect } from 'bun:test';
import { isWindowContentData, type WindowCreateAction } from '@yaar/shared';
import { runWithAgentContext } from '../agents/agent-context.js';
import { actionEmitter, type ActionEvent } from '../session/action-emitter.js';
import { handleCreate } from '../features/window/create.js';
import type { SessionId } from '../session/types.js';

async function createTable(content: unknown) {
  const seen: ActionEvent[] = [];
  const listen = (e: ActionEvent) => seen.push(e);
  actionEmitter.on('action', listen);
  try {
    const result = await runWithAgentContext(
      { agentId: 'agent-m0', sessionId: 'window-create-table' as SessionId, monitorId: '0' },
      () => handleCreate('', { title: 't', renderer: 'table', content }),
    );
    const created = seen.map((e) => e.action).find((a) => a.type === 'window.create');
    return { result, data: (created as WindowCreateAction | undefined)?.content.data };
  } finally {
    actionEmitter.off('action', listen);
  }
}

describe('handleCreate for a table', () => {
  it('holds numbers, booleans and nulls as text', async () => {
    const { result, data } = await createTable({
      headers: ['name', 2026],
      rows: [
        ['a', 1.5],
        [true, null],
      ],
    });
    expect(result.isError ?? false).toBe(false);
    expect(data).toEqual({
      headers: ['name', '2026'],
      rows: [
        ['a', '1.5'],
        ['true', ''],
      ],
    });
    expect(isWindowContentData('table', data)).toBe(true);
  });

  it.each([
    ['no content', undefined],
    ['a string', 'a | b'],
    ['no rows', { headers: ['a'] }],
    ['rows that are not arrays', { headers: ['a'], rows: [{ a: 1 }] }],
    ['a cell with no text', { headers: ['a'], rows: [[{ nested: 1 }]] }],
  ])('refuses %s, says what a table takes, and opens nothing', async (_name, content) => {
    const { result, data } = await createTable(content);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('headers: string[], rows: string[][]');
    expect(data).toBeUndefined();
  });
});
