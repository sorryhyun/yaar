/**
 * Notifications SDK for iframe apps.
 *
 * Provides window.yaar.notifications with list/count/onChange methods
 * so compiled apps can reactively track the parent's notification state.
 * Parent pushes updates via `yaar:notifications-update` postMessages.
 */
import { APP_MSG } from '../app-protocol.js';
import { installOnce } from './install-once.js';
import { yaarNamespace } from './prelude.js';

type Callback = (items: unknown[]) => void;

export function install(): void {
  if (!installOnce('__yaarNotificationsInstalled')) return;
  const yaar = yaarNamespace();

  let items: unknown[] = [];
  let callbacks: Callback[] = [];

  function notify() {
    for (let i = 0; i < callbacks.length; i++) {
      try {
        callbacks[i](items);
      } catch {
        // one listener's bug is not the next one's
      }
    }
  }

  window.addEventListener('message', (e) => {
    if (!e.data || e.data.type !== APP_MSG.notificationsUpdate) return;
    items = Array.isArray(e.data.items) ? e.data.items : [];
    notify();
  });

  yaar.notifications = {
    list: () => items,
    count: () => items.length,
    onChange: (cb: Callback) => {
      callbacks.push(cb);
      try {
        cb(items);
      } catch {
        // still subscribed
      }
      return () => {
        callbacks = callbacks.filter((fn) => fn !== cb);
      };
    },
  };
}
