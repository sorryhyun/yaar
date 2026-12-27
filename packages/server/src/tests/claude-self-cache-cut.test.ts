/**
 * Applying a `remove_cache` in the middle of a turn.
 *
 * The provider stops the CLI after the step that asked, moves the conversation to a
 * rewritten fork and continues there. From outside it must stay one turn, and nothing
 * sent to the agent while no stream is up may be lost:
 *
 * 1. one terminal, and the continuation — not the turn's prompt — on the fork
 * 2. a steer the stopped CLI never showed the model rides the continuation; one it did
 *    show is not repeated; one sent while the stream is down reaches the new stream
 * 3. an interrupt in that gap ends the turn instead of finding nothing to stop
 * 4. a fork that will not resume continues on the original, still not redoing the prompt
 *
 * The fork is real (`forkSession` on a transcript on disk); only the CLI's stream is fake.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { randomUUID } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';

import { ClaudeSessionProvider } from '../providers/claude/session-provider.js';
import {
  forgetAgent,
  hasPendingRemovals,
  noteAgentSession,
  planRemoval,
  SELF_CACHE_CONTINUE,
} from '../providers/claude/self-cache.js';
import { TurnRouter } from '../providers/claude/turn-router.js';
import { TurnGate } from '../providers/turn-gate.js';
import type { StreamMessage, TransportOptions } from '../providers/types.js';

const AGENT = 'agent-self-cache-cut';

/** A conversation on disk whose one tool result can be removed. */
function writeConversation(): string {
  const sessionId = randomUUID();
  let parentUuid: string | null = null;
  const line = (type: string, message: unknown) => {
    const uuid = randomUUID();
    const entry = { parentUuid, isSidechain: false, type, message, uuid, sessionId, cwd: '/work' };
    parentUuid = uuid;
    return JSON.stringify({ ...entry, timestamp: new Date().toISOString(), version: '0.0.0' });
  };
  const lines = [
    line('user', { role: 'user', content: 'read it' }),
    line('assistant', {
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_a', name: 'mcp__verbs__read', input: {} }],
    }),
    line('user', {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_a', content: 'x'.repeat(8000) }],
    }),
  ];
  const dir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-work');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), lines.join('\n') + '\n');
  return sessionId;
}

interface Pushed {
  uuid: string;
  message: { content: string };
}

interface FakeStream {
  resume: string | undefined;
  pushed: Pushed[];
  route: (frame: Record<string, unknown>) => void;
}

/** The provider's private surface these tests stand in for or reach through. */
interface Internals {
  persistentSession: unknown;
  getSDKOptions: () => unknown;
  openPersistentSession: (o: unknown, fingerprint: string, resume?: string) => void;
  selfCacheHook: (agentId: string) => (input: unknown) => Promise<{ continue?: boolean }>;
}

function fakeCli() {
  const provider = new ClaudeSessionProvider();
  const internals = provider as unknown as Internals;
  const streams: FakeStream[] = [];
  internals.getSDKOptions = () => ({});
  internals.openPersistentSession = (_options, fingerprint, resume) => {
    const router = new TurnRouter({ detachable: () => false, onDetached: () => {} });
    const stream: FakeStream = {
      resume,
      pushed: [],
      route: (frame) => router.route({ session_id: resume, ...frame }),
    };
    internals.persistentSession = {
      turns: new TurnGate(),
      router,
      fingerprint,
      openedWithResume: resume,
      turnsProcessed: 0,
      mcpReady: Promise.resolve(),
      abortController: new AbortController(),
      channel: { push: (m: Pushed) => stream.pushed.push(m), close: () => {} },
      stream: { return: async () => {}, interrupt: async () => ({ still_queued: [] }) },
      pumpDone: false,
      pumpError: undefined,
    };
    streams.push(stream);
  };
  return { provider, streams, hook: internals.selfCacheHook.call(provider, AGENT) };
}

const batchDone = { hook_event_name: 'PostToolBatch', tool_calls: [] };
const stopped = (answered: string[] = []) => ({
  type: 'result',
  subtype: 'success',
  terminal_reason: 'hook_stopped',
  user_message_uuids: answered,
});
const completed = { type: 'result', subtype: 'success', terminal_reason: 'completed' };

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition never held');
    await Bun.sleep(1);
  }
}

