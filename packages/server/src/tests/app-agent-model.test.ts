import { describe, expect, it } from 'bun:test';
// Import the concrete modules rather than the `profiles/index.js` barrel — the
// barrel is what four other files stub with `mock.module`, and depending on it
// here is what made this file's result depend on the runner's isolation.
//
// `appStateKeys` is read from the app's built `dist/protocol.json`, which CI
// never produces (it builds shared + compiler, not the apps). The
// `materialize-app-protocols` preload (bunfig.toml `[test] preload`) regenerates
// it from source before any test file loads — early enough to beat the TTL cache
// in `listApps()`, which a per-file `beforeAll` here could not (another file in
// the shared --parallel process may cache the empty manifest first).
import { buildAppAgentProfile } from '../agents/profiles/app-agent/index.js';
import { claudeModelToCodex } from '../agents/profiles/model-tiers.js';

describe('app agent model selection', () => {
  it('defaults apps without agentType to Sonnet (Astra on Codex)', async () => {
    const profile = await buildAppAgentProfile('dock');

    expect(profile.model).toBe('claude-sonnet-5-6');
    expect(claudeModelToCodex(profile.model)).toBe('gpt-6.3-astra');
    expect(profile.appStateKeys).toEqual([
      'agents',
      'appearance',
      'display',
      'nowIso',
      'tokenUsage',
      'weather',
    ]);
  });

  it('preserves an explicit Opus app tier (Astra on Codex)', async () => {
    const profile = await buildAppAgentProfile('devtools');

    expect(profile.model).toBe('claude-opus-5-6');
    expect(claudeModelToCodex(profile.model)).toBe('gpt-6.3-astra');
  });

  it('maps every Claude tier to Astra — the one Codex model that takes audio', () => {
    for (const tier of ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'haiku']) {
      expect(claudeModelToCodex(tier)).toBe('gpt-6.3-astra');
    }
  });

  it('leaves an id that names no Claude tier to the app-server default', () => {
    expect(claudeModelToCodex('some-other-model')).toBeUndefined();
    expect(claudeModelToCodex(undefined)).toBeUndefined();
  });
});
