/**
 * What the injected iframe scripts share about reaching YAAR's backend.
 *
 * The important one is {@link connectApi}. Token discovery used to have three
 * spellings: `verb-sdk` read the `__yaar_token` URL param and back-filled
 * `window.__YAAR_TOKEN__`, `storage-sdk` read the param into a local and
 * preferred the global at call time, and `fetch-proxy` read *only* the global,
 * once, at install. That last one worked solely because `verb-sdk` was listed
 * before it at both injection sites and back-filled the global it reads — reorder
 * the list and cross-origin fetches lost their token silently. One semantics for
 * all three (read the param, prefer the live global at call time) removes the
 * ordering contract rather than documenting it.
 *
 * Each script is bundled on its own, so each has its own copy of everything here:
 * module state is per script, and nothing may run before the script's `installOnce`.
 */

/** The `window.yaar` namespace every SDK hangs its surface off. */
export function yaarNamespace(): Window['yaar'] {
  window.yaar = window.yaar || {};
  return window.yaar;
}

export interface ApiConnection {
  /**
   * The backend the SDK talks to. App-origin isolation serves an app from a sibling
   * loopback origin, and `__yaar_api` carries the desktop origin so the app's `/api`
   * calls cross the boundary deliberately. Absent (bundled apps, isolation off) it
   * stays `''` and every call built on it is relative, as before.
   */
  base: string;
  /** `base`'s origin, or `''`. */
  origin: string;
  /**
   * The app's iframe token. Read at call time, not at install time, so a token injected
   * after the script still reaches the requests the script makes. The injected global
   * wins; the URL param is the fallback for a compiled app that boots before anything
   * is injected.
   */
  token(): string;
  /** `extra` with the token added; a JSON caller passes its own `Content-Type` in. */
  headers(extra?: Record<string, string>): Record<string, string>;
}

export function connectApi(): ApiConnection {
  let urlToken = '';
  let base = '';
  let origin = '';
  try {
    const params = new URLSearchParams(location.search);
    urlToken = params.get('__yaar_token') || '';
    // Back-fill the global for anything that reads it directly (app code, an
    // older compiled-in script). Never overwrite: an injected token is the
    // fresher of the two.
    if (urlToken && !window.__YAAR_TOKEN__) window.__YAAR_TOKEN__ = urlToken;
    const api = params.get('__yaar_api');
    if (api && /^https?:\/\/[a-zA-Z0-9.:_-]+$/.test(api)) {
      base = api.replace(/\/$/, '');
      try {
        origin = new URL(base).origin;
      } catch {
        // No origin to recognise; calls through `base` still work.
      }
    }
  } catch {
    // No location to read: relative calls, and whatever token is injected.
  }

  const token = () => window.__YAAR_TOKEN__ || urlToken;
  return {
    base,
    origin,
    token,
    headers(extra = {}) {
      const t = token();
      if (t) extra['X-Iframe-Token'] = t;
      return extra;
    },
  };
}

/** The JSON envelope `/api/fetch` and `yaar://http` both answer with. */
export interface ProxyPayload {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  bodyEncoding?: string;
}

/** Rebuilds a real `Response` from the envelope, decoding a base64 body back to bytes. */
export function responseFromProxyPayload(data: ProxyPayload): Response {
  let body: BodyInit | null = data.body;
  if (data.status === 204 || data.status === 205 || data.status === 304) {
    // `new Response` throws on any body with these statuses, the envelope's '' included.
    body = null;
  } else if (data.bodyEncoding === 'base64') {
    const bin = atob(data.body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    body = bytes.buffer;
  }
  return new Response(body, {
    status: data.status,
    statusText: data.statusText,
    headers: data.headers,
  });
}

/**
 * Reads the error envelope off a failed REST response and rejects with its message,
 * falling back to the status text when the body is not JSON.
 */
export function throwJsonError(res: Response, fallback: string): Promise<never> {
  return res
    .json()
    .catch(() => ({ error: res.statusText }))
    .then((err: { error?: string }) => {
      throw new Error(err.error || fallback);
    });
}
