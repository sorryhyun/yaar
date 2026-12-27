/**
 * Fault rules for devtools preview windows — make a preview's own verb and HTTP calls fail,
 * stall, hang, or answer with a mocked response, so an app's error, loading and success paths
 * can be exercised without breaking, or depending on, the thing it talks to.
 *
 * Enforced on the server, at the doors the iframe's calls arrive through (`/api/verb*`,
 * `/api/fetch`; see `http/preview-faults.ts`), rather than by patching `window.fetch` from
 * an eval. A page-side wrapper works for calls made after it is installed, but dies with
 * every reload, so it can never reach the calls an app makes while it boots: the "first
 * load fails" case most worth testing. And it would have to dig the `yaar://` URI out of a
 * request body, where here the door already holds it resolved.
 *
 * Scoped like `app_eval` (`isPreviewWindow`): rules can only be set on a preview, and they
 * match only calls whose iframe token names that window — re-checked as a preview on every
 * call — so an installed app's traffic cannot be touched. They outlive a close of the
 * preview, because devtools refreshes a preview onto each new build by re-creating it under
 * the same id; they last until cleared or the session ends (`WindowStateRegistry.faults`).
 */

import { STATUS_CODES } from 'node:http';
import { ok, okJson, error, type VerbResult } from '../../lib/verb-result.js';
import type { Verb } from '../../handlers/uri-registry.js';
import type { WindowStateRegistry } from '../../session/window-state.js';
import { isPreviewWindow } from './app-protocol.js';

export type PreviewFaultKind = 'fail' | 'delay' | 'hang' | 'respond';

export interface PreviewFaultRule {
  /** A `yaar://` URI or an http(s) URL; `*` matches any run of characters, `/` included. */
  match: string;
  kind: PreviewFaultKind;
  /** yaar:// rules only: restrict to these verbs. Absent means every verb. */
  verbs?: Verb[];
  /**
   * `fail`: the HTTP status the door answers with (default 500 verb, 502 fetch), which the
   * app sees as a thrown error. `respond` to a fetch: the status of the `Response` the app
   * gets (default 200), errors included.
   */
  status?: number;
  /** `fail`: the error message the app sees. */
  error?: string;
  /** `fail` on a verb: answer as a retryable 503, which the verb SDK retries before giving up. */
  retryable?: boolean;
  /** `respond` to a fetch: defaults to the standard text for `status`. */
  statusText?: string;
  /** `respond` to a fetch: response headers. */
  headers?: Record<string, string>;
  /**
   * `respond`: to a verb, the data the call resolves to. To a fetch, the response body — a
   * string as is, null or absent as an empty one, anything else as JSON.
   */
  body?: unknown;
  /** `respond` to a fetch: `body` is base64 of the bytes. */
  bodyEncoding?: 'base64';
  /** `delay`: how long to stall before the call proceeds. `fail`, `respond`: before it answers. */
  delayMs?: number;
  /** Stop matching after this many hits — `times: 1` fails the first call and lets the retry through. */
  times?: number;
  /** How many calls this rule has caught so far. */
  hits: number;
}

export const MAX_FAULT_RULES = 32;
const MAX_PATTERN_LENGTH = 2048;
const VERBS: readonly Verb[] = ['describe', 'read', 'list', 'invoke', 'delete'];
const KINDS: readonly PreviewFaultKind[] = ['fail', 'delay', 'hang', 'respond'];
const MAX_BODY_CHARS = 256 * 1024;
/** Statuses a `Response` may not carry a body with. */
const NULL_BODY_STATUSES: readonly number[] = [204, 205, 304];

/** Every rule field, with the kinds it means something to. */
const FIELD_KINDS: Record<keyof PreviewFaultRule, readonly PreviewFaultKind[]> = {
  match: KINDS,
  kind: KINDS,
  verbs: KINDS,
  delayMs: KINDS,
  times: KINDS,
  // Ignored on the way in: it is in what a read-back returns, and a caller edits that and
  // sends it back.
  hits: KINDS,
  status: ['fail', 'respond'],
  error: ['fail'],
  retryable: ['fail'],
  statusText: ['respond'],
  headers: ['respond'],
  body: ['respond'],
  bodyEncoding: ['respond'],
};
/** The `respond` fields that describe an HTTP response, which a verb call does not get. */
const HTTP_ONLY_FIELDS = ['status', 'statusText', 'headers', 'bodyEncoding'] as const;

/** What a door knows about the call it is about to make. */
export interface FaultTarget {
  /**
   * Every spelling of the call's target worth matching: the URI as the app wrote it and as
   * the door resolved it (`yaar://apps/self/…` → the real app id), or the request URL.
   */
  targets: string[];
  /** The yaar verb, for verb doors. Absent for an HTTP fetch. */
  verb?: Verb;
}

