import { describe, test, expect } from '@bundled/test';
import * as protocol from '../protocol/index';

// A schema keyword under the wrong type is legal JSON that no compiler or validator reports:
// the published manifest just describes a param wrongly.

type Schema = Record<string, unknown>;

function misplaced(schema: unknown, at: string): string[] {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  const s = schema as Schema;
  const found: string[] = [];
  if (s.items !== undefined && s.type !== 'array') found.push(`${at}: items under ${s.type}`);
  if (s.type === 'array' && s.items === undefined) found.push(`${at}: array without items`);
  if (s.properties !== undefined && s.type !== 'object') {
    found.push(`${at}: properties under ${s.type}`);
  }
  const children = Object.entries((s.properties ?? {}) as Schema);
  for (const [key, child] of children) found.push(...misplaced(child, `${at}.${key}`));
  found.push(...misplaced(s.items, `${at}[]`));
  for (const option of Array.isArray(s.oneOf) ? s.oneOf : []) {
    found.push(...misplaced(option, `${at}|`));
  }
  return found;
}

const commands = Object.entries(protocol)
  .filter(([name]) => name.endsWith('Commands'))
  .flatMap(([, map]) => Object.entries(map as Record<string, { params?: unknown }>));

describe('protocol-schema', () => {
  test('the walk sees every command map', () => {
    expect(commands.map(([name]) => name)).toContain('preview/command');
    expect(commands.length).toBeGreaterThan(40);
  });

  test('the walk reports items under a boolean and an array without items', () => {
    const bad = {
      type: 'object',
      properties: { b: { type: 'array' }, k: { type: 'boolean', items: {} } },
    };
    expect(misplaced(bad, 'x')).toEqual(['x.b: array without items', 'x.k: items under boolean']);
  });

  test('every command declares items on arrays and properties on objects only', () => {
    expect(commands.flatMap(([name, c]) => misplaced(c.params, name))).toEqual([]);
  });
});
