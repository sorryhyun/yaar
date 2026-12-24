/**
 * Console capture script injected into compiled app iframes.
 *
 * Overrides console.log/warn/error/info to post messages to the parent frame.
 * DevTools can listen for these messages to display console output.
 *
 * Baked into compiled apps only, never injected by the desktop (`IFRAME_BAKED_SCRIPTS`):
 * injection happens on the frame's `load`, after the app has mounted, and by then the
 * errors this is most wanted for have already been thrown.
 */
import { APP_MSG } from '../app-protocol.js';
import { installOnce } from './install-once.js';

const MAX_ENTRIES = 200;
const MAX_ARG_LEN = 1000;

type Level = 'log' | 'warn' | 'error' | 'info';

function serialize(arg: unknown): string {
  if (arg === null) return 'null';
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'string')
    return arg.length > MAX_ARG_LEN ? arg.slice(0, MAX_ARG_LEN) + '...' : arg;
  if (arg instanceof Error) return arg.stack || arg.message || String(arg);
  try {
    const s = JSON.stringify(arg);
    return s && s.length > MAX_ARG_LEN ? s.slice(0, MAX_ARG_LEN) + '...' : s;
  } catch {
    return String(arg);
  }
}

export function install(): void {
  if (!installOnce('__yaarConsoleInstalled')) return;

  window.__YAAR_CONSOLE = [];

  const origConsole = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    info: console.info.bind(console),
  };

  function record(level: Level, args: unknown[]): void {
    const entry = { level: level, args: args.map(serialize), timestamp: Date.now() };
    const entries = window.__YAAR_CONSOLE!;
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries.shift();
    try {
      window.parent.postMessage(
        { type: APP_MSG.console, level: level, args: entry.args, timestamp: entry.timestamp },
        '*',
      );
    } catch {
      // The entry is in the buffer either way.
    }
  }

  function intercept(level: Level): void {
    console[level] = (...args: unknown[]) => {
      origConsole[level](...args);
      record(level, args);
    };
  }

  intercept('log');
  intercept('warn');
  intercept('error');
  intercept('info');

  // Uncaught errors never reach console.*, so hooking the four console methods above
  // leaves an app that throws during mount with a genuinely empty buffer — which reads
  // downstream as "the app logged nothing" rather than "the app died". Same for a
  // rejected promise with no handler. Push both through the same record path so they
  // land in __YAAR_CONSOLE alongside everything else.
  window.addEventListener(
    'error',
    (ev) => {
      // Resource-load failures (img/script/link) fire 'error' on the element and bubble
      // here with no ev.error. They are invisible to console.* — a broken <img> logs
      // nothing at all — so name the element and its URL explicitly.
      const target = ev.target as (HTMLElement & { src?: string; href?: string }) | Window | null;
      if (target && target !== window && 'tagName' in target && target.tagName) {
        const src = target.src || target.href || '';
        record('error', [
          '[resource] failed to load <' + String(target.tagName).toLowerCase() + '>: ' + src,
        ]);
        return;
      }
      record('error', [ev.error || ev.message || 'Uncaught error']);
    },
    true, // capture phase — resource errors do not bubble
  );

  window.addEventListener('unhandledrejection', (ev) => {
    record('error', ['Unhandled promise rejection:', ev.reason]);
  });
}
