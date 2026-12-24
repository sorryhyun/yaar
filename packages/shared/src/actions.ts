/**
 * OS Actions DSL - The language the AI uses to control the desktop.
 *
 * When the AI decides to show something, it emits these actions.
 * The frontend applies them to create windows, toasts, and notifications.
 */

import type { ComponentLayout } from './components.js';

// ============ Window Actions ============

export type WindowChangeEvent =
  'content' | 'interaction' | 'close' | 'lock' | 'unlock' | 'move' | 'resize' | 'title';

export const WINDOW_CHANGE_EVENTS = [
  'content',
  'interaction',
  'close',
  'lock',
  'unlock',
  'move',
  'resize',
  'title',
] as const satisfies readonly WindowChangeEvent[];

export type WindowVariant = 'standard' | 'widget' | 'panel';

export interface WindowBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Default placement policy for a new window.
 *
 * Two independent paths create windows — the server's `handleCreate` (the AI path)
 * and the frontend's desktop-icon click — so these live here rather than being
 * declared twice and drifting. Both cascade from a centered origin: the first
 * window on a monitor lands mid-viewport and each next one steps down-right.
 */
export const WINDOW_PLACEMENT = {
  /** Diagonal offset between consecutively opened windows. */
  cascadeStep: 28,
  /** Offset at which the cascade wraps back to the origin. */
  cascadeMax: 280,
  /** Origin used when the monitor's viewport is not known yet. */
  fallbackOrigin: 100,
  /**
   * Bottom viewport space reserved for the command palette:
   * 31 taskbar slot + ~32 monitor row + ~56 input bar + 8 margin.
   * The monitor row sits directly above the glass bar and is present whenever a
   * monitor can be added or switched — i.e. effectively always.
   */
  paletteInset: 127,
  /**
   * Top viewport space reserved for the agent status bar:
   * 8 top offset + ~35 pill (6 padding + 15px/1.5 text + 6 padding) + 9 margin.
   * The bar is always mounted, so a window opened flush with the viewport top
   * would otherwise start underneath it.
   */
  statusBarInset: 52,
} as const;

/** The user's `windowSize` setting: how big a window opens when nothing sizes it. */
export type WindowSizePreset = 'small' | 'medium' | 'large';

export const WINDOW_SIZE_PRESETS: Record<WindowSizePreset, { w: number; h: number }> = {
  small: { w: 640, h: 480 },
  medium: { w: 820, h: 600 },
  large: { w: 1040, h: 740 },
};

export const DEFAULT_WINDOW_SIZE_PRESET: WindowSizePreset = 'medium';

/**
 * Fallback size for a window when neither the caller nor app.json specifies one.
 *
 * Shrunk to the usable viewport, because a preset picked on a large monitor would
 * otherwise open past the edge of a small one — the cascade can move a window back
 * on screen but never narrows it.
 */
export function defaultWindowSize(
  preset: WindowSizePreset | undefined,
  viewport?: { w: number; h: number },
): { w: number; h: number } {
  const size =
    WINDOW_SIZE_PRESETS[preset ?? DEFAULT_WINDOW_SIZE_PRESET] ?? WINDOW_SIZE_PRESETS.medium;
  if (!viewport) return size;
  const usableH = viewport.h - WINDOW_PLACEMENT.paletteInset - WINDOW_PLACEMENT.statusBarInset;
  return { w: Math.min(size.w, viewport.w), h: Math.min(size.h, Math.max(0, usableH)) };
}

/**
 * Cascade a new window from a centered origin, clamped to stay fully on screen.
 * `viewport` may be omitted when it hasn't been reported yet, in which case the
 * flat fallback origin is used.
 */
export function cascadeWindowBounds(
  index: number,
  w: number,
  h: number,
  viewport?: { w: number; h: number },
): WindowBounds {
  const P = WINDOW_PLACEMENT;
  const step = (index * P.cascadeStep) % P.cascadeMax;
  if (!viewport) return { x: P.fallbackOrigin + step, y: P.fallbackOrigin + step, w, h };

  const top = P.statusBarInset;
  const usableH = viewport.h - P.paletteInset - top;
  const originX = Math.max(0, Math.round((viewport.w - w) / 2) - P.cascadeMax / 2);
  const originY = top + Math.max(0, Math.round((usableH - h) / 2) - P.cascadeMax / 2);
  return {
    x: Math.max(0, Math.min(originX + step, viewport.w - w)),
    y: Math.max(top, Math.min(originY + step, top + usableH - h)),
    w,
    h,
  };
}

