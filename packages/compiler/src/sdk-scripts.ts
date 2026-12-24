/**
 * What the compiler bakes into every app's dist/index.html besides the app's own code:
 * the iframe SDK scripts and the design-token stylesheet.
 *
 * Kept here, apart from `compile.ts`, because the build manifest hashes the same bytes
 * (`computeSdkHash`): an app whose dist/ carries an older SDK is stale even though its
 * own src/ never changed. The list of scripts itself is `@yaar/shared`'s, which the
 * desktop injects from too.
 */

import { IFRAME_BAKED_SCRIPTS } from '@yaar/shared';
import { YAAR_DESIGN_TOKENS_CSS } from './design-tokens.js';

/**
 * Minified SDK scripts cache. Populated lazily on first compile. Only the
 * minified form is cached — the raw form is an array join.
 */
let minifiedSdkScripts: string | null = null;
let sdkHash: string | null = null;

export function getRawSdkScripts(): string {
  return IFRAME_BAKED_SCRIPTS.map(({ source }) => source).join('\n');
}

export function getSdkScripts(minify: boolean): string {
  if (!minify) return getRawSdkScripts();
  if (minifiedSdkScripts === null) {
    const transpiler = new Bun.Transpiler({ minifyWhitespace: true });
    minifiedSdkScripts = transpiler.transformSync(getRawSdkScripts()).trim();
  }
  return minifiedSdkScripts;
}

/**
 * SHA-256 of everything this module says the compiler bakes in. Hashed from the strings
 * themselves rather than from files under `@yaar/shared`, so it is the same in a source
 * checkout and in the bundled exe, where those files do not exist.
 */
export function computeSdkHash(): string {
  if (sdkHash === null) {
    const hasher = new Bun.CryptoHasher('sha256');
    hasher.update(getRawSdkScripts());
    hasher.update('\0');
    hasher.update(YAAR_DESIGN_TOKENS_CSS);
    sdkHash = hasher.digest('hex');
  }
  return sdkHash;
}
