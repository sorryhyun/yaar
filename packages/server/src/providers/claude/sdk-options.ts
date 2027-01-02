/**
 * Builds the Claude Agent SDK `Options` for one turn.
 *
 * Owns the three things a turn's options are assembled from: the tool/model
 * identity carried by `TransportOptions`, the per-agent MCP server set, and the
 * scrubbed environment the spawned CLI process runs in. Turn and lifecycle
 * management stay in the provider.
 */

import type { Options as SDKOptions } from '@anthropic-ai/claude-agent-sdk';
import type { EscapeGuardRecord, TransportOptions } from '../types.js';
import { getToolNames, getMcpToken } from '../../mcp/index.js';
import {
  getStorageDir,
  resolveClaudeBinPath,
  buildClaudeEnv,
  CLAUDE_STATIC_SDK_OPTIONS,
} from '../../config.js';
import { buildMcpServerSet } from '../mcp-servers.js';
import { createEscapeRepairHook } from './escape-hook.js';
import { subordinateModel } from '../../agents/profiles/model-tiers.js';

/** Inputs to the SDK options builder for one turn. */
export interface SDKOptionsRequest {
  /** Session id to resume (undefined = fresh conversation). */
  resumeSession?: string;
  /** The turn's transport options — supplies prompt/model/agent/tool identity. */
  options: TransportOptions;
  /** The controller to bind to the process this turn's stream spawns. */
  abortController: AbortController;
  /**
   * Where the `PreToolUse` repair hook reports what it fixed. The hook runs in
   * an SDK callback with no route to the session logger, so the provider takes
   * the record and puts it on the message stream instead.
   */
  onEscapeGuard: (record: EscapeGuardRecord) => void;
}

/**
 * Get SDK options for queries.
 */
export function buildSDKOptions({
  resumeSession,
  options,
  abortController,
  onEscapeGuard,
}: SDKOptionsRequest): SDKOptions {
  const { systemPrompt, agentId, allowedTools } = options;

  // Only enable builtin tools if allowedTools includes them (or is unfiltered)
  const effectiveAllowed = allowedTools ?? getToolNames();
  const builtinTools: SDKOptions['tools'] = [];
  if (!allowedTools || allowedTools.includes('WebSearch')) {
    builtinTools.push('WebSearch');
  }

  // Build MCP server configs — only include servers needed by allowedTools.
  // This prevents the 'app' MCP server from being connected for monitor agents.
  const neededServers = new Set<string>();
  for (const tool of effectiveAllowed) {
    const m = tool.match(/^mcp__(\w+)__/);
    if (m) neededServers.add(m[1]);
  }

  // Authorization is transport auth (this process is one YAAR spawned). X-Agent-Token
  // is the principal: a credential minted for this agent alone, which the server maps
  // back to its id. The agent id itself is never sent — asserting it in a header is
  // what let any agent claim to be the session agent.
  const mcpHeaders: Record<string, string> = {
    Authorization: `Bearer ${getMcpToken()}`,
  };
  const { servers, agentToken } = buildMcpServerSet(agentId, (name) => neededServers.has(name));
  if (agentToken) {
    mcpHeaders['X-Agent-Token'] = agentToken;
  }

  const mcpServerConfigs = Object.fromEntries(
    servers.map(({ name, url }) => [
      name,
      {
        type: 'http' as const,
        url,
        headers: mcpHeaders,
      },
    ]),
  );
  if (!allowedTools || allowedTools.includes('Task')) {
    builtinTools.push('Task');
  }
  if (!allowedTools || allowedTools.includes('Artifact')) {
    builtinTools.push('Artifact');
  }
  if (!allowedTools || allowedTools.includes('Read')) {
    builtinTools.push('Read');
  }

  const claudeBin = resolveClaudeBinPath();

  return {
    // Static hardening/policy + spawned-CLI env live in config/providers/claude.ts.
    ...CLAUDE_STATIC_SDK_OPTIONS,
    env: buildClaudeEnv(),
    abortController,
    ...(claudeBin ? { pathToClaudeCodeExecutable: claudeBin } : {}),
    systemPrompt,
    // `||`, not `??`: an empty model string falls back to the default, as it
    // did when callers patched the model in with `if (options.model)`. A turn with
    // no model is never the monitor's, so fable mode lifts the default to Opus.
    model: options.model || subordinateModel('claude-sonnet-5-6'),
    resume: resumeSession,
    cwd: getStorageDir(),
    tools: builtinTools,
    allowedTools: effectiveAllowed,
    mcpServers: mcpServerConfigs,
    // Repairs escape-depth mistakes in tool arguments before the call runs.
    // Registering any hook flips the SDK's `hasBidirectionalNeeds()` to true;
    // that only governs whether `Query.streamInput()` closes stdin when it
    // drains, and the provider deliberately never calls `streamInput` (it
    // pushes into the long-lived channel instead — see `steer`'s doc comment
    // in session-provider.ts), so nothing here depends on which way it lands.
    hooks: { PreToolUse: [{ hooks: [createEscapeRepairHook(onEscapeGuard)] }] },
  };
}