/**
 * Like `cascadeWindowBounds`, but picks the first slot whose origin is not already taken by
 * one of `occupied` (within a few px), so closing an earlier window never sends the next
 * one onto a survivor. When every slot is taken, cycles by `occupied.length`.
 */
export function nextCascadeBounds(
  occupied: ReadonlyArray<{ x: number; y: number }>,
  w: number,
  h: number,
  viewport?: { w: number; h: number },
): WindowBounds {
  const P = WINDOW_PLACEMENT;
  const slots = Math.max(1, Math.ceil(P.cascadeMax / P.cascadeStep));
  const tolerance = 4;
  for (let i = 0; i < slots; i++) {
    const candidate = cascadeWindowBounds(i, w, h, viewport);
    const taken = occupied.some(
      (o) => Math.abs(o.x - candidate.x) <= tolerance && Math.abs(o.y - candidate.y) <= tolerance,
    );
    if (!taken) return candidate;
  }
  return cascadeWindowBounds(occupied.length, w, h, viewport);
}

/**
 * Fit a window into `area`, moving it before resizing it.
 *
 * The window is moved left/up until its far edges are inside the area. It is only made
 * smaller when it is wider or taller than the area itself. Narrowing first, which the
 * desktop used to do, keeps a window exactly where it was asked to go while cutting off
 * its right side: the window controls and the app's right-hand buttons end up off screen
 * (#182). An empty or degenerate area returns the bounds unchanged, since there is
 * nothing to fit into.
 */
export function fitWindowBounds(
  bounds: WindowBounds,
  area: { x: number; y: number; w: number; h: number },
): WindowBounds {
  if (!(area.w > 0 && area.h > 0)) return { ...bounds };
  const w = Math.min(bounds.w, area.w);
  const h = Math.min(bounds.h, area.h);
  return {
    x: Math.max(area.x, Math.min(bounds.x, area.x + area.w - w)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.h - h)),
    w,
    h,
  };
}

export interface WindowContent {
  renderer: string; // 'markdown', 'table', 'html', 'text', 'iframe'
  data: unknown;
}

/**
 * Presentation fields shared by a window's persisted state and its creation action — the
 * chrome/placement flags and origin-isolation settings that mean the same thing in both.
 */
export interface WindowPresentation {
  appId?: string;
  variant?: WindowVariant;
  dockEdge?: 'top' | 'bottom';
  frameless?: boolean;
  windowStyle?: Record<string, string | number>;
  minimized?: boolean;
  /**
   * Serve this app's iframe from the isolated app origin, so it is cross-origin to
   * the desktop (app-origin isolation, docs/guides/remote_mode.md). Set by the server
   * only for `source:'user'` apps, and only while an origin boundary is in force.
   */
  isolateOrigin?: boolean;
  /**
   * The exact origin to serve the isolated iframe from, when the client cannot derive
   * it (a remote transport publishing two ports on one hostname). Absent locally,
   * where only the browser knows which port served the desktop and the frontend
   * computes the sibling loopback alias itself.
   */
  appOrigin?: string;
  /**
   * Give this app an origin of its own, `<appId>.localhost`, rather than the shared
   * `127.0.0.1` alias — so it runs in its own renderer process and no sibling app can
   * reach into its frame (`docs/proposals/app_site_isolation_proposal.md`). Set beside
   * `isolateOrigin` only under the `loopback-subdomain` boundary. A client that cannot
   * resolve `*.localhost` falls back to the shared alias, which the server still accepts.
   */
  perAppOrigin?: boolean;
}

/**
 * Window state representation used by both server and frontend.
 */
