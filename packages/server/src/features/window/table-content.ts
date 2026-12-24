/**
 * Validation for a `renderer: "table"` window's content, shared by `create` and `update`.
 *
 * `create` used to pass the caller's content through unread. A table with a number in a cell
 * was drawn, and then the same shape was refused by `update`; one without `rows` was reported
 * as created and drawn as "Invalid table data".
 */

import type { TableContentData } from '@yaar/shared';

export const TABLE_SHAPE =
  '{ headers: string[], rows: string[][] } — cells are strings, numbers or booleans';

export type TableContentResult =
  { ok: true; table: TableContentData } | { ok: false; message: string };

/**
 * A cell as the text the window holds. A model writes numbers and nulls in table data as a
 * matter of course, and both have an obvious text; an object has none, so it is not a cell.
 */
function cellText(cell: unknown): string | null {
  if (cell === null) return '';
  if (typeof cell === 'string') return cell;
  return typeof cell === 'number' || typeof cell === 'boolean' ? String(cell) : null;
}

function rowText(row: unknown): string[] | null {
  if (!Array.isArray(row)) return null;
  const cells = row.map(cellText);
  return cells.every((cell) => cell !== null) ? cells : null;
}

/** Parse `value` as table content, or explain what a table takes. */
export function parseTableContent(value: unknown): TableContentResult {
  const { headers, rows } = (value ?? {}) as Record<string, unknown>;
  const headerCells = rowText(headers);
  const rowCells = Array.isArray(rows) ? rows.map(rowText) : null;
  if (!headerCells || !rowCells || !rowCells.every((row) => row !== null)) {
    return { ok: false, message: `A table window's content must be ${TABLE_SHAPE}.` };
  }
  return { ok: true, table: { headers: headerCells, rows: rowCells } };
}
