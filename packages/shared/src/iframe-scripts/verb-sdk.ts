/**
 * Verb SDK for iframe apps.
 *
 * Provides window.yaar verb methods (invoke, read, list, describe, delete)
 * that dispatch to POST /api/verb with the iframe token header.
 * Uses the same yaar:// URI pattern the agent uses via MCP.
 */
import { APP_MSG } from '../app-protocol.js';
import { installOnce } from './install-once.js';
import {
  connectApi,
  responseFromProxyPayload,
  yaarNamespace,
  type ProxyPayload,
} from './prelude.js';

/** What `/api/verb` answers with. */
interface VerbEnvelope {
  ok?: boolean;
  data?: unknown;
  images?: unknown;
  error?: string;
  details?: unknown;
  retryable?: boolean;
}

type SubscriptionCallback = (update: unknown) => void;

export function install(): void {
  if (!installOnce('__yaarVerbInstalled')) return;
  const yaar = yaarNamespace();
  const api = connectApi();

  function jsonHeaders() {
    return api.headers({ 'Content-Type': 'application/json' });
  }

  // An app's iframe boots on its own clock: it can fire session-scoped verbs before
  // the desktop's WebSocket has registered the session (first load after a server
  // start), or after the session was evicted while the socket was down. The server
  // answers those with a retryable 503, and the session reappears under the same id
  // the moment the frontend (re)connects — so wait and try again instead of handing
  // the app an error it would render as "empty".
  //
  // Keep this short: the server already parks a session-scoped verb until the session
  // shows up, and only 503s once that wait times out. Each retry therefore pays that
  // full wait again, so a long ladder here multiplies into tens of seconds of hanging
  // whenever the session is gone for good (desktop socket closed, session evicted).
  // Two attempts cover a reconnect still in flight (the frontend retries every 3s).
  const RETRY_DELAYS_MS = [1000, 3000];

  function callVerb(verb: string, uri: string, payload?: unknown, attempt = 0): Promise<unknown> {
    const body: Record<string, unknown> = { verb: verb, uri: uri };
    if (payload !== undefined) body.payload = payload;
    return fetch(api.base + '/api/verb', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(body),
    }).then((res) => {
      return res.json().then((envelope: VerbEnvelope) => {
        if (res.status === 503 && envelope.retryable && attempt < RETRY_DELAYS_MS.length) {
          return new Promise((resolve) => {
            setTimeout(resolve, RETRY_DELAYS_MS[attempt]);
          }).then(() => {
            return callVerb(verb, uri, payload, attempt + 1);
          });
        }
        if (!res.ok) throw new Error(envelope.error || 'Verb call failed');
        if (!envelope.ok) {
          const verbErr: Error & { details?: unknown } = new Error(envelope.error || 'Verb error');
          // The refusal's typed half (e.g. { busy: true, personaId }), when the server gave one.
          if (envelope.details !== undefined) verbErr.details = envelope.details;
          throw verbErr;
        }
        if (envelope.images) return { data: envelope.data, images: envelope.images };
        return envelope.data;
      });
    });
  }

  yaar.invoke = (uri: string, payload?: unknown) => callVerb('invoke', uri, payload);
  // `read` takes options — the same 4th argument an MCP caller has always had
  // (`lines`, `pattern`, `pdfText`, …) plus `missingOk`, which answers an absent
  // file with null instead of an error. Dropping the argument here is what forced
  // `appStorage.readJsonOr` to declare "absence is fine" only to itself, above a
  // failure the session had already recorded.
  yaar.read = (uri: string, options?: unknown) => callVerb('read', uri, options);
  yaar.list = (uri: string) => callVerb('list', uri);
  yaar.describe = (uri: string) => callVerb('describe', uri);
  yaar.delete = (uri: string) => callVerb('delete', uri);

  /** Live subscriptions, by the id the server assigned. */
  const subscriptions: Record<string, SubscriptionCallback> = {};

  window.addEventListener('message', (e) => {
    if (!e.data) return;
    // Change ping: callback gets the URI string, app re-reads the resource.
    if (e.data.type === APP_MSG.subscriptionUpdate) {
      const id = e.data.subscriptionId;
      if (subscriptions[id]) {
        try {
          subscriptions[id](e.data.uri);
        } catch {
          // the app's own bug
        }
      }
      return;
    }
    // Stream frame: callback gets the whole frame ({ uri, seq, kind, data, ts }).
    if (e.data.type === APP_MSG.streamFrame) {
      const sid = e.data.subscriptionId;
      if (subscriptions[sid]) {
        try {
          subscriptions[sid](e.data.frame);
        } catch {
          // the app's own bug
        }
      }
      return;
    }
  });

  // Register a subscription and route its server-assigned id to a callback.
  // `body` carries the mode ('change' for subscribe, 'stream' for stream).
  function openSubscription(
    uri: string,
    callback: SubscriptionCallback,
    body: Record<string, unknown>,
  ): Promise<() => Promise<void>> {
    body.uri = uri;
    body.action = 'subscribe';
    return fetch(api.base + '/api/verb/subscribe', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(body),
    })
      .then((res) => {
        return res.json();
      })
      .then((data) => {
        if (data.error) throw new Error(data.error);
        const serverId = data.subscriptionId;
        subscriptions[serverId] = callback;
        return function unsubscribe() {
          delete subscriptions[serverId];
          return fetch(api.base + '/api/verb/subscribe', {
            method: 'POST',
            headers: jsonHeaders(),
            body: JSON.stringify({ action: 'unsubscribe', subscriptionId: serverId }),
          }).then(() => {});
        };
      });
  }

  yaar.subscribe = (uri: string, callback: SubscriptionCallback) => {
    return openSubscription(uri, callback, { mode: 'change' });
  };

  // Stream a URI: same endpoint and unsubscriber shape as subscribe(), but the
  // server pushes typed frames with payloads instead of bare change pings.
  // opts.kinds narrows delivery to the listed frame kinds.
  yaar.stream = (uri: string, onFrame: SubscriptionCallback, opts?: { kinds?: string[] }) => {
    const body: Record<string, unknown> = { mode: 'stream' };
    if (opts && Array.isArray(opts.kinds)) body.kinds = opts.kinds;
    return openSubscription(uri, onFrame, body);
  };

  // Values shared by every copy of this window (one per connected desktop). The raw
  // transport under @bundled/yaar's createSharedSignal, which owns ordering and echo
  // suppression; watch a key with subscribe('yaar://windows/self/shared/' + key).
  function callShared(body: Record<string, unknown>): Promise<unknown> {
    return fetch(api.base + '/api/verb/shared', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify(body),
    }).then((res) => {
      return res.json().then((data) => {
        if (!res.ok || data.error) throw new Error(data.error || 'Shared value call failed');
        return data;
      });
    });
  }
  yaar.shared = {
    get: (key: string) => callShared({ action: 'get', key: key }),
    set: (key: string, value: unknown) => callShared({ action: 'set', key: key, value: value }),
  };

  yaar.fetch = (url: string, options?: { method?: string; headers?: unknown; body?: unknown }) => {
    const payload: Record<string, unknown> = { url: url };
    if (options) {
      if (options.method) payload.method = options.method;
      if (options.headers) payload.headers = options.headers;
      if (options.body) payload.body = options.body;
    }
    return window.yaar
      .invoke('yaar://http', payload)
      .then((data: string | ProxyPayload) =>
        responseFromProxyPayload(typeof data === 'string' ? JSON.parse(data) : data),
      );
  };
}