export interface WindowState extends WindowPresentation {
  id: string;
  title: string;
  bounds: WindowBounds;
  content: WindowContent;
  locked: boolean;
  lockedBy?: string;
  appProtocol?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WindowCreateAction extends WindowPresentation {
  type: 'window.create';
  windowId: string;
  title: string;
  bounds: WindowBounds;
  content: WindowContent;
  requestId?: string; // For tracking iframe load feedback
  iframeToken?: string; // Token for iframe route restriction
}

export interface WindowCloseAction {
  type: 'window.close';
  windowId: string;
}

/**
 * Re-mount a window's content without destroying the window.
 *
 * The non-destructive half of what `window.close` + `window.create` used to be the only
 * way to get. A deploy replaces an app's bundle, and every window already running it —
 * including the one that issued the deploy, which `retireStaleApp` deliberately spares —
 * keeps executing the code the deploy replaced. Closing and re-creating fixes the bundle
 * and costs the window's app agent, taking its whole accumulated context with it.
 *
 * A reload changes nothing the server tracks: the window record, its iframe token, its
 * subscriptions and its app agent all survive, because `onWindowClose` never fires. Only
 * the iframe re-fetches. The app's in-memory state does not survive — it is a reload —
 * so anything an app wants to keep across one belongs in appStorage/appDb.
 */
export interface WindowReloadAction {
  type: 'window.reload';
  windowId: string;
}

export interface WindowFocusAction {
  type: 'window.focus';
  windowId: string;
}

export interface WindowMinimizeAction {
  type: 'window.minimize';
  windowId: string;
}

export interface WindowMaximizeAction {
  type: 'window.maximize';
  windowId: string;
}

export interface WindowRestoreAction {
  type: 'window.restore';
  windowId: string;
}

export interface WindowMoveAction {
  type: 'window.move';
  windowId: string;
  x: number;
  y: number;
}

export interface WindowResizeAction {
  type: 'window.resize';
  windowId: string;
  w: number;
  h: number;
}

export interface WindowSetTitleAction {
  type: 'window.setTitle';
  windowId: string;
  title: string;
}

export interface WindowSetContentAction {
  type: 'window.setContent';
  windowId: string;
  content: WindowContent;
}

// ============ Content Update Operations ============

export type ContentUpdateOperation =
  | { op: 'append'; data: unknown }
  | { op: 'prepend'; data: unknown }
  | { op: 'replace'; data: unknown }
  | { op: 'insertAt'; position: number; data: unknown }
  | { op: 'clear' };

export interface WindowUpdateContentAction {
  type: 'window.updateContent';
  windowId: string;
  operation: ContentUpdateOperation;
  renderer?: string; // Optional: change renderer type
}

export interface WindowLockAction {
  type: 'window.lock';
  windowId: string;
  agentId: string;
}

export interface WindowUnlockAction {
  type: 'window.unlock';
  windowId: string;
  agentId: string;
}

export interface WindowCaptureAction {
  type: 'window.capture';
  windowId: string;
  requestId?: string;
}

// ============ Notification Actions ============

export interface NotificationShowAction {
  type: 'notification.show';
  id: string;
  title: string;
  body: string;
  icon?: string;
  duration?: number;
  /**
   * The monitor that raised it. Agents never send this: it is stamped from the carrying
   * `ACTIONS` event (server-side for the snapshot, client-side for live traffic), and a
   * monitor shows only its newest notification — a later one replaces it.
   */
  monitorId?: string;
}

export interface NotificationDismissAction {
  type: 'notification.dismiss';
  id: string;
}

// ============ Toast Actions ============

export interface ToastShowAction {
  type: 'toast.show';
  id: string;
  message: string;
  variant?: 'info' | 'success' | 'warning' | 'error';
  action?: { label: string; eventId: string };
  duration?: number;
}

export interface ToastDismissAction {
  type: 'toast.dismiss';
  id: string;
}

// ============ Dialog Actions ============

export interface PermissionOptions {
  showRememberChoice: boolean;
  toolName: string;
  context?: string;
}

/**
 * One thing being granted, said in the user's terms.
 *
 * The app-install dialog used to put its whole request in `message` as raw grant
 * strings — `yaar://storage/` says *what is granted*, never *what the app can do* — so
 * the one screen where a non-technical user decides how much to trust a stranger's code
 * was the least readable in the product. The server decides what each grant means (it is
 * the side that knows what a URI reaches); the frontend only lays these out, keeping the
 * raw grant visible but demoted so a reader who wants the literal answer still has it.
 */
export interface CapabilityLine {
  /** Single emoji, rendered as the row's icon. */
  icon: string;
  /** The capability in plain language: "Read and write your files". */
  title: string;
  /** Optional qualifier: "Requests to allowed domains". */
  detail?: string;
  /** The literal grant this describes (`yaar://storage/`, `yaar-web`), shown demoted. */
  raw?: string;
  /** Broad or privileged — rendered with a warning accent so it reads differently. */
  warn?: boolean;
}

export interface DialogConfirmAction {
  type: 'dialog.confirm';
  id: string;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  permissionOptions?: PermissionOptions;
  /**
   * Structured version of what is being asked for. When present the dialog renders
   * these instead of `message`'s body; `message` stays the fallback (and is what a
   * client too old to know this field still shows).
   */
  capabilities?: CapabilityLine[];
}

/**
 * Take a dialog off the screen without an answer.
 *
 * A confirm dialog has a deadline the user cannot see. When it passes, the server
 * stops listening and the tool that asked is told "denied" — but the dialog itself
 * used to stay up, still offering buttons wired to a request that no longer exists.
 * Whoever clicked one was answering nobody.
 */
export interface DialogCloseAction {
  type: 'dialog.close';
  id: string;
  /** Why it left the screen. `timeout` — the server stopped waiting for an answer. */
  reason?: 'timeout';
}

// ============ User Prompt Actions ============

export interface UserPromptOption {
  value: string;
  label: string;
  description?: string;
}

export interface UserPromptInputField {
  label?: string;
  placeholder?: string;
  type?: 'text' | 'textarea' | 'password';
}

/**
 * Flexible user prompt that covers both "ask" (options) and "request" (text input) use cases.
 *
 * - Options only → radio/checkbox selection (ask)
 * - InputField only → text input (request)
 * - Both → options with an "Other" freeform field
 */
export interface UserPromptShowAction {
  type: 'user.prompt.show';
  id: string;
  title: string;
  message: string;
  options?: UserPromptOption[];
  multiSelect?: boolean;
  inputField?: UserPromptInputField;
  allowDismiss?: boolean;
  /**
   * The monitor whose agent asked. Attribution only — the prompt itself is session-scoped
   * and reaches every connection regardless (see the `'user-prompt'` channel), because a
   * question the user cannot see is a question that times out.
   *
   * What it buys is the answer to "who is asking": a prompt raised by monitor 1's agent
   * while the user is watching monitor 0 used to be indistinguishable from one raised by
   * the desktop in front of them, and the windows it went on to open landed somewhere the
   * user was not looking. It rides on the action rather than the event envelope for
   * exactly that reason — the envelope's `monitorId` is a *delivery* filter.
   */
  monitorId?: string;
}

export interface UserPromptDismissAction {
  type: 'user.prompt.dismiss';
  id: string;
}

// ============ Clipboard Actions ============

/**
 * Ask the desktop what is on the system clipboard.
 *
 * The clipboard is the browser's, not the server's, and that is the whole shape of this
 * action. Under `REMOTE=1` the machine running YAAR and the machine holding the clipboard
 * are routinely not the same machine; even locally, only the page has
 * `navigator.clipboard`. So a read is a round trip — this action out, a
 * `CLIPBOARD_RESPONSE` frame back, matched on `id`.
 *
 * Every ceiling below is set by the server and applied by the desktop, so an oversized
 * clipboard is trimmed *before* it crosses the socket rather than after. A 40 MB image
 * pasted from a design tool would otherwise be base64'd onto a WebSocket frame in full,
 * only to be thrown away at the other end.
 */
export interface UserClipboardReadAction {
  type: 'user.clipboard.read';
  id: string;
  /** Ceiling on returned text. Past it the desktop trims and reports the true length. */
  maxChars: number;
  /** Read an image if one is there. False skips the decode/encode entirely. */
  image: boolean;
  /** Longest edge in px an image is downscaled to before encoding. `0` disables downscaling. */
  maxImagePx: number;
  /** Hard ceiling on the encoded image, in bytes. Over it, the read reports `too-large`. */
  maxImageBytes: number;
}

/** Put text on the system clipboard. Answered by the same `CLIPBOARD_RESPONSE` frame. */
export interface UserClipboardWriteAction {
  type: 'user.clipboard.write';
  id: string;
  text: string;
}

// ============ App Actions ============

export interface AppBadgeAction {
  type: 'app.badge';
  appId: string;
  count: number;
}

// ============ Desktop Actions ============

export interface DesktopShortcut {
  id: string;
  label: string;
  icon: string;
  iconType?: 'emoji' | 'image';
  /** URI target: yaar://apps/{id}, yaar://storage/{path}, https://..., or legacy app ID. */
  target: string;
  /** When set, clicking the shortcut executes these actions client-side without AI round-trip. */
  osActions?: OSAction[];
  /** Inline skill instructions sent to AI when clicked. */
  skill?: string;
  /** If set, this shortcut belongs to a folder. */
  folderId?: string;
  createdAt: number;
}

export interface DesktopRefreshAppsAction {
  type: 'desktop.refreshApps';
}

export interface DesktopCreateShortcutAction {
  type: 'desktop.createShortcut';
  shortcut: DesktopShortcut;
}

export interface DesktopRemoveShortcutAction {
  type: 'desktop.removeShortcut';
  shortcutId: string;
}

export interface DesktopUpdateShortcutAction {
  type: 'desktop.updateShortcut';
  shortcutId: string;
  updates: Partial<Omit<DesktopShortcut, 'id' | 'createdAt'>>;
}

export interface DesktopUpdateSettingsAction {
  type: 'desktop.updateSettings';
  settings: {
    userName?: string;
    language?: string;
    wallpaper?: string;
    accentColor?: string;
    iconSize?: 'small' | 'medium' | 'large';
    theme?: 'dark' | 'light';
    /** Which hand holds the phone: the status badge sits in the corner away from its thumb. */
    handedness?: 'right' | 'left';
    windowSize?: WindowSizePreset;
  };
}

// ============ Union Types ============

export type WindowAction =
  | WindowCreateAction
  | WindowCloseAction
  | WindowReloadAction
  | WindowFocusAction
  | WindowMinimizeAction
  | WindowMaximizeAction
  | WindowRestoreAction
  | WindowMoveAction
  | WindowResizeAction
  | WindowSetTitleAction
  | WindowSetContentAction
  | WindowUpdateContentAction
  | WindowLockAction
  | WindowUnlockAction
  | WindowCaptureAction;

export type NotificationAction = NotificationShowAction | NotificationDismissAction;

export type ToastAction = ToastShowAction | ToastDismissAction;

export type DialogAction = DialogConfirmAction | DialogCloseAction;

export type UserPromptAction = UserPromptShowAction | UserPromptDismissAction;

export type UserClipboardAction = UserClipboardReadAction | UserClipboardWriteAction;

export type AppAction = AppBadgeAction;

export type DesktopAction =
  | DesktopRefreshAppsAction
  | DesktopCreateShortcutAction
  | DesktopRemoveShortcutAction
  | DesktopUpdateShortcutAction
  | DesktopUpdateSettingsAction;

export type OSAction =
  | WindowAction
  | NotificationAction
  | ToastAction
  | DialogAction
  | UserPromptAction
  | UserClipboardAction
  | AppAction
  | DesktopAction;

/**
 * What delivery adds to an action. No agent writes these: `agentId` and `requestId` go on
 * as the server sends it, `monitorId` as either end files it under the desktop whose event
 * carried it.
 */
export interface ActionDeliveryStamp {
  /** The emitting agent's role. What a window lock is checked against. */
  agentId?: string;
  /** Set when a tool call is waiting for this action to be answered. */
  requestId?: string;
  /** Only where the action does not already say: a notification, an unscoped window id. */
  monitorId?: string;
}

/**
 * An action on its way to a desktop, stamps included. An intersection rather than a wrapper
 * because the stamps travel on the action itself, and so that `type` still narrows it —
 * including the few actions that declare one of these fields as their own.
 */
export type DeliveredAction<A extends OSAction = OSAction> = A & ActionDeliveryStamp;

export function isWindowAction<A extends OSAction>(
  action: A,
): action is Extract<A, { type: `window.${string}` }> {
  return action.type.startsWith('window.');
}

// ============ Runtime Validation Helpers ============

export interface TableContentData {
  headers: string[];
  rows: string[][];
}

export interface IframeContentData {
  url: string;
  sandbox?: string;
}

const TEXT_RENDERERS: readonly string[] = ['markdown', 'html', 'text'];

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

function isTableContentData(value: unknown): value is TableContentData {
  if (!value || typeof value !== 'object') return false;
  const data = value as { headers?: unknown; rows?: unknown };
  return (
    isStringArray(data.headers) &&
    Array.isArray(data.rows) &&
    data.rows.every((row) => isStringArray(row))
  );
}

function isIframeContentData(value: unknown): value is string | IframeContentData {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object') return false;
  const data = value as { url?: unknown; sandbox?: unknown };
  return (
    typeof data.url === 'string' && (data.sandbox === undefined || typeof data.sandbox === 'string')
  );
}

function isComponentLayout(value: unknown): value is ComponentLayout {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as Record<string, unknown>).components)
  );
}

