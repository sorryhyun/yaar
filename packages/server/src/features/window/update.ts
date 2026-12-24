/**
 * Window content update logic.
 */

import {
  applyContentUpdate,
  isContentUpdateOperationValid,
  type ContentUpdateOperation,
} from '@yaar/shared';
import { ok, error, type VerbResult } from '../../lib/verb-result.js';
import type { WindowStateRegistry } from '../../session/window-state.js';
import { getAgentId } from '../../agents/agent-context.js';
import {
  formatWindowRef,
  requireWindowExists,
  requireWindowUnlocked,
  emitWindowAction,
} from './helpers.js';
import { namesInlinableUri, inlineUriContent } from './inline-content.js';
import { parseComponentLayout } from './component-layout.js';
import { parseTableContent, TABLE_SHAPE } from './table-content.js';

/** Why `renderer` cannot take `operation`, and what it would have taken. */
function refusal(renderer: string, operation: ContentUpdateOperation): string {
  const { op } = operation;
  if (op === 'insertAt' && !Number.isFinite(operation.position)) {
    return 'position must be a number for insertAt.';
  }
  if (renderer === 'table') {
    return op === 'replace'
      ? `A table window's content must be ${TABLE_SHAPE}.`
      : `Operation "${op}" does not apply to a table window — use "replace" with the full ${TABLE_SHAPE}.`;
  }
  if (renderer === 'iframe') {
    return op === 'replace'
      ? "An iframe window's content must be a URL string or { url }."
      : `Operation "${op}" does not apply to an iframe window — use "replace" with a URL.`;
  }
  return `Operation "${op}" on a ${renderer} window needs "content" to be a string.`;
}

/** Handle window content updates (append, prepend, replace, insertAt, clear). */
export async function handleUpdate(
  windowState: WindowStateRegistry,
  windowId: string,
  payload: Record<string, unknown>,
): Promise<VerbResult> {
  const existsErr = requireWindowExists(windowState, windowId);
  if (existsErr) return existsErr;

  const agentId = getAgentId();
  const lockErr = requireWindowUnlocked(windowState, windowId, agentId);
  if (lockErr) return lockErr;

  const opType = payload.operation as string;
  if (!opType) return error('"operation" is required (append, prepend, replace, insertAt, clear).');

  let data: unknown = payload.content ?? '';

  // The same substitution `create` makes, on the same renderers — an update that names a
  // file must not append the pointer's own text to a window (inline-content.ts). The
  // renderer is whatever this call sets it to, or, when it sets none, the one the window
  // is already displaying.
  const current = windowState.getWindow(windowId)?.content;
  const renderer = (payload.renderer as string | undefined) ?? current?.renderer;
  if (namesInlinableUri(renderer, data)) {
    const inlined = await inlineUriContent(renderer as string, data);
    if (!inlined.ok) return error(inlined.message);
    data = inlined.data;
  }

  // A component window's content is a whole layout: only `replace` and `clear` mean anything,
  // and the layout is validated the way `create` validates it (component-layout.ts).
  if (renderer === 'component') {
    if (opType === 'replace') {
      const result = parseComponentLayout(data);
      if (!result.ok) return error(result.message);
      data = result.layout;
    } else if (opType === 'append' || opType === 'prepend' || opType === 'insertAt') {
      return error(
        `Operation "${opType}" does not apply to a component window — use "replace" with the ` +
          'full layout { components: [...] }.',
      );
    }
  }

  // Cells become text as they do in `create`. Content that is no table goes on as it is: the
  // reducer below refuses it, and `refusal` words that for the operation.
  if (renderer === 'table') {
    const result = parseTableContent(data);
    if (result.ok) data = result.table;
  }

  let operation: ContentUpdateOperation;
  switch (opType) {
    case 'append':
      operation = { op: 'append', data };
      break;
    case 'prepend':
      operation = { op: 'prepend', data };
      break;
    case 'replace':
      operation = { op: 'replace', data };
      break;
    case 'insertAt':
      if (payload.position === undefined) return error('position is required for insertAt.');
      operation = { op: 'insertAt', position: payload.position as number, data };
      break;
    case 'clear':
      operation = { op: 'clear' };
      break;
    default:
      return error(`Unknown operation "${opType}".`);
  }

  const osAction = {
    type: 'window.updateContent' as const,
    windowId,
    operation,
    renderer: payload.renderer as string | undefined,
  };

  // Asked of the reducer both ends run, so an update is refused here exactly when it would
  // have been dropped there — and the agent hears about it instead of being told "ok".
  let note = '';
  if (current && renderer) {
    if (!applyContentUpdate(current, osAction)) return error(refusal(renderer, operation));
    if (!isContentUpdateOperationValid(renderer, operation)) {
      note = ` — a ${renderer} window cannot be added to, so the content was replaced`;
    }
  }

  // Not awaited: the lock and the operation, the only reasons the frontend would refuse
  // this, were checked above (see emitWindowAction).
  emitWindowAction(osAction, agentId);

  return ok(`Updated window "${formatWindowRef(windowId)}" (${opType})${note}`);
}
