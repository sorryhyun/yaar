/**
 * Embedded files are named differently by the two kinds of exe build, and the lookup maps
 * must come out the same. When they did not, an `--aot` binary booted, answered `/health`,
 * and 404'd its own frontend.
 */
import { describe, expect, it } from 'bun:test';
import { EMBEDDED_ASSET_DIRS, EXE_ASSETS_STAGING, embeddedAssetKey } from '../exe-assets.js';

describe('embeddedAssetKey', () => {
  for (const dir of Object.values(EMBEDDED_ASSET_DIRS)) {
    it(`reads ${dir}/ from bytecode and AOT names alike`, () => {
      const key = `${dir}/nested/file.js`;
      expect(embeddedAssetKey(key)).toBe(key);
      expect(embeddedAssetKey(`${EXE_ASSETS_STAGING}/${key}`)).toBe(key);
    });
  }
});