export function isWindowContentData(renderer: string, value: unknown): boolean {
  switch (renderer) {
    case 'markdown':
    case 'html':
    case 'text':
      return typeof value === 'string';
    case 'table':
      return isTableContentData(value);
    case 'component':
      return isComponentLayout(value);
    case 'iframe':
      return isIframeContentData(value);
    default:
      return value !== undefined;
  }
}

export function isContentUpdateOperationValid(
  renderer: string,
  operation: ContentUpdateOperation,
): boolean {
  switch (operation.op) {
    case 'append':
    case 'prepend':
      return TEXT_RENDERERS.includes(renderer) && typeof operation.data === 'string';
    case 'insertAt':
      return (
        TEXT_RENDERERS.includes(renderer) &&
        typeof operation.data === 'string' &&
        Number.isFinite(operation.position)
      );
    case 'replace':
      return isWindowContentData(renderer, operation.data);
    case 'clear':
      return true;
    default:
      return false;
  }
}

/** What `clear` leaves behind: always data the renderer itself accepts. */
function emptyContent(renderer: string): unknown {
  if (TEXT_RENDERERS.includes(renderer)) return '';
  switch (renderer) {
    case 'table':
      return { headers: [], rows: [] } satisfies TableContentData;
    case 'component':
      return { components: [] } satisfies ComponentLayout;
    case 'iframe':
      return '';
    default:
      return null;
  }
}

