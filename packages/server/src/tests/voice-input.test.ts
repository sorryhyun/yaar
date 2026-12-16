/**
 * Voice input, server side: a `voice` interaction's recording reaches a Codex turn as a
 * `UserInput` `audio` item, a Claude turn as a note saying it could not be delivered, and a
 * message carrying it is never steered (a steer is text only, so the recording would vanish).
 */
import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';

import { CodexProvider } from '../providers/codex/provider.js';
import type { AppServer } from '../providers/codex/app-server.js';
import type { JsonRpcWsClient } from '../providers/codex/jsonrpc-ws-client.js';
import type { UserInput } from '../providers/codex/types.js';
import { audioUnsupportedNote } from '../providers/types.js';
import { hasMediaAttachment } from '../agents/monitor-task-processor.js';
import type { Task } from '../agents/pool-types.js';

const CLIP = 'data:audio/webm;base64,GkXfo0AgQoaBAUL3gQFC8oEEQvOBCEKC';
const IMAGE = 'data:image/png;base64,iVBORw0KGgo=';

class FakeClient extends EventEmitter {
  isConnected = true;
  readonly requests: Array<{ method: string; params: unknown }> = [];

  async request(method: string, params?: unknown): Promise<unknown> {
    this.requests.push({ method, params });
    if (method === 'turn/start') {
      // Answer, then end the turn so the query's read loop returns.
      setTimeout(
        () => this.emit('notification', 'turn/completed', { turn: { status: 'completed' } }),
        0,
      );
      return { turn: { id: 'turn-1' } };
    }
    return {};
  }

  respond(): void {}
  respondError(): void {}
  close(): void {}
}

function providerWith(fake: FakeClient): CodexProvider {
  const provider = new CodexProvider({
    isRunning: true,
    createConnection: async () => fake,
  } as unknown as AppServer);
  (provider as unknown as { client: JsonRpcWsClient }).client = fake as unknown as JsonRpcWsClient;
  (provider as unknown as { currentSession: unknown }).currentSession = {
    threadId: 'thread-1',
    systemPrompt: 'sp',
    model: undefined,
    mcpScope: undefined,
  };
  return provider;
}

describe('Codex voice input', () => {
  it('sends each recording as an inline audio item after the text and images', async () => {
    const fake = new FakeClient();
    const provider = providerWith(fake);
    for await (const _ of provider.query('what did I say?', {
      systemPrompt: 'sp',
      conversation: { kind: 'new' },
      images: [IMAGE],
      audio: [CLIP],
    })) {
      // drain
    }

    const start = fake.requests.find((r) => r.method === 'turn/start');
    const input = (start?.params as { input: UserInput[] }).input;
    expect(input.map((i) => i.type)).toEqual(['text', 'image', 'audio']);
    expect(input[2]).toEqual({ type: 'audio', url: CLIP });
  });

  it('sends no audio item for a turn without a recording', async () => {
    const fake = new FakeClient();
    for await (const _ of providerWith(fake).query('hi', {
      systemPrompt: 'sp',
      conversation: { kind: 'new' },
    })) {
      // drain
    }
    const start = fake.requests.find((r) => r.method === 'turn/start');
    const input = (start?.params as { input: UserInput[] }).input;
    expect(input.map((i) => i.type)).toEqual(['text']);
  });
});

describe('audioUnsupportedNote', () => {
  it('tells the agent a recording was not delivered and to ask for it typed', () => {
    expect(audioUnsupportedNote(1)).toContain('a voice recording');
    expect(audioUnsupportedNote(2)).toContain('2 voice recordings');
    expect(audioUnsupportedNote(1)).toContain('type what they said');
  });
});

describe('hasMediaAttachment', () => {
  const task = (interactions: Task['interactions']): Task =>
    ({ kind: 'user', messageId: 'm', content: '', interactions }) as Task;

  it('holds a voice or drawing message out of a steer', () => {
    expect(hasMediaAttachment(task([{ type: 'voice', timestamp: 0, audioData: CLIP }]))).toBe(true);
    expect(hasMediaAttachment(task([{ type: 'draw', timestamp: 0, imageData: IMAGE }]))).toBe(true);
  });

  it('lets a plain message steer', () => {
    expect(hasMediaAttachment(task(undefined))).toBe(false);
    expect(hasMediaAttachment(task([{ type: 'voice', timestamp: 0 }]))).toBe(false);
    expect(hasMediaAttachment(task([{ type: 'window.focus', timestamp: 0, windowId: 'w' }]))).toBe(
      false,
    );
  });
});
