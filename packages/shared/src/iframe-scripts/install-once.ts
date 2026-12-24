/** The `window` property each script records its install in. */
export type InstallFlag = `__yaar${string}Installed`;

/**
 * The install-once guard every script opens with: true the first time, false for every
 * later copy. A bundled app gets each script twice, baked in and injected.
 */
export function installOnce(flag: InstallFlag): boolean {
  const flags = window as unknown as Record<InstallFlag, boolean | undefined>;
  if (flags[flag]) return false;
  flags[flag] = true;
  return true;
}
