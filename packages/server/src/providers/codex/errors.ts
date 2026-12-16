/**
 * The Codex app-server's failure vocabulary, translated once.
 *
 * The mirror of `claude/errors.ts`, and Codex actually says *more* than Claude
 * does — it just said it into a `console.debug`. Four dedicated user-facing
 * channels (`warning`, `guardianWarning`, `configWarning`, `deprecationNotice`)
 * fell through the mapper's `default:` case; `account/rateLimits/updated` and
 * `model/rerouted` were listed in `IGNORED_METHODS` by name; and every turn
 * failure was reduced to `TurnError.message`, discarding the typed
 * `CodexErrorInfo` beside it and `additionalDetails` under it.
 *
 * The load-bearing one is `ErrorNotification.willRetry`. Every `error`
 * notification used to map to a terminal `StreamMessage`, which both latched the
 * turn closed in `StreamToEventMapper` *and* tripped the `done` short-circuit in
 * `CodexProvider`'s read loop — so a transient failure the app-server was about
 * to retry ended the turn, and the answer Codex went on to produce was never
 * read. `willRetry: true` is a {@link ProviderNotice} for exactly that reason.
 */

import type { ProviderNotice } from '../notice.js';
import { JsonRpcError } from './jsonrpc-ws-client.js';
import type { CodexErrorInfo, TurnError } from './types.js';

/**
 * JSON-RPC 2.0's reserved error codes, named for `StreamMessage.errorCode`.
 *
 * These are the only error codes there are to key on: `generated/` defines none
 * of its own, so app-server refuses a request with one of these and says which
 * case it was in the sentence. Prefixed so a consumer cannot confuse them with a
 * `CodexErrorInfo` code, which describes a failed *turn* rather than a refused request.
 */
export type JsonRpcErrorCode =
  | 'jsonrpc_parse_error'
  | 'jsonrpc_invalid_request'
  | 'jsonrpc_method_not_found'
  | 'jsonrpc_invalid_params'
  | 'jsonrpc_internal_error'
  | 'jsonrpc_server_error'
  | 'jsonrpc_error';

export function jsonRpcErrorCode(code: number): JsonRpcErrorCode {
  switch (code) {
    case -32700:
      return 'jsonrpc_parse_error';
    case -32600:
      return 'jsonrpc_invalid_request';
    case -32601:
      return 'jsonrpc_method_not_found';
    case -32602:
      return 'jsonrpc_invalid_params';
    case -32603:
      return 'jsonrpc_internal_error';
  }
  // The spec reserves -32000..-32099 for implementation-defined server errors.
  if (code <= -32000 && code >= -32099) return 'jsonrpc_server_error';
  return 'jsonrpc_error';
}

/** App-server's own wording for a thread it does not hold: `thread not found: <id>`, … */
const LOST_THREAD = /\bthread not (?:found|loaded)\b|\binvalid thread id\b/i;

/**
 * Whether a refused request means app-server no longer holds our thread — evicted
 * while the agent sat idle, or never loaded by this app-server process — so the
 * turn should resume it from its rollout rather than fail.
 *
 * By message, because the protocol gives this case no code of its own (see
 * {@link JsonRpcErrorCode}): the generic code it arrives with would match every
 * other malformed request too. Narrowed to a {@link JsonRpcError}, i.e. an answer
 * app-server actually gave. The test this replaced — `'thread'` or `'invalid'`
 * anywhere in any error — also took the client's own `Request timed out:
 * thread/start` for a lost thread.
 */
export function isLostThreadError(err: unknown): boolean {
  return err instanceof JsonRpcError && LOST_THREAD.test(err.rpcMessage);
}

/**
 * One sentence per string variant of `CodexErrorInfo`.
 *
 * Typed as a total `Record` over the string members so a `make codex-types`
 * regeneration that adds one breaks the build here rather than degrading to the
 * raw camelCase identifier. The object variants (`httpConnectionFailed` and
 * friends, which carry an `httpStatusCode`) are handled separately below —
 * they are a different shape, not a different code.
 */
type CodexErrorCode = Extract<CodexErrorInfo, string>;

const CODEX_ERROR_TEXT: Record<CodexErrorCode, string> = {
  contextWindowExceeded: 'The conversation exceeded the model context window.',
  sessionBudgetExceeded: 'The session budget was exhausted.',
  usageLimitExceeded: 'Your Codex usage limit is exhausted.',
  apiKeySpendLimitExceeded: 'The API key reached its spend limit.',
  projectSpendLimitExceeded: 'The project reached its spend limit.',
  organizationSpendLimitExceeded: 'The organization reached its spend limit.',
  gatewaySpendLimitExceeded: 'The gateway reached its spend limit.',
  rateLimitExceeded: 'The Codex API rate limit was hit.',
  flexUnavailable: 'The flex service tier is unavailable right now.',
  serverOverloaded: 'The Codex API is overloaded.',
  modelNotFound: 'The requested model was not found.',
  policyCapacityUnavailable: 'Policy-review capacity is unavailable right now.',
  inferenceHookDenied: 'An inference hook denied the request.',
  bioPolicy: 'The request was declined by the biosafety policy.',
  cyberPolicy: 'The request was declined by the cyber-activity policy.',
  misalignmentPolicyViolation: 'The request was declined by the misalignment policy.',
  tooManyDenials: 'The turn was stopped after too many denied actions.',
  internalServerError: 'The Codex API returned an internal server error.',
  unauthorized: 'Codex is not authenticated — run `codex login`.',
  badRequest: 'The Codex API rejected the request as malformed.',
  threadRollbackFailed: 'The thread could not be rolled back.',
  sandboxError: 'The sandbox failed to run the command.',
  other: 'Codex reported an unspecified error.',
};

