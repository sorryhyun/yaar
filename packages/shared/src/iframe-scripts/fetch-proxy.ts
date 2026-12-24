/**
 * Fetch proxy for iframe apps.
 *
 * Overrides window.fetch so cross-origin requests are routed through
 * POST /api/fetch, which enforces the domain allowlist.
 * Same-origin and relative URLs pass through to the real fetch, and so does everything
 * outside YAAR (a published claude.ai Artifact), where no /api/fetch exists to proxy through.
 */
import { outsideYaar } from '../dom/index.js';
import { installOnce } from './install-once.js';
import { connectApi, responseFromProxyPayload } from './prelude.js';

export function install(): void {
  if (!installOnce('__yaarFetchProxyInstalled')) return;
  const api = connectApi();

  const realFetch = window.fetch.bind(window);

  // Extract sessionId from URL params for domain permission dialogs
  let sessionId = '';
  try {
    const raw = new URLSearchParams(location.search).get('sessionId') || '';
    if (/^[a-zA-Z0-9_-]+$/.test(raw)) sessionId = raw;
  } catch {
    // No location to read.
  }

  // Add X-Iframe-Token to same-origin requests for route restriction
  function addTokenHeader(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const token = api.token();
    if (!token) return realFetch(input, init);
    const newInit = Object.assign({}, init || {});
    const headers = new Headers(newInit.headers || {});
    headers.set('X-Iframe-Token', token);
    newInit.headers = headers;
    return realFetch(input, newInit);
  }

  const proxiedFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // A published page's host serves its own HTML for /api/fetch, so the proxy could only
    // fail there. The browser's own fetch is all there is: CORS and the host's CSP decide.
    if (outsideYaar()) return realFetch(input, init);

    let url: string;
    if (input instanceof Request) {
      url = input.url;
    } else {
      url = String(input);
    }

    // Self-contained URLs carry their own bytes. There is nothing to proxy, and a
    // data: URL's origin parses as the string "null" — so the cross-origin check
    // below would classify it as an external site and POST the entire base64
    // payload to /api/fetch, which rejects it without an iframe token and, with
    // one, would round-trip megabytes to decode a string the app already holds.
    // realFetch rather than addTokenHeader: there is no request to authorize.
    if (/^(data|blob):/i.test(url)) {
      return realFetch(input, init);
    }

    // Relative URLs and same-origin — pass through with token header
    if (url.startsWith('/') || url.startsWith('./') || url.startsWith('../')) {
      return addTokenHeader(input, init);
    }
    try {
      const parsed = new URL(url, location.origin);
      // The desktop API origin is trusted infrastructure, not an external site:
      // the verb/storage SDKs address it absolutely when this app is isolated, so
      // pass it through with the token header rather than routing it back through
      // the proxy (which would wrap our own /api/fetch call and never terminate).
      if (parsed.origin === location.origin || (api.origin && parsed.origin === api.origin)) {
        return addTokenHeader(input, init);
      }
    } catch {
      return addTokenHeader(input, init);
    }

    // Cross-origin — route through proxy
    const method = (init && init.method) || (input instanceof Request ? input.method : 'GET');
    let headers: Record<string, string> = {};
    if (init && init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } else if (Array.isArray(init.headers)) {
        init.headers.forEach((pair) => {
          headers[pair[0]] = pair[1];
        });
      } else {
        headers = Object.assign({}, init.headers as Record<string, string>);
      }
    } else if (input instanceof Request) {
      input.headers.forEach((v, k) => {
        headers[k] = v;
      });
    }

    // Redirect mode. Only 'manual' is worth forwarding — the server defaults to
    // 'follow', and 'error' has no representation on the proxy path, so it is left
    // to fall back to 'follow' rather than being silently mistranslated.
    const redirect = (init && init.redirect) || (input instanceof Request ? input.redirect : null);

    let bodyPromise: Promise<string | undefined>;
    if (init && init.body != null) {
      if (typeof init.body === 'string') {
        bodyPromise = Promise.resolve(init.body);
      } else {
        bodyPromise = new Response(init.body).text();
      }
    } else if (input instanceof Request && method !== 'GET' && method !== 'HEAD') {
      bodyPromise = input.text();
    } else {
      bodyPromise = Promise.resolve(undefined);
    }

    return bodyPromise
      .then((bodyStr) => {
        const payload: Record<string, unknown> = { url: url, method: method, headers: headers };
        if (bodyStr !== undefined) payload.body = bodyStr;
        if (sessionId) payload.sessionId = sessionId;
        if (redirect === 'manual') payload.redirect = 'manual';

        return realFetch(api.base + '/api/fetch', {
          method: 'POST',
          headers: api.headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(payload),
        });
      })
      .then((proxyRes) => {
        if (!proxyRes.ok) {
          return proxyRes.json().then((err) => {
            throw new Error(err.error || 'Fetch proxy error: ' + proxyRes.status);
          });
        }
        return proxyRes.json();
      })
      .then(responseFromProxyPayload);
  };
  window.fetch = proxiedFetch as typeof window.fetch;
}