describe('remove_cache mid-turn', () => {
  let sessionId: string;

  const run = (provider: ClaudeSessionProvider) => {
    const options: TransportOptions = {
      systemPrompt: 's',
      agentId: AGENT,
      conversation: { kind: 'continue', sessionId },
    };
    const messages: StreamMessage[] = [];
    const done = (async () => {
      for await (const message of provider.query('the prompt', options)) messages.push(message);
    })();
    return { messages, done };
  };
  const terminals = (messages: StreamMessage[]) =>
    messages.filter((m) => m.type === 'complete' || m.type === 'error').map((m) => m.type);

  beforeEach(() => {
    sessionId = writeConversation();
    noteAgentSession(AGENT, sessionId);
  });
  afterEach(() => forgetAgent(AGENT));

  it('leaves the CLI running when nothing is queued', async () => {
    const { provider, streams, hook } = fakeCli();
    const turn = run(provider);
    await until(() => streams[0]?.pushed.length === 1);
    expect(await hook(batchDone)).toEqual({});
    streams[0].route(completed);
    await turn.done;
    expect(streams).toHaveLength(1);
  });

  it('continues the same turn on the fork, carrying only the steer the model never saw', async () => {
    const { provider, streams, hook } = fakeCli();
    const turn = run(provider);
    await until(() => streams[0]?.pushed.length === 1);
    await provider.steer('seen steer');
    await provider.steer('unseen steer');
    await planRemoval(AGENT, [-1], undefined);
    expect((await hook(batchDone)).continue).toBe(false);

    const [prompt, seen] = streams[0].pushed;
    streams[0].route(stopped([prompt.uuid, seen.uuid]));
    await until(() => streams[1]?.pushed.length === 1);

    expect(streams[1].resume).not.toBe(sessionId);
    expect(streams[1].pushed[0].message.content).toBe(`${SELF_CACHE_CONTINUE}\n\nunseen steer`);
    expect(hasPendingRemovals(AGENT)).toBe(false);

    streams[1].route(completed);
    await turn.done;
    expect(terminals(turn.messages)).toEqual(['complete']);
    // The agent's next turn has to name the fork, so its id must have been reported.
    expect(turn.messages.filter((m) => m.type === 'session').at(-1)?.sessionId).toBe(
      streams[1].resume,
    );
  });

  it('holds a steer sent while the stream is down for the new one', async () => {
    const { provider, streams, hook } = fakeCli();
    const turn = run(provider);
    await until(() => streams[0]?.pushed.length === 1);
    await planRemoval(AGENT, [-1], undefined);
    await hook(batchDone);

    const steered = provider.steer('between streams');
    streams[0].route(stopped());
    expect(await steered).toBe(true);
    expect(streams[0].pushed).toHaveLength(1);
    expect(streams[1].pushed.map((m) => m.message.content)).toEqual([
      SELF_CACHE_CONTINUE,
      'between streams',
    ]);
    streams[1].route(completed);
    await turn.done;
  });

  it('ends the turn when it is interrupted before the continuation', async () => {
    const { provider, streams, hook } = fakeCli();
    const turn = run(provider);
    await until(() => streams[0]?.pushed.length === 1);
    await planRemoval(AGENT, [-1], undefined);
    await hook(batchDone);

    const interrupted = provider.interrupt();
    streams[0].route(stopped());
    expect((await interrupted).outcome).toBe('acknowledged');
    await turn.done;
    expect(streams).toHaveLength(1);
    expect(terminals(turn.messages)).toEqual(['complete']);
    // Not applied, so still there for the next turn to apply.
    expect(hasPendingRemovals(AGENT)).toBe(true);
  });

  it('continues on the original conversation when the fork will not resume', async () => {
    const { provider, streams, hook } = fakeCli();
    const turn = run(provider);
    await until(() => streams[0]?.pushed.length === 1);
    await planRemoval(AGENT, [-1], undefined);
    await hook(batchDone);
    streams[0].route(stopped());
    await until(() => streams[1]?.pushed.length === 1);
    streams[1].route({ type: 'result', subtype: 'error_during_execution', is_error: true });
    await until(() => streams[2]?.pushed.length === 1);

    expect(streams[2].resume).toBe(sessionId);
    expect(streams[2].pushed[0].message.content).toBe(SELF_CACHE_CONTINUE);
    streams[2].route(completed);
    await turn.done;
    expect(terminals(turn.messages)).toEqual(['complete']);
  });
});
