/**
 * Device SDK for iframe apps.
 *
 * Provides `window.yaar.device` — the desktop's form factor (`mobile` is the phone shell,
 * where the app's window is a full-screen card), how the device is held, and whether this
 * app's card has been blown up over the whole screen — so an app can switch to a landscape
 * or immersive layout without guessing from its own size, which a soft keyboard shrinks
 * and a split screen reshapes. `setFullscreen` asks for that last one; the desktop decides
 * (see `requestAppFullscreen` in the frontend's ui slice) and the answer comes back as an
 * update like any other.
 *
 * The desktop is the one source: the frame asks once on install (`yaar:device-request`)
 * and the desktop pushes `yaar:device-update` on every change after that. Until the
 * answer lands the state is a local guess — `desktop`, and whatever `screen.orientation`
 * says — which is what a frame opened outside YAAR keeps.
 *
 * `host` is what YAAR's own desktop window offers, or null in a browser: the shell reports
 * it (the frame cannot see `window.yaarHost`, which lives in the main frame only) so an app
 * knows whether its downloads are saved by the shell (`downloadBlob`) and which platform's
 * settings to point a user at.
 *
 * `visible` is whether anyone can see this frame: the desktop says whether the window is on
 * screen (not minimized, on the active monitor — a frame cannot tell, because a hidden window
 * stays mounted under `visibility: hidden`), and the frame's own `visibilitychange` says
 * whether the whole page is (a backgrounded tab or phone). Either one hiding it is hidden.
 *
 * Mirrored onto `<html data-form-factor data-orientation>` and a present-or-absent
 * `data-fullscreen`, so app CSS can branch on it without script.
 */
import { APP_MSG } from '../app-protocol.js';
import { installOnce } from './install-once.js';
import { yaarNamespace } from './prelude.js';

interface DeviceState {
  formFactor: 'mobile' | 'desktop';
  orientation: 'landscape' | 'portrait';
  fullscreen: boolean;
  visible: boolean;
  host: { platform: string; caps: string[] } | null;
}

type Callback = (state: DeviceState) => void;

function localOrientation(): DeviceState['orientation'] {
  try {
    const type = screen.orientation && screen.orientation.type;
    if (type) return type.indexOf('landscape') === 0 ? 'landscape' : 'portrait';
  } catch {
    // Judged by shape below.
  }
  return window.innerWidth > window.innerHeight ? 'landscape' : 'portrait';
}

function pageVisible(): boolean {
  return document.visibilityState !== 'hidden';
}

export function install(): void {
  if (!installOnce('__yaarDeviceInstalled')) return;
  const yaar = yaarNamespace();

  // The desktop's half of "visible"; true until it says otherwise, and forever outside YAAR.
  let shown = true;
  let state: DeviceState = {
    formFactor: 'desktop',
    orientation: localOrientation(),
    fullscreen: false,
    visible: pageVisible(),
    host: null,
  };
  let callbacks: Callback[] = [];

  function mirror() {
    const root = document.documentElement;
    if (!root) return;
    root.setAttribute('data-form-factor', state.formFactor);
    root.setAttribute('data-orientation', state.orientation);
    if (state.fullscreen) root.setAttribute('data-fullscreen', '');
    else root.removeAttribute('data-fullscreen');
  }

  function snapshot(): DeviceState {
    return { ...state };
  }

  function commit(next: DeviceState): void {
    if (
      next.formFactor === state.formFactor &&
      next.orientation === state.orientation &&
      next.fullscreen === state.fullscreen &&
      next.visible === state.visible &&
      JSON.stringify(next.host) === JSON.stringify(state.host)
    )
      return;
    state = next;
    mirror();
    for (let i = 0; i < callbacks.length; i++) {
      try {
        callbacks[i](snapshot());
      } catch {
        // one listener's bug is not the next one's
      }
    }
  }

  mirror();

  document.addEventListener('visibilitychange', () => {
    const next = snapshot();
    next.visible = shown && pageVisible();
    commit(next);
  });

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== APP_MSG.deviceUpdate) return;
    const formFactor = d.formFactor === 'mobile' ? 'mobile' : 'desktop';
    const orientation = d.orientation === 'landscape' ? 'landscape' : 'portrait';
    const fullscreen = d.fullscreen === true;
    // Absent means shown: a desktop older than the field never hid anything it could report.
    shown = d.visible !== false;
    const host =
      d.host && typeof d.host.platform === 'string' && Array.isArray(d.host.caps)
        ? {
            platform: d.host.platform,
            caps: d.host.caps.filter((c: unknown) => typeof c === 'string'),
          }
        : null;
    commit({
      formFactor: formFactor,
      orientation: orientation,
      fullscreen: fullscreen,
      visible: shown && pageVisible(),
      host: host,
    });
  });

  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: APP_MSG.deviceRequest }, '*');
  }

  yaar.device = {
    get: snapshot,
    setFullscreen: (on: boolean) => {
      if (!window.parent || window.parent === window) return;
      window.parent.postMessage({ type: APP_MSG.deviceSetFullscreen, on: on === true }, '*');
    },
    onChange: (cb: Callback) => {
      callbacks.push(cb);
      try {
        cb(snapshot());
      } catch {
        // still subscribed
      }
      return () => {
        callbacks = callbacks.filter((fn) => fn !== cb);
      };
    },
  };
}