/**
 * The content a `window.updateContent` leaves a window with, or `null` when the renderer
 * cannot take the operation — in which case the window keeps what it has, renderer included.
 *
 * The only implementation, because both ends hold a copy of the content and the server's
 * replaces the client's on every resync. When each had its own rules they disagreed about
 * tables, so a window that looked fine turned into "Invalid table data" on reconnect.
 *
 * Whatever comes back is valid for the renderer it names. That is why the operation is
 * judged against the renderer being switched *to*, and why a refused operation does not
 * switch it.
 */
export function applyContentUpdate(
  current: WindowContent,
  {
    operation,
    renderer = current.renderer,
  }: Pick<WindowUpdateContentAction, 'operation' | 'renderer'>,
): WindowContent | null {
  if (!isContentUpdateOperationValid(renderer, operation)) {
    // Structured content cannot be added to, so a whole new value sent as an `append` can
    // only mean "show this". Not for text: there any string is a whole value, and an
    // `insertAt` with a bad position would erase the document it meant to add to.
    if (
      'data' in operation &&
      !TEXT_RENDERERS.includes(renderer) &&
      isWindowContentData(renderer, operation.data)
    ) {
      return { renderer, data: operation.data };
    }
    return null;
  }

  if (operation.op === 'clear') return { renderer, data: emptyContent(renderer) };
  if (operation.op === 'replace') return { renderer, data: operation.data };

  const added = operation.data as string;
  const text = typeof current.data === 'string' ? current.data : '';
  switch (operation.op) {
    case 'append':
      return { renderer, data: text + added };
    case 'prepend':
      return { renderer, data: added + text };
    case 'insertAt':
      return {
        renderer,
        data: text.slice(0, operation.position) + added + text.slice(operation.position),
      };
  }
}