/**
 * The sentence and the code for a `CodexErrorInfo`, in either of its two shapes.
 *
 * Returns null for a null/absent info so the caller falls back to
 * `TurnError.message`, which is the only thing that was ever read before.
 */
function describeErrorInfo(info: CodexErrorInfo | null | undefined): {
  text: string;
  code: string;
} | null {
  if (!info) return null;
  if (typeof info === 'string') {
    return { text: CODEX_ERROR_TEXT[info] ?? `Codex error: ${info}.`, code: info };
  }
  // The object variants are single-key wrappers: `{ httpConnectionFailed: { httpStatusCode } }`.
  const [code, payload] = Object.entries(info)[0] ?? [];
  if (!code) return null;
  const status = (payload as { httpStatusCode?: number | null } | undefined)?.httpStatusCode;
  const suffix = typeof status === 'number' ? ` (HTTP ${status})` : '';
  const readable: Record<string, string> = {
    httpConnectionFailed: 'The connection to the Codex API failed',
    responseStreamConnectionFailed: 'The response stream could not be opened',
    responseStreamDisconnected: 'The response stream disconnected',
    responseTooManyFailedAttempts: 'The request failed too many times',
    activeTurnNotSteerable: 'The active turn cannot be steered',
  };
  return { text: `${readable[code] ?? `Codex error: ${code}`}${suffix}.`, code };
}

/**
 * What a Codex turn failure should say, from every field that carries meaning.
 *
 * `codexErrorInfo` first, because it is the typed one and its sentence is
 * written for a human; `message` is the app-server's own prose and rides along
 * when it adds something the sentence does not; `additionalDetails` last. The
 * previous behaviour was `message` alone, falling back to the literal string
 * `'Turn failed'`.
 */
export function describeTurnError(
  err: TurnError | null | undefined,
  fallback: string,
): { text: string; code: string } {
  const info = describeErrorInfo(err?.codexErrorInfo);
  const parts: string[] = [];
  if (info) parts.push(info.text);
  // Don't say the same thing twice: the app-server frequently sets `message` to
  // a lowercase restatement of the code it already put in `codexErrorInfo`.
  if (err?.message && (!info || !info.text.toLowerCase().includes(err.message.toLowerCase()))) {
    parts.push(err.message);
  }
  if (err?.additionalDetails) parts.push(err.additionalDetails);
  // A misalignment block carries its own public explanation. Its `steer` (the
  // continuation prompt Codex offers) is not surfaced: YAAR has no confirm-and-resume
  // flow, and replaying it unasked would override the block.
  const explanation = err?.misalignment?.detailedExplanation;
  if (explanation && !parts.includes(explanation)) parts.push(explanation);
  return {
    text: parts.length ? parts.join(' ') : fallback,
    code: info?.code ?? 'turn_failed',
  };
}

/**
 * Every method {@link notificationNotice} knows about, quiet states included.
 *
 * The mapper needs this because a null from `notificationNotice` does **not**
 * mean "unknown": most of these are level signals whose quiet states say
 * nothing (`status: 'ready'`, a rate-limit gauge below its limit). Without the
 * set, a handled method's ordinary silence fell through to the mapper's
 * `console.debug('Unknown notification')` and read as unhandled.
 */
export const NOTICE_METHODS: ReadonlySet<string> = new Set([
  'warning',
  'guardianWarning',
  'configWarning',
  'deprecationNotice',
  'model/rerouted',
  'model/safetyBuffering/updated',
  'account/rateLimits/updated',
  'mcpServer/startupStatus/updated',
  'windows/worldWritableWarning',
]);

/**
 * The notice a non-item notification carries, or null when it is not about
 * trouble.
 *
 * Keyed by method rather than by a generated discriminated union so an
 * app-server newer than `providers/codex/generated/` degrades to "unhandled"
 * rather than to a crash — the same reasoning as the Claude side, and the reason
 * every field read below is optional. Anything answered here must also appear in
 * {@link NOTICE_METHODS}.
 *
 * Deliberately absent: `thread/compacted` (marked deprecated in the protocol in
 * favour of the `ContextCompaction` item type), `model/verification` and
 * `item/autoApprovalReview/*` (policy bookkeeping with no user-visible
 * consequence).
 */
