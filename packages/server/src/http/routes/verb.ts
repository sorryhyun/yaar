/**
 * Verb proxy route — exposes a subset of yaar:// verbs to iframe apps.
 *
 * POST /api/verb
 * Body: { verb, uri, payload? }
 * Returns: JSON envelope: { ok: true, data } or { ok: false, error }
 *
 * Access restricted to permissions declared in the app's app.json.
 * Apps without explicit permissions get no verb access.
 * Iframe token auth is reused (X-Iframe-Token header).
 */

import { expandBraceUri } from '@yaar/shared';
import { errorResponse, jsonResponse, parseJsonBody, type EndpointMeta } from '../utils.js';
import { initRegistry } from '../../handlers/index.js';
import { NoActiveSessionError } from '../../handlers/utils.js';
import { isEmptyLinkList, textWithoutNotes, type VerbResult } from '../../lib/verb-result.js';
import type { InvokePayload, Verb, VerbOptions } from '../../handlers/uri-registry.js';
import { invokeSources, resolveInvokeSources } from '../../handlers/storage-copy.js';
import {
  namesSelf,
  requireApp,
  requireBundle,
  requirePermission,
  requireStream,
  resolvePrincipal,
  resolveSelf,
  resolveShorthandUri,
  type Principal,
} from '../access.js';
import { subscriptionRegistry } from '../subscriptions.js';
import { applyPreviewFault } from '../preview-faults.js';
import {
  isValidSharedKey,
  MAX_SHARED_VALUE_BYTES,
  sharedValueUri,
  windowSharedStore,
} from '../window-shared.js';
import { parseAgentStreamUri } from '../../streams/agent-stream.js';
import { getSessionHub } from '../../session/session-hub.js';
import { runWithAgentContext } from '../../agents/agent-context.js';
import { compactVerbPayload, shouldLogVerb } from '../../lib/format-verb-log.js';
import type { SessionId } from '../../session/types.js';
import { createLogger } from '../../observability/log.js';
import { NOT_FOUND_CATEGORY } from '../../logging/types.js';

const log = createLogger('verb');

export const PUBLIC_ENDPOINTS: EndpointMeta[] = [
  {
    method: 'POST',
    path: '/api/verb',
    response: 'JSON',
    description:
      'Execute a yaar:// verb from an iframe app. Body: `{ verb, uri, payload? }`, where an ' +
      'invoke `payload` may be an array of payloads to run against the same URI in order ' +
      '(stops at the first failure). One URI per call — brace expansion is MCP-only and is ' +
      'refused here. Restricted to allowed URI prefixes.',
  },
  {
    method: 'POST',
    path: '/api/verb/subscribe',
    response: 'JSON',
    description:
      'Subscribe/unsubscribe to reactive verb URI updates. Body: `{ uri, action: "subscribe" | "unsubscribe", subscriptionId?, mode?: "change" | "stream", kinds?: string[] }`. `mode: "stream"` pushes typed frames with payloads instead of bare change pings.',
  },
  {
    method: 'POST',
    path: '/api/verb/shared',
    response: 'JSON',
    description:
      'Read or write a value shared by every copy of the calling app window (one per connected desktop). Body: `{ action: "get" | "set", key, value? }`. Answers `{ value, rev }` (`rev: 0` when unset) or `{ rev }` for a set. Copies watch a key by subscribing to `yaar://windows/self/shared/{key}`.',
  },
];

const VALID_VERBS: Verb[] = ['describe', 'read', 'list', 'invoke', 'delete'];

interface VerbRequest {
  verb?: string;
  uri?: string;
  /** One payload, or a list to invoke against the same URI in order (`InvokePayload`). */
  payload?: InvokePayload;
}

interface SharedRequest {
  action?: 'get' | 'set';
  key?: unknown;
  value?: unknown;
}

/** The SDK's spelling for watching a shared key; rewritten to the window's own URI. */
const SHARED_SUBSCRIBE_PATTERN = /^yaar:\/\/windows\/self\/shared\/([^/]+)$/;

