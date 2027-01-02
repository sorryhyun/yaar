/**
 * Model capability tiers — the mapping between an app's declared `agentType`,
 * the Claude model id it runs on, and the Codex equivalent.
 *
 * A leaf module, not part of `profiles/index.ts`: the barrel pulls in every
 * profile and, through them, the MCP and handler graph. Tier resolution is a
 * pure lookup that `app-agent.ts` and callers should be able to reach without
 * that weight.
 */

import { isFableMode } from '../../config/env.js';

/** Map short agentType names to full model identifiers. */
export const AGENT_TYPE_MODELS: Record<string, string> = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-6',
  opus: 'claude-opus-5-6',
};

/** The monitor agent's model in fable mode (`FABLE=1`). */
export const FABLE_MODEL = 'claude-fable-5-2';

/**
 * The one model every Codex agent runs on — monitor, app agents and sub-agents alike, fable
 * mode or not. Astra 6.3 is Codex's top tier and the only one whose `input_modalities` include
 * `audio`; a voice turn routed to an agent on any other tier would have its audio silently
 * replaced by a placeholder (`strip_unsupported_media` in codex core), so the tiers below the
 * monitor no longer map to Sol and Luna. `CODEX_MIN_VERSION` is the first CLI whose bundled
 * catalog lists this model.
 */
export const CODEX_MODEL = 'gpt-6.3-astra';

/** The monitor agent's model under Codex. Same as every other Codex agent's. */
export const CODEX_MONITOR_MODEL = CODEX_MODEL;

/**
 * The model an agent below the monitor runs on. Identity outside fable mode; inside
 * it, every such agent is pinned to Opus — whatever its app declared, including an
 * explicit sub-agent `model` override.
 */
export function subordinateModel(model: string | undefined): string | undefined {
  return isFableMode() ? AGENT_TYPE_MODELS.opus : model;
}

/** Resolve an app's `agentType` to the model its agent runs on. */
export function resolveAgentModel(agentType?: string): string | undefined {
  // App agents default to the Sonnet capability tier. Keep that default explicit
  // so Codex can translate it to Luna explicitly instead of omitting `model`
  // from thread/start and inheriting the shared app-server default.
  if (!agentType) return subordinateModel(AGENT_TYPE_MODELS.sonnet);
  return subordinateModel(AGENT_TYPE_MODELS[agentType] ?? agentType); // allow full model ID as fallback
}

/**
 * Map a Claude capability tier to the model it runs on under Codex. Every tier — Fable, Opus,
 * Sonnet, Haiku — is Astra ({@link CODEX_MODEL}). Naming it, rather than returning undefined,
 * keeps the request explicit instead of inheriting whatever the shared app-server booted with.
 * An id that names no Claude tier stays undefined, falling back to that default (also Astra).
 */
export function claudeModelToCodex(model?: string): string | undefined {
  if (!model) return undefined;
  if (/fable|opus|sonnet|haiku/.test(model)) return CODEX_MODEL;
  return undefined;
}
