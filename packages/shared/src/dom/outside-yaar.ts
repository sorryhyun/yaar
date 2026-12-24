interface HostingWindow {
  claude?: { use?: unknown };
  __YAAR_TOKEN__?: string;
}

/**
 * True when the page runs in the claude.ai Artifact viewer (Artifact Publisher's output).
 * The viewer defines `window.claude` before any page script runs; YAAR never does.
 */
export function isPublishedArtifact(): boolean {
  return (
    typeof window !== 'undefined' && typeof (window as HostingWindow).claude?.use === 'function'
  );
}

/**
 * True when no YAAR desktop hosts this page, so nothing answers its `/api` calls or
 * protocol requests. That is the claude.ai viewer, or a top window that holds no iframe
 * token, which is where an agent's headless browser loads a published page's HTML. A YAAR
 * window is an iframe of the desktop, and a dev preview opened on its own carries a token.
 *
 * Read per call: a token injected after the caller installed still counts.
 */
export function outsideYaar(): boolean {
  if (isPublishedArtifact()) return true;
  if (typeof window === 'undefined') return false;
  if (window.parent !== window || (window as HostingWindow).__YAAR_TOKEN__) return false;
  try {
    return !new URLSearchParams(window.location.search).get('__yaar_token');
  } catch {
    return true;
  }
}