/**
 * The key both copies of a window agree on.
 *
 * A token minted by `window.create` carries the raw window id and one minted by a restore
 * or reconnect carries the scoped handle, and the two copies of one window can hold one
 * of each. Resolved through the session's handle map so they meet on the same entry.
 */
function sharedWindowKey(principal: {
  sessionId: string;
  windowId: string;
  monitorId?: string;
}): string {
  const handleMap = getSessionHub().get(principal.sessionId)?.windowState.handleMap;
  return handleMap?.resolve(principal.windowId, principal.monitorId) ?? principal.windowId;
}

interface SubscribeRequest {
  uri?: string;
  action?: 'subscribe' | 'unsubscribe';
  subscriptionId?: string;
  /** `'change'` (default) = bare ping; `'stream'` = typed frames with payloads. */
  mode?: 'change' | 'stream';
  /** Stream-only: narrow delivery to these frame kinds. */
  kinds?: string[];
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Transform a VerbResult into a standard JSON envelope for iframe apps.
 *
 * There is no brace-expansion case to handle. Expansion is `handlers/index.ts`'s
 * `exec` wrapper, which only the MCP tools go through; this door dispatches the URI
 * verbatim, so `formatBatchResults`' interleaved `--- uri ---` headers never reach
 * here. The branch that sniffed for them was dead, and coupled to that helper's
 * string format by nothing but convention. A brace URI is now refused at the door
 * with a pointed message rather than reaching the registry as an unknown one.
 */
export function toEnvelope(result: VerbResult): Record<string, unknown> {
  const textItems: Array<{ type: 'text'; text: string }> = [];
  const images: Array<{ data: string; mimeType: string }> = [];
  const links: Array<{
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
    kind?: string;
    version?: string;
    size?: number;
    modifiedAt?: string;
  }> = [];

  for (const c of result.content) {
    switch (c.type) {
      case 'text':
        textItems.push(c);
        break;
      case 'image': {
        const img = c as { data: string; mimeType: string };
        images.push({ data: img.data, mimeType: img.mimeType });
        break;
      }
      case 'resource': {
        const res = c.resource as { text?: string };
        if (res.text) textItems.push({ type: 'text', text: res.text });
        break;
      }
      case 'resource_link': {
        const link = c as {
          uri: string;
          name: string;
          description?: string;
          mimeType?: string;
          kind?: string;
          version?: string;
          size?: number;
          modifiedAt?: string;
        };
        links.push({
          uri: link.uri,
          name: link.name,
          ...(link.description ? { description: link.description } : {}),
          ...(link.mimeType ? { mimeType: link.mimeType } : {}),
          ...(link.kind ? { kind: link.kind } : {}),
          ...(link.version ? { version: link.version } : {}),
          ...(link.size !== undefined ? { size: link.size } : {}),
          ...(link.modifiedAt ? { modifiedAt: link.modifiedAt } : {}),
        });
        break;
      }
    }
  }

  if (result.isError) {
    const errorTexts = textItems.map((t) => t.text);
    // A refusal's typed half (`busy: true` from a persona `message`) is what lets a caller
    // branch without matching the sentence, so it rides the error envelope as `details`.
    return result.structuredContent !== undefined
      ? { ok: false, error: errorTexts.join('\n'), details: result.structuredContent }
      : { ok: false, error: errorTexts.join('\n') };
  }

  // Resource links → return as array of navigable link objects. An empty list is an empty
  // array rather than the `(empty)` placeholder string: a caller that maps over a listing
  // shouldn't have to special-case "no children" as text.
  if (links.length > 0 || isEmptyLinkList(result)) {
    const envelope: Record<string, unknown> = { ok: true, data: links };
    if (images.length > 0) envelope.images = images;
    return envelope;
  }

  // Lossless structured payload (app object/array returns) → hand the typed value
  // straight to the caller instead of re-parsing the (possibly truncated) text block.
  if (result.structuredContent !== undefined) {
    const envelope: Record<string, unknown> = { ok: true, data: result.structuredContent };
    if (images.length > 0) envelope.images = images;
    return envelope;
  }

  // One block is one value, so it may be JSON. Several are an app's own shaping (one block a
  // file, then a closing note), so they are text, and all of it. Notes are not the result:
  // counted here, a note ahead of a plain-text result used to replace it.
  const body = textWithoutNotes(textItems, result);
  const envelope: Record<string, unknown> = {
    ok: true,
    data: body.length > 1 ? body.map((t) => t.text).join('\n') : tryParseJson(body[0]?.text ?? ''),
  };
  if (images.length > 0) envelope.images = images;
  return envelope;
}

/**
 * The prelude both verb doors share: read the JSON body, then resolve the caller.
 *
 * Kept to exactly what the two doors agree on. Everything past this point differs and
 * stays at its own door — the main door admits an anonymous caller for `describe`
 * (metadata only) and refuses it for everything else, while the subscribe door never
 * admits one and carries its own stream/bundle carve-outs. Folding those in would
 * produce one helper answering "may this caller in?" two different ways depending on a
 * flag, which is the drift this is meant to end rather than relocate.
 */
async function openVerbDoor<T>(
  req: Request,
  url: URL,
): Promise<{ body: T; principal: Principal } | Response> {
  const body = await parseJsonBody<T>(req);
  if (body instanceof Response) return body;

  const principal = resolvePrincipal(req, url);
  if (principal instanceof Response) return principal;

  return { body, principal };
}

export async function handleVerbRoutes(req: Request, url: URL): Promise<Response | null> {
  if (url.pathname === '/api/verb/shared' && req.method === 'POST') {
    // A few bytes over the value cap for the envelope; the store re-checks the value.
    const body = await parseJsonBody<SharedRequest>(req, {
      maxBytes: MAX_SHARED_VALUE_BYTES + 1024,
    });
    if (body instanceof Response) return body;
    const resolved = resolvePrincipal(req, url);
    if (resolved instanceof Response) return resolved;
    const principal = requireApp(resolved);
    if (principal instanceof Response) return principal;
    if (!isValidSharedKey(body.key)) {
      return errorResponse('Invalid "key": 1-64 characters of A-Z a-z 0-9 . _ -', 400);
    }
    // Granted to every app (`permissionsAllow`); the window is the token's, never the URI's.
    const denied = requirePermission(
      principal,
      `yaar://windows/self/shared/${body.key}`,
      body.action === 'set' ? 'invoke' : 'read',
    );
    if (denied) return denied;
    const faulted = await applyPreviewFault(
      principal,
      {
        targets: [`yaar://windows/self/shared/${body.key}`],
        verb: body.action === 'set' ? 'invoke' : 'read',
      },
      req,
      'error',
    );
    if (faulted) return faulted;
    const windowKey = sharedWindowKey(principal);

    if (body.action === 'get') {
      const stored = windowSharedStore.get(principal.sessionId, windowKey, body.key);
      return jsonResponse(stored ?? { value: null, rev: 0 });
    }
    if (body.action === 'set') {
      if (body.value === undefined) return errorResponse('Missing "value"', 400);
      const bytes = Buffer.byteLength(JSON.stringify(body.value), 'utf-8');
      let rev: number;
      try {
        rev = windowSharedStore.set(principal.sessionId, windowKey, body.key, body.value, bytes);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err), 413);
      }
      subscriptionRegistry.notifyChange(sharedValueUri(windowKey, body.key), principal.sessionId);
      return jsonResponse({ rev });
    }
    return errorResponse('Invalid "action". Must be "get" or "set".', 400);
  }

  if (url.pathname === '/api/verb/subscribe' && req.method === 'POST') {
    const opened = await openVerbDoor<SubscribeRequest>(req, url);
    if (opened instanceof Response) return opened;
    const { body } = opened;

    // This door has no anonymous tier at all: every branch below keys a subscription
    // by the caller's token, window and session.
    const principal = requireApp(opened.principal);
    if (principal instanceof Response) return principal;

    if (body.action === 'unsubscribe') {
      if (!body.subscriptionId) {
        return errorResponse('Missing "subscriptionId" for unsubscribe', 400);
      }
      subscriptionRegistry.unsubscribe(body.subscriptionId);
      return jsonResponse({ ok: true });
    }

    if (body.action === 'subscribe') {
      if (!body.uri || typeof body.uri !== 'string') {
        return errorResponse('Missing or invalid "uri" field', 400);
      }

      // Scheme-less spelling, resolved before anything reads the URI — the gate below,
      // the two stream carve-outs that test its prefix, and the registry that stores it
      // as a subscription *key*. Without this a shorthand subscribe would 403 (no
      // permission matches a scheme-less string), and a permission broad enough to admit
      // one anyway would key the subscription under a string no producer ever notifies
      // with, so it would simply never fire.
      const uri = resolveShorthandUri(body.uri);

      // A window's own shared value, keyed under the window's real URI so the shared
      // door's `set` pings reach it. The gate is the ordinary read, which every app holds.
      const sharedKey = uri.match(SHARED_SUBSCRIBE_PATTERN)?.[1];
      if (sharedKey !== undefined) {
        if (body.mode === 'stream' || !isValidSharedKey(sharedKey)) {
          return errorResponse('Invalid shared-value subscription', 400);
        }
        const denied = requirePermission(principal, uri, 'read');
        if (denied) return denied;
        const faulted = await applyPreviewFault(
          principal,
          { targets: [uri], verb: 'read' },
          req,
          'error',
        );
        if (faulted) return faulted;
        const subscriptionId = subscriptionRegistry.subscribe(
          principal.token,
          principal.windowId,
          principal.sessionId,
          sharedValueUri(sharedWindowKey(principal), sharedKey),
        );
        return jsonResponse({ subscriptionId });
      }

      const mode = body.mode === 'stream' ? 'stream' : 'change';
      const kinds = Array.isArray(body.kinds)
        ? body.kinds.filter((k): k is string => typeof k === 'string')
        : undefined;

      // Streaming a sensitive source is gated on the capability that *produces* it,
      // not a plain `read` permission on the resource. `yaar://agents/{id}/stream`
      // is a live transcript, so it takes the `streams:["agents"]`
      // declaration — and the session agent's own stream is shielded outright, since
      // it is the tier that drives the user's real browser. `yaar://dev/*` progress
      // rides the yaar-dev door (the same gate its producer sits behind). Everything
      // else — including a plain change ping, still a subscription to the resource's
      // state — goes through the same read gate as reading it.
      const agentStreamId = mode === 'stream' ? parseAgentStreamUri(uri) : null;
      if (agentStreamId) {
        const pool = getSessionHub().get(principal.sessionId)?.getPool();
        const sessionAgentId = pool?.agentPool.getSessionAgent()?.instanceId;
        if (sessionAgentId && sessionAgentId === agentStreamId) {
          return errorResponse('The session agent stream is not subscribable by apps', 403);
        }
        const denied = requireStream(principal, 'agents');
        if (denied) return denied;
      } else if (mode === 'stream' && uri.startsWith('yaar://dev/')) {
        const denied = requireBundle(principal, 'yaar-dev');
        if (denied) return denied;
      } else {
        const denied = requirePermission(principal, uri, 'read');
        if (denied) return denied;
      }

      // Resolve `self` → real appId so notifyChange() (which fires with real
      // appId URIs) reaches subscriptions made from inside the app's iframe.
      // `resolveSelf` leaves the URI alone when there is no appId to expand
      // against, so what is left bearing `self` is a token that cannot name one.
      const subscribeUri = resolveSelf(uri, principal.appId);
      if (namesSelf(subscribeUri)) {
        return errorResponse('Cannot resolve "self": no appId in iframe token', 403);
      }
      const faulted = await applyPreviewFault(
        principal,
        { targets: [uri, subscribeUri], verb: 'read' },
        req,
        'error',
      );
      if (faulted) return faulted;

      const subscriptionId = subscriptionRegistry.subscribe(
        principal.token,
        principal.windowId,
        principal.sessionId,
        subscribeUri,
        mode,
        kinds,
      );
      return jsonResponse({ subscriptionId });
    }

    return errorResponse('Invalid "action". Must be "subscribe" or "unsubscribe".', 400);
  }

  if (url.pathname !== '/api/verb' || req.method !== 'POST') {
    return null;
  }

  const opened = await openVerbDoor<VerbRequest>(req, url);
  if (opened instanceof Response) return opened;
  const { body, principal } = opened;

  const verb = body.verb as Verb;
  if (!verb || !VALID_VERBS.includes(verb)) {
    return errorResponse(`Invalid verb. Must be one of: ${VALID_VERBS.join(', ')}`, 400);
  }

  if (!body.uri || typeof body.uri !== 'string') {
    return errorResponse('Missing or invalid "uri" field', 400);
  }

  // The scheme is optional here for the same reason it is at the MCP door: the two doors
  // dispatching identical strings identically is the invariant, and an app that borrows a
  // URI out of an agent's message should not find it spelled in a dialect this door
  // rejects. Resolved before every gate below, so `requirePermission` and the registry
  // see one canonical form. Apps drive this door from compiled code, so the saving is
  // nil — the agreement is the point.
  const uri = resolveShorthandUri(body.uri);

  // Brace expansion lives in the MCP `exec` wrapper (handlers/index.ts); this door
  // dispatches the URI verbatim. So `yaar://storage/{a,b}` used to reach the registry
  // as a literal URI and come back as "No handler registered for …", which points an
  // app at the wrong problem entirely. Say what the asymmetry actually is, and name
  // the batching this door *does* support.
  if (expandBraceUri(uri).length > 1) {
    return errorResponse(
      `Brace expansion is MCP-only — "${uri}" is not a URI this endpoint can resolve. ` +
        'Send one call per URI, or (for invoke) an array payload to run several payloads ' +
        'against the same URI in order.',
      400,
    );
  }

  // This endpoint is the *app* door, so a caller presenting no iframe token gets
  // nothing but `describe`, which is metadata-only. That carve-out is the one
  // reason this door does not simply call `requireApp` in its prelude.
  if (verb !== 'describe') {
    const app = requireApp(principal);
    if (app instanceof Response) return app;
  }

  const denied = requirePermission(principal, uri, verb);
  if (denied) return denied;

  // `invoke { action: 'copy' | 'extract' | 'compress', from }` reads one URI and writes
  // another, so the write permission checked above covers only half of it. Without this an
  // app permitted to write its own storage could name any source and pull the bytes in — a
  // read grant for the whole tree, spelled as a write (or as an archive of it). Each source
  // is checked under the same rules as reading it directly; these actions add no authority,
  // only a cheaper route.
  //
  // `invokeSources` is shared with the handlers that implement them (handlers/storage-copy.ts)
  // so the field this gate reads and the field they act on cannot drift apart. It covers
  // both payload axes: a batched invoke is N calls the registry runs without coming back
  // through this door, so checking only the object form would make the array form the bypass.
  if (verb === 'invoke') {
    const copies = invokeSources(body.payload);
    if ('error' in copies) return errorResponse(copies.error, 400);
    for (const from of copies.sources) {
      const deniedSource = requirePermission(principal, from, 'read');
      if (deniedSource) return deniedSource;
    }
  }

  const tokenEntry: Extract<Principal, { kind: 'app' }> | null =
    principal.kind === 'app' ? principal : null;

  // Resolve `self` → real appId from iframe token. Anything still naming `self`
  // afterwards is a caller with no appId to expand against — `describe` from an
  // anonymous caller, or a plain (non-app) iframe window.
  const resolvedUri = resolveSelf(uri, tokenEntry?.appId);
  if (namesSelf(resolvedUri)) {
    return errorResponse('Cannot resolve "self": no appId in iframe token', 403);
  }

  // A copy's `from` is the second URI this door dispatches, and it needs the same
  // expansion the target just got: the gate above resolves `self` on both sides, but
  // the handler receives the payload verbatim, so an unexpanded source went looking for
  // an app literally named `self`. That made the copy asymmetric — an app could import
  // *into* its own storage and not export back out of it — which is the whole of what
  // devtools was missing to hand a project file to another app.
  const payload = resolveInvokeSources(body.payload, tokenEntry?.appId);

  // A devtools preview's fault rules (features/window/preview-faults.ts). Past every gate
  // above, so a call the app may not make still answers with its real refusal.
  if (tokenEntry) {
    const faulted = await applyPreviewFault(
      tokenEntry,
      { targets: [uri, resolvedUri], verb },
      req,
      'envelope',
    );
    if (faulted) return faulted;
  }

  // Log to session logs. Data-plane verbs (an app's proxied fetch) and the devtools
  // console poll are skipped; the rest are summarized — see lib/format-verb-log.ts.
  //
  // The call is logged here and its result once dispatch returns, so the pair brackets
  // the work. Both halves resolve the logger through the same `verbLog` binding: a log
  // holding the intent of every app-initiated call and the outcome of none is the shape
  // this route had before, and app calls are the bulk of a busy session's entries.
  // Resolved per use, not bound once: on the retry path below the session did not exist
  // when this route started, so a logger captured up front would be null for exactly the
  // calls that took the slow path.
  const wantsVerbLog = Boolean(tokenEntry?.sessionId) && shouldLogVerb(resolvedUri, body.payload);
  const verbLog = () =>
    wantsVerbLog ? (getSessionHub().get(tokenEntry!.sessionId!)?.getSessionLogger() ?? null) : null;
  const verbLabel = `iframe:${tokenEntry?.appId ?? 'unknown'}`;

  // Dispatch to ResourceRegistry — run within agent context so that handlers
  // (e.g. installApp) can resolve the session via getSessionId() for permission dialogs.
  const registry = initRegistry();
  const sessionId = tokenEntry?.sessionId as SessionId | undefined;
  // The calling iframe's own window pins the monitor it acts on. Without it the
  // context carries no monitor, and everything downstream that scopes by
  // `getMonitorId()` — window creation, raw window-ID resolution — falls back to
  // monitor 0: an app launched from monitor 1's dock would open on monitor 0.
  //
  // The token records that monitor at mint time. Re-deriving it from the window id is
  // only a fallback (older tokens), and a lossy one: raw ids repeat across monitors, so
  // the lookup is ambiguous for any app open on two of them and then yields nothing.
  const callerWindowId = tokenEntry?.windowId;
  const monitorId =
    tokenEntry?.monitorId ??
    (sessionId && callerWindowId
      ? getSessionHub().get(sessionId)?.windowState.getMonitorForWindow(callerWindowId)
      : undefined);
  // The same pair goes on both log entries: an iframe call has no agent to attribute it
  // to, and the app id in `verbLabel` is ambiguous for an app open on two monitors.
  const verbCaller = { windowId: callerWindowId, monitorId };
  verbLog()?.logVerbCall(
    verbLabel,
    { verb, uri: resolvedUri, ...compactVerbPayload(body.payload) },
    verbCaller,
  );
  // For `read`, the payload IS the read options — `window.yaar.read(uri, { missingOk: true })`
  // and the `lines` / `pattern` filters an MCP caller has always had. This door dropped the
  // 4th argument entirely before, so an app could name a read option but never send one, and
  // `appStorage.readJsonOr` had no way to say that an absent file was the expected answer.
  // For `list` it is the sort/order/range an MCP caller has; no default page here — an app
  // asking for a folder gets all of it unless it names a range.
  // The array form is already refused for a non-invoke verb inside `execute`.
  const options =
    (verb === 'read' || verb === 'list') && payload && !Array.isArray(payload)
      ? (payload as VerbOptions)
      : undefined;
  const dispatch = () => {
    const execute = () => registry.execute(verb, resolvedUri, payload, options);
    return sessionId
      ? runWithAgentContext(
          {
            agentId: `iframe:${tokenEntry?.appId ?? 'unknown'}`,
            sessionId,
            monitorId,
            windowId: callerWindowId,
            appId: tokenEntry?.appId,
            // Read off the *validated token*, never the request body: `systemApp` is a
            // bundled `kind: "system"` app's declared identity (`getAppMeta`), so an app
            // can no more forge it than it can forge the token. It is what lets the
            // registry's session-principal gate admit a system app — the same widening
            // `requirePermission` has always applied to `yaar://session/*`.
            systemApp: tokenEntry?.systemApp,
          },
          execute,
        )
      : execute();
  };

  // The envelope, not the raw `VerbResult`: what a replay needs is what the app was
  // actually handed. Heavy ones (an image's base64, a large read) move to the session's
  // blob store rather than inlining — see logging/blobs.ts.
  const dispatchAndLog = async (): Promise<Record<string, unknown>> => {
    const startedAt = Date.now();
    const result = await dispatch();
    const envelope = toEnvelope(result);
    verbLog()?.logVerbResult(
      verbLabel,
      envelope,
      {
        durationMs: Date.now() - startedAt,
        // `notFound` still logs as an error — the app asked for something and did not get it —
        // but carries the category that keeps it out of the session's failure tally. Absence is
        // a routine answer, and counting it made a clean first launch read as dozens of errors.
        // Apps compiled before `missingOk` existed still send a plain read, so this half of the
        // fix is what makes their logs honest without a recompile.
        ...(result.isError
          ? { isError: true, ...(result.notFound ? { errorCategory: NOT_FOUND_CATEGORY } : {}) }
          : {}),
      },
      verbCaller,
    );
    return envelope;
  };

  try {
    return jsonResponse(await dispatchAndLog());
  } catch (err) {
    if (err instanceof NoActiveSessionError && sessionId) {
      // An app's iframe boots on its own clock: a session-scoped verb can land before
      // the desktop's WebSocket has registered the session (first load after a server
      // start) or while it reconnects. The session reappears under the same id moments
      // later, so hold the request and try once more rather than failing the app's
      // first paint — apps bake their SDK in at compile time, so a client-side retry
      // alone would never reach apps compiled before it existed.
      //
      // Wait *here*, only for a verb that actually asked for the session. Waiting up
      // front (before dispatch) taxed every verb the missing session had no bearing
      // on: `yaar://apps` and `yaar://storage` need no session at all, yet Market Apps
      // paid the full timeout on each one just because its token named an absent id.
      if (await getSessionHub().waitFor(sessionId)) {
        try {
          return jsonResponse(await dispatchAndLog());
        } catch (retryErr) {
          if (!(retryErr instanceof NoActiveSessionError)) {
            const message = retryErr instanceof Error ? retryErr.message : 'Verb execution failed';
            return errorResponse(message, 500);
          }
        }
      }
    }
    // The session never arrived — the desktop's socket is gone (it stops reconnecting
    // after a handful of tries) or the session was evicted. Say so as a retryable 503;
    // the SDK backs off a couple of times in case a reconnect is still in flight.
    if (err instanceof NoActiveSessionError) {
      log.warn('call names a session the hub does not hold — is the desktop connected?', {
        verb,
        uri: resolvedUri,
        appId: tokenEntry?.appId ?? 'unknown',
        sessionId: sessionId ?? '(none)',
      });
      return jsonResponse({ ok: false, error: err.message, retryable: true }, 503);
    }
    const message = err instanceof Error ? err.message : 'Verb execution failed';
    return errorResponse(message, 500);
  }
}
