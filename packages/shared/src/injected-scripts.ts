/**
 * The scripts that run inside app frames, as strings, and the one list of which run where.
 *
 * Bundled from `iframe-scripts/` by `make iframe-scripts`; see that directory for what each
 * does. They reach a frame two ways: the compiler bakes them into every compiled app, and
 * the desktop injects them into a frame on `load`. Both are needed. Injection only works
 * **same-origin**, and an origin-isolated app (`source: 'user'`) is not, so the baked copy
 * is the only one it ever has; without it such an app forwarded none of the shell's
 * reserved shortcuts, and Shift+Tab fell through to the browser's own focus walk inside the
 * frame. A frame that is same-origin and not a compiled app has only the injected copy. A
 * bundled app gets both, which is why every script installs once (`installOnce`).
 */
import {
  IFRAME_APP_PROTOCOL_SCRIPT,
  IFRAME_AUTOFILL_GUARD_SCRIPT,
  IFRAME_CAPTURE_HELPER_SCRIPT,
  IFRAME_CONSOLE_CAPTURE_SCRIPT,
  IFRAME_CONTEXTMENU_SCRIPT,
  IFRAME_DEVICE_SDK_SCRIPT,
  IFRAME_FETCH_PROXY_SCRIPT,
  IFRAME_IME_GUARD_SCRIPT,
  IFRAME_NOTIFICATIONS_SDK_SCRIPT,
  IFRAME_STORAGE_SDK_SCRIPT,
  IFRAME_TEXT_SELECTION_SCRIPT,
  IFRAME_VERB_SDK_SCRIPT,
  IFRAME_WINDOWS_SDK_SCRIPT,
} from './injected-scripts.generated.js';

export {
  IFRAME_APP_PROTOCOL_SCRIPT,
  IFRAME_AUTOFILL_GUARD_SCRIPT,
  IFRAME_CAPTURE_HELPER_SCRIPT,
  IFRAME_CONSOLE_CAPTURE_SCRIPT,
  IFRAME_CONTEXTMENU_SCRIPT,
  IFRAME_DEVICE_SDK_SCRIPT,
  IFRAME_FETCH_PROXY_SCRIPT,
  IFRAME_IME_GUARD_SCRIPT,
  IFRAME_NOTIFICATIONS_SDK_SCRIPT,
  IFRAME_STORAGE_SDK_SCRIPT,
  IFRAME_TEXT_SELECTION_SCRIPT,
  IFRAME_VERB_SDK_SCRIPT,
  IFRAME_WINDOWS_SDK_SCRIPT,
};

export interface IframeScript {
  /** The attribute an injected copy is marked with, so a frame is given it once. */
  marker: string;
  source: string;
}

/** What the desktop injects, in the order it runs. The compiler bakes the same list in. */
export const IFRAME_INJECTED_SCRIPTS: readonly IframeScript[] = [
  // First — the guard must be listening before any app code registers handlers
  { marker: 'data-yaar-ime-guard', source: IFRAME_IME_GUARD_SCRIPT },
  { marker: 'data-yaar-autofill-guard', source: IFRAME_AUTOFILL_GUARD_SCRIPT },
  { marker: 'data-yaar-capture', source: IFRAME_CAPTURE_HELPER_SCRIPT },
  { marker: 'data-yaar-verb', source: IFRAME_VERB_SDK_SCRIPT },
  { marker: 'data-yaar-storage', source: IFRAME_STORAGE_SDK_SCRIPT },
  { marker: 'data-yaar-fetch-proxy', source: IFRAME_FETCH_PROXY_SCRIPT },
  { marker: 'data-yaar-app-protocol', source: IFRAME_APP_PROTOCOL_SCRIPT },
  { marker: 'data-yaar-contextmenu', source: IFRAME_CONTEXTMENU_SCRIPT },
  { marker: 'data-yaar-notifications', source: IFRAME_NOTIFICATIONS_SDK_SCRIPT },
  { marker: 'data-yaar-device', source: IFRAME_DEVICE_SDK_SCRIPT },
  { marker: 'data-yaar-text-selection', source: IFRAME_TEXT_SELECTION_SCRIPT },
  { marker: 'data-yaar-windows', source: IFRAME_WINDOWS_SDK_SCRIPT },
];

/**
 * What the compiler bakes into every app: the injected list, and the console capture that
 * is baked in only. Injection happens on `load`, after the app has mounted, which is too
 * late for the errors the capture is most wanted for.
 */
export const IFRAME_BAKED_SCRIPTS: readonly IframeScript[] = [
  ...IFRAME_INJECTED_SCRIPTS,
  { marker: 'data-yaar-console', source: IFRAME_CONSOLE_CAPTURE_SCRIPT },
];
