/** What the injected scripts read from and publish on an app frame's `window`. */
interface Window {
  /** The `window.yaar` namespace every SDK hangs its surface off. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each script owns its own key
  yaar: Record<string, any>;
  /** Set by the claude.ai Artifact viewer before any page script runs. */
  claude?: { use?: unknown };
  __YAAR_TOKEN__?: string;
  /** The console-capture buffer, served over the app protocol as the state key `__console`. */
  __YAAR_CONSOLE?: { level: string; args: unknown[]; timestamp: number }[];

  /** app.json's `"links"`. The compiler emits it for every app, empty or not. */
  __yaar_links__?: unknown;
  /** Set once `defineApp` has registered: an app is running here, not a plain document. */
  __yaarAppRegistered?: boolean;
  /** Opt-outs an app sets to have its own `window.open`, or its frame navigated. */
  __yaarAllowPopups?: boolean;
  __yaarAllowFrameNavigation?: boolean;
  /** The protocol without a desktop; only on a page running outside YAAR. */
  yaarApp?: Record<string, (...args: never[]) => unknown>;
  /** A long-press took the touch in progress: it is selecting text, not starting a pan. */
  __yaarTouchClaimed?: boolean;

  __yaarCaptureHandler?: (e: MessageEvent) => void;
  __yaarCaptureInstalled?: boolean;
  /** An app's own screenshot, from `defineApp({ onCapture })`. */
  __yaarCaptureProvider?: () => unknown;
}
