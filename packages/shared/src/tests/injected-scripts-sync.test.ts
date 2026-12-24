import { describe, it, expect } from 'bun:test';
import { hashInputs } from '../../../../scripts/codegen/iframe-scripts.js';
import * as generated from '../injected-scripts.generated.js';

describe('injected-scripts.generated.ts', () => {
  it('was built from the sources as they are now (else run `make iframe-scripts`)', async () => {
    const { sha256, ...inputs } = generated.INJECTED_SCRIPT_INPUTS;
    expect(await hashInputs(inputs)).toBe(sha256);
  });

  const scripts = Object.entries(generated).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );

  it.each(scripts)('%s parses, and can be written into an inline <script>', (_name, source) => {
    expect(() => new Function(source)).not.toThrow();
    expect(source).not.toMatch(/<\/script|<!--/i);
    // eslint-disable-next-line no-control-regex -- anything outside ASCII is the point
    expect(source).toMatch(/^[\x00-\x7f]*$/);
  });
});