/** What `/api/fetch` answers for a `respond` rule: the payload a real proxied fetch gives. */
export function mockedFetchPayload(rule: PreviewFaultRule) {
  const { body } = rule;
  const status = rule.status ?? 200;
  const isJson = body !== undefined && body !== null && typeof body !== 'string';
  const headers = new Headers(rule.headers);
  if (isJson && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: rule.statusText ?? STATUS_CODES[status] ?? '',
    headers: Object.fromEntries(headers.entries()),
    body: isJson ? JSON.stringify(body) : (body ?? ''),
    ...(rule.bodyEncoding ? { bodyEncoding: rule.bodyEncoding } : {}),
  };
}

function globToRegExp(pattern: string): RegExp {
  const body = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${body}$`);
}

/**
 * The first live rule that catches this call, with its hit counted. Rules are tried in the
 * order they were given, so a narrow rule placed before a broad one wins.
 *
 * `canRespond` is false at a door whose answer is not the app's data (a subscription id, a
 * shared value's revision): a `respond` rule passes those by, since `yaar://*` would otherwise
 * hand the SDK a mocked read where it expects its own bookkeeping.
 */
export function takeMatchingFault(
  rules: readonly PreviewFaultRule[],
  { targets, verb }: FaultTarget,
  canRespond = true,
): PreviewFaultRule | undefined {
  for (const rule of rules) {
    if (rule.kind === 'respond' && !canRespond) continue;
    if (rule.times !== undefined && rule.hits >= rule.times) continue;
    const isVerbRule = rule.match.startsWith('yaar://');
    // A verb rule never catches a fetch, and an http rule never catches a verb: the two
    // namespaces cannot collide, but a bare `*` would otherwise catch everything twice over.
    if (isVerbRule !== (verb !== undefined)) continue;
    if (rule.verbs && verb && !rule.verbs.includes(verb)) continue;
    const re = globToRegExp(rule.match);
    if (!targets.some((t) => re.test(t))) continue;
    rule.hits++;
    return rule;
  }
  return undefined;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/**
 * The `respond` fields of a rule, checked here so that a value the iframe could not build a
 * `Response` from is refused by name instead of surfacing as a TypeError inside the app.
 */
function parseRespondFields(
  o: Record<string, unknown>,
  at: string,
): Partial<PreviewFaultRule> | { error: string } {
  const out: Partial<PreviewFaultRule> = {};
  if ((o.match as string).startsWith('yaar://')) {
    const field = HTTP_ONLY_FIELDS.find((f) => o[f] !== undefined);
    if (field) {
      return {
        error:
          `${at}.${field} only applies to an http(s) match: a verb call resolves to \`body\` ` +
          'itself. Use kind "fail" for a verb error.',
      };
    }
  }
  if (o.status !== undefined) {
    if (!isNonNegativeInt(o.status) || o.status < 200 || o.status > 599) {
      return { error: `${at}.status must be an HTTP status (200-599) on a "respond" rule.` };
    }
    out.status = o.status;
  }
  if (o.statusText !== undefined) {
    if (typeof o.statusText !== 'string' || !/^[\t\x20-\x7e\x80-\xff]*$/.test(o.statusText)) {
      return { error: `${at}.statusText must be a single-line Latin-1 string.` };
    }
    out.statusText = o.statusText;
  }
  if (o.headers !== undefined) {
    const h = o.headers;
    if (
      !h ||
      typeof h !== 'object' ||
      Array.isArray(h) ||
      Object.values(h).some((v) => typeof v !== 'string')
    ) {
      return { error: `${at}.headers must be an object of string values.` };
    }
    try {
      new Headers(h as Record<string, string>);
    } catch (err) {
      return { error: `${at}.headers: ${err instanceof Error ? err.message : String(err)}` };
    }
    out.headers = h as Record<string, string>;
  }
  if (o.body !== undefined) {
    if (o.body !== null && NULL_BODY_STATUSES.includes(out.status ?? 200)) {
      return { error: `${at}.body must be left out: a ${out.status} response has no body.` };
    }
    const size = (typeof o.body === 'string' ? o.body : JSON.stringify(o.body)).length;
    if (size > MAX_BODY_CHARS) {
      return { error: `${at}.body is ${size} characters; the limit is ${MAX_BODY_CHARS}.` };
    }
    out.body = o.body;
  }
  if (o.bodyEncoding !== undefined) {
    if (o.bodyEncoding !== 'base64') return { error: `${at}.bodyEncoding must be "base64".` };
    try {
      if (typeof o.body !== 'string') throw new Error('not a string');
      atob(o.body);
    } catch {
      return { error: `${at}.body must be a base64 string when bodyEncoding is "base64".` };
    }
    out.bodyEncoding = 'base64';
  }
  return out;
}

/** Validate a caller's rule list. Each refusal names the rule and the field. */
export function parseFaultRules(raw: unknown): { rules: PreviewFaultRule[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: '"rules" must be an array (pass [] to clear).' };
  if (raw.length > MAX_FAULT_RULES) {
    return { error: `At most ${MAX_FAULT_RULES} fault rules per window (got ${raw.length}).` };
  }
  const rules: PreviewFaultRule[] = [];
  for (const [i, r] of raw.entries()) {
    const at = `rules[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r))
      return { error: `${at} must be an object.` };
    const o = r as Record<string, unknown>;
    if (typeof o.match !== 'string' || !o.match || o.match.length > MAX_PATTERN_LENGTH) {
      return { error: `${at}.match must be a non-empty string (a yaar:// URI or http(s) URL).` };
    }
    if (!/^(yaar|https?):\/\//.test(o.match)) {
      return {
        error:
          `${at}.match "${o.match}" must start with yaar://, http:// or https://. A ` +
          'same-origin relative fetch never leaves the iframe through a door this can watch.',
      };
    }
    if (typeof o.kind !== 'string' || !KINDS.includes(o.kind as PreviewFaultKind)) {
      return { error: `${at}.kind must be one of ${KINDS.join(', ')}.` };
    }
    const kind = o.kind as PreviewFaultKind;
    for (const field of Object.keys(o)) {
      if (o[field] === undefined) continue;
      if (!Object.hasOwn(FIELD_KINDS, field)) {
        return {
          error:
            `${at}.${field} is not a rule field. Fields: ` +
            `${Object.keys(FIELD_KINDS)
              .filter((f) => f !== 'hits')
              .join(', ')}.`,
        };
      }
      const kinds = FIELD_KINDS[field as keyof PreviewFaultRule];
      if (!kinds.includes(kind)) {
        const named = kinds.map((k) => `"${k}"`).join(' or ');
        return { error: `${at}.${field} only applies to a ${named} rule.` };
      }
    }
    const rule: PreviewFaultRule = { match: o.match, kind, hits: 0 };
    if (o.verbs !== undefined) {
      if (!o.match.startsWith('yaar://')) {
        return { error: `${at}.verbs only applies to a yaar:// match.` };
      }
      if (!Array.isArray(o.verbs) || !o.verbs.every((v) => VERBS.includes(v as Verb))) {
        return { error: `${at}.verbs must be an array of ${VERBS.join(', ')}.` };
      }
      rule.verbs = o.verbs as Verb[];
    }
    if (kind === 'respond') {
      const fields = parseRespondFields(o, at);
      if ('error' in fields) return { error: fields.error as string };
      Object.assign(rule, fields);
    } else if (o.status !== undefined) {
      if (!isNonNegativeInt(o.status) || o.status < 400 || o.status > 599) {
        return { error: `${at}.status must be an HTTP error status (400-599) on a "fail" rule.` };
      }
      rule.status = o.status;
    }
    if (o.error !== undefined) {
      if (typeof o.error !== 'string') return { error: `${at}.error must be a string.` };
      rule.error = o.error.slice(0, 1000);
    }
    if (o.retryable !== undefined) {
      if (typeof o.retryable !== 'boolean') return { error: `${at}.retryable must be a boolean.` };
      rule.retryable = o.retryable;
    }
    if (o.delayMs !== undefined) {
      if (!isNonNegativeInt(o.delayMs)) {
        return { error: `${at}.delayMs must be a non-negative integer.` };
      }
      rule.delayMs = o.delayMs;
    }
    if (o.times !== undefined) {
      if (!isNonNegativeInt(o.times) || o.times === 0) {
        return { error: `${at}.times must be a positive integer.` };
      }
      rule.times = o.times;
    }
    if (rule.kind === 'delay' && rule.delayMs === undefined) {
      return { error: `${at}: a "delay" rule needs delayMs.` };
    }
    rules.push(rule);
  }
  return { rules };
}

/**
 * Handle app_faults: set, clear or report the fault rules of a devtools preview window.
 *
 * `rules` replaces the whole list (`[]` clears it); omitting it reports the current list
 * with each rule's hit count, which is how a caller learns whether the app made the call
 * it meant to break at all.
 */
export function handlePreviewFaults(
  windowState: WindowStateRegistry,
  windowId: string,
  payload: Record<string, unknown>,
): VerbResult {
  const win = windowState.getWindow(windowId);
  if (!win) return error(`Window "${windowId}" not found.`);
  if (win.content.renderer !== 'iframe') return error(`Window "${windowId}" is not an iframe app.`);
  if (!isPreviewWindow(win)) {
    return error(
      `app_faults is refused for window "${windowId}": it is not a devtools preview. ` +
        'Fault injection is allowed only in the throwaway preview windows devtools builds ' +
        'from source (window id "devtools-preview-{projectId}").',
    );
  }

  if (payload.rules === undefined) {
    return okJson({ rules: windowState.getWindowFaults(win.id, undefined, isPreviewWindow) });
  }
  const parsed = parseFaultRules(payload.rules);
  if ('error' in parsed) return error(parsed.error);
  windowState.setWindowFaults(win.id, parsed.rules);
  return ok(
    parsed.rules.length === 0
      ? `Cleared the fault rules of "${windowId}".`
      : `Set ${parsed.rules.length} fault rule(s) on "${windowId}". They apply to the ` +
          "preview iframe's own verb and cross-origin fetch calls until replaced or cleared " +
          '— a reload, or a re-created preview under the same id, keeps them.',
  );
}