export function notificationNotice(method: string, params: unknown): ProviderNotice | null {
  const p = (params ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

  switch (method) {
    // The app-server's own general-purpose warning channel.
    case 'warning': {
      const message = str(p.message);
      return message ? { level: 'warning', code: 'warning', text: message } : null;
    }

    case 'guardianWarning': {
      const message = str(p.message);
      return message ? { level: 'warning', code: 'guardian_warning', text: message } : null;
    }

    case 'configWarning': {
      const summary = str(p.summary);
      if (!summary) return null;
      const where = str(p.path) ? ` (${str(p.path)})` : '';
      const details = str(p.details) ? ` ${str(p.details)}` : '';
      return {
        level: 'warning',
        code: 'config_warning',
        text: `Codex config${where}: ${summary}${details}`,
      };
    }

    case 'deprecationNotice': {
      const summary = str(p.summary);
      if (!summary) return null;
      return {
        level: 'info',
        code: 'deprecation_notice',
        text: `${summary}${str(p.details) ? ` ${str(p.details)}` : ''}`,
      };
    }

    // Codex's counterpart to Claude's `model_refusal_fallback`: the turn was
    // silently moved to a different model, which changes the answer's character.
    case 'model/rerouted': {
      const from = str(p.fromModel) ?? 'the model';
      const to = str(p.toModel) ?? 'another model';
      const reason = str(p.reason) ? ` (${str(p.reason)})` : '';
      return {
        level: 'info',
        code: 'model_rerouted',
        text: `Codex rerouted this turn from ${from} to ${to}${reason}.`,
      };
    }

    // Emitted when a response is being buffered for safety review — the single
    // best explanation Codex offers for a turn that has gone quiet.
    case 'model/safetyBuffering/updated': {
      if (p.showBufferingUi !== true) return null;
      return {
        level: 'info',
        code: 'safety_buffering',
        text: 'Codex is buffering the response for safety review; output will arrive in a batch.',
      };
    }

    // A *rolling* snapshot that can ride many turns, so only the states that
    // actually blocked something are forwarded — see `rateLimitsNotice`.
    case 'account/rateLimits/updated':
      return rateLimitsNotice(p.rateLimits);

    // One of YAAR's own MCP servers failed to come up, which is why some verb is
    // about to be missing. `starting`/`ready`/`cancelled` say nothing.
    case 'mcpServer/startupStatus/updated': {
      if (p.status !== 'failed') return null;
      const name = str(p.name) ?? 'an MCP server';
      const reason = str(p.failureReason);
      const detail = str(p.error) ?? (reason ? reason : undefined);
      return {
        level: 'warning',
        code: 'mcp_server_failed',
        text: `MCP server ${name} failed to start${detail ? `: ${detail}` : '.'}`,
      };
    }

    case 'windows/worldWritableWarning': {
      const samples = Array.isArray(p.samplePaths) ? (p.samplePaths as unknown[]) : [];
      const extra = typeof p.extraCount === 'number' ? p.extraCount : 0;
      if (!samples.length && !extra) return null;
      const more = extra > 0 ? ` (+${extra} more)` : '';
      return {
        level: 'warning',
        code: 'world_writable',
        text: `World-writable paths on PATH weaken the sandbox: ${samples.slice(0, 3).join(', ')}${more}`,
      };
    }

    default:
      return null;
  }
}

/**
 * The notice a rate-limit snapshot carries — **only** when a limit was reached.
 *
 * `account/rateLimits/updated` is documented as a sparse rolling update: it
 * arrives with whatever the backend most recently reported, which on a busy
 * thread is often. `rateLimitReachedType` and `spendControlReached` are the two
 * fields that mean something *happened*; `usedPercent` alone is a gauge and
 * would be a per-request firehose, since this mapper holds no state to dedupe
 * against.
 */
function rateLimitsNotice(rateLimits: unknown): ProviderNotice | null {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  const r = rateLimits as {
    rateLimitReachedType?: string | null;
    spendControlReached?: boolean | null;
    primary?: { usedPercent?: number; resetsAt?: number | null } | null;
    credits?: { hasCredits?: boolean; unlimited?: boolean } | null;
  };
  const reached = r.rateLimitReachedType;
  const spend = r.spendControlReached === true;
  if (!reached && !spend) return null;

  const what = reached ? reached.replace(/_/g, ' ') : 'the configured spend control was reached';
  const resets = r.primary?.resetsAt
    ? ` Resets at ${new Date(r.primary.resetsAt * 1000).toISOString()}.`
    : '';
  const credits =
    r.credits && r.credits.unlimited !== true && r.credits.hasCredits === false
      ? ' No credits remaining.'
      : '';
  return {
    level: 'warning',
    code: reached ?? 'spend_control_reached',
    text: `Codex usage limit: ${what}.${credits}${resets}`,
  };
}
