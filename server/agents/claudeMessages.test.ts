import { describe, expect, it } from 'vitest';

import { messageEntries, MessageUsage, tokenCounts } from './claudeMessages';

describe('messageEntries', () => {
  it('reads text and tool_use blocks from an assistant message, skipping anything else', () => {
    const event = {
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Looking' },
          { type: 'text', text: '' },
          { type: 'thinking', thinking: 'hidden' },
          'not a block',
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
          { type: 'tool_use', id: 7, input: null },
          { type: 'tool_result', tool_use_id: 't1', content: 'ignored here' },
        ],
      },
    };
    expect(messageEntries(event)).toEqual([
      { kind: 'text', text: 'Looking' },
      { kind: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.ts' } },
      { kind: 'tool_use', id: '', name: '', input: null },
    ]);
  });

  it('reads tool_result blocks from a user message, keeping non-string content as JSON', () => {
    const event = {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'ok' },
          { type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'boom' }] },
          { type: 'text', text: 'ignored here' },
        ],
      },
    };
    expect(messageEntries(event)).toEqual([
      { kind: 'tool_result', toolUseId: 't1', isError: false, content: 'ok' },
      {
        kind: 'tool_result',
        toolUseId: '',
        isError: true,
        content: '[{"type":"text","text":"boom"}]',
      },
    ]);
  });

  it('has nothing for other events or a message without a content list', () => {
    expect(messageEntries({ type: 'result', message: { content: [] } })).toEqual([]);
    expect(messageEntries({ type: 'assistant', message: 'text' })).toEqual([]);
    expect(messageEntries({ type: 'user', message: { content: 'text' } })).toEqual([]);
  });
});

describe('tokenCounts', () => {
  it('splits input into fresh, cache reads and writes, and reads missing counts as 0', () => {
    expect(
      tokenCounts({
        input_tokens: 10,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 5,
        output_tokens: 'many',
      }),
    ).toEqual({ fresh: 10, cacheRead: 100, cacheCreation: 5, output: 0 });
    expect(tokenCounts(undefined)).toEqual({ fresh: 0, cacheRead: 0, cacheCreation: 0, output: 0 });
  });
});

describe('MessageUsage', () => {
  const assistant = (id: unknown, usage: unknown) => ({
    type: 'assistant',
    message: { id, usage },
  });

  it('sums the last usage of each API message', () => {
    const usage = new MessageUsage();
    expect(usage.add(assistant('m1', { input_tokens: 10, output_tokens: 1 }))).toBe(true);
    expect(usage.add(assistant('m1', { input_tokens: 10, output_tokens: 4 }))).toBe(true);
    expect(usage.add(assistant('m2', { input_tokens: 20, output_tokens: 2 }))).toBe(true);
    expect(usage.total()).toEqual({
      inputTokens: 30,
      freshInputTokens: 30,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 6,
      numTurns: 2,
      costUsd: null,
    });
  });

  it('splits input into fresh, cache read and cache write, and counts one turn per API message', () => {
    const usage = new MessageUsage();
    const split = (fresh: number, read: number, write: number, output: number) => ({
      input_tokens: fresh,
      cache_read_input_tokens: read,
      cache_creation_input_tokens: write,
      output_tokens: output,
    });
    usage.add(assistant('m1', split(10, 200, 30, 5)));
    usage.add(assistant('m2', split(1, 300, 0, 7)));
    usage.add(assistant('m1', split(10, 200, 30, 50)));
    usage.add({ type: 'result', num_turns: 9, usage: split(1, 1, 1, 1) });
    expect(usage.total()).toEqual({
      inputTokens: 11 + 500 + 30,
      freshInputTokens: 11,
      cacheReadTokens: 500,
      cacheCreationTokens: 30,
      outputTokens: 57,
      numTurns: 2,
      costUsd: null,
    });
  });

  it('ignores events without an assistant message id and usage', () => {
    const usage = new MessageUsage();
    expect(usage.add({ type: 'user', message: { id: 'm1', usage: { input_tokens: 1 } } })).toBe(
      false,
    );
    expect(usage.add(assistant('', { input_tokens: 1 }))).toBe(false);
    expect(usage.add(assistant('m1', null))).toBe(false);
    expect(usage.add({ type: 'assistant' })).toBe(false);
    expect(usage.total()).toEqual({
      inputTokens: 0,
      freshInputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 0,
      numTurns: 0,
      costUsd: null,
    });
  });
});
