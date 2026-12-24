/** What the injected scripts read from and publish on an app frame's `window`. */
interface Window {
  /** The `window.yaar` namespace every SDK hangs its surface off. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each script owns its own key
  yaar: Record<string, any>;
  /** Set by the claude.ai Artifact viewer before any page script runs. */
  claude?: { use?: unknown };
  __YAAR_TOKEN__?: string;
  __YAAR_CONSOLE?: { level: string; args: unknown[]; timestamp: number }[];

  /** A long-press took the touch in progress: it is selecting text, not starting a pan. */
  __yaarTouchClaimed?: boolean;

  __yaarCaptureHandler?: (e: MessageEvent) => void;
  __yaarCaptureInstalled?: boolean;
  /** An app's own screenshot, from `defineApp({ onCapture })`. */
  __yaarCaptureProvider?: () => unknown;
}
