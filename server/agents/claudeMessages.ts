import { isJsonObject, type JsonObject, stringOrEmpty } from '../json';
import type { TranscriptEntry, Usage } from './runner';

// Reads claude's assistant and user messages, which `claude -p --output-format stream-json`
// prints and an interactive session log records in the same shape: the transcript entries in
// their content blocks and the token usage of each API message. Fields that should be strings or
// token counts but are not read as empty or 0; blocks of any other type are skipped.

// The transcript entries of an `assistant` (text, tool_use) or `user` (tool_result) event.
export function messageEntries(event: JsonObject): TranscriptEntry[] {
  const blocks = contentBlocks(event);
  if (event['type'] === 'assistant') return blocks.flatMap(assistantEntries);
  if (event['type'] === 'user') return blocks.flatMap(toolResultEntries);
  return [];
}

function assistantEntries(block: JsonObject): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const text = block['text'];
  if (typeof text === 'string' && text !== '' && block['type'] === 'text')
    entries.push({ kind: 'text', text });
  if (block['type'] === 'tool_use')
    entries.push({
      kind: 'tool_use',
      id: stringOrEmpty(block['id']),
      name: stringOrEmpty(block['name']),
      input: block['input'],
    });
  return entries;
}

function toolResultEntries(block: JsonObject): TranscriptEntry[] {
  if (block['type'] !== 'tool_result') return [];
  const content = block['content'];
  return [
    {
      kind: 'tool_result',
      toolUseId: stringOrEmpty(block['tool_use_id']),
      isError: Boolean(block['is_error']),
      content: typeof content === 'string' ? content : JSON.stringify(content),
    },
  ];
}

export interface TokenCounts {
  fresh: number;
  cacheRead: number;
  cacheCreation: number;
  output: number;
}

// The token counts of a usage object: input is split into fresh input, cache reads and cache writes.
export function tokenCounts(usage: unknown): TokenCounts {
  return {
    fresh: tokens(usage, 'input_tokens'),
    cacheRead: tokens(usage, 'cache_read_input_tokens'),
    cacheCreation: tokens(usage, 'cache_creation_input_tokens'),
    output: tokens(usage, 'output_tokens'),
  };
}

// The usage of a run so far, summed over its API messages (one turn each). One API message can
// arrive as several assistant events, each repeating its usage, so the last one per message id counts.
export class MessageUsage {
  private readonly byId = new Map<string, TokenCounts>();

  // Records the usage an assistant event carries; false if it carries none.
  add(event: JsonObject): boolean {
    if (event['type'] !== 'assistant') return false;
    const message = messageOf(event);
    const usage = message['usage'];
    const id = message['id'];
    if (typeof id !== 'string' || id === '' || !isJsonObject(usage)) return false;
    this.byId.set(id, tokenCounts(usage));
    return true;
  }

  total(): Usage {
    let fresh = 0;
    let cacheRead = 0;
    let cacheCreation = 0;
    let output = 0;
    for (const u of this.byId.values()) {
      fresh += u.fresh;
      cacheRead += u.cacheRead;
      cacheCreation += u.cacheCreation;
      output += u.output;
    }
    return {
      inputTokens: fresh + cacheRead + cacheCreation,
      freshInputTokens: fresh,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheCreation,
      outputTokens: output,
      numTurns: this.byId.size,
      costUsd: null,
    };
  }
}

function messageOf(event: JsonObject): JsonObject {
  const message = event['message'];
  return isJsonObject(message) ? message : {};
}

// The objects in a message's content list; anything else there is skipped.
function contentBlocks(event: JsonObject): JsonObject[] {
  const content = messageOf(event)['content'];
  return Array.isArray(content) ? content.filter(isJsonObject) : [];
}

// A token count from a usage object; missing or not a number counts as 0.
function tokens(usage: unknown, key: string): number {
  if (!isJsonObject(usage)) return 0;
  const n = usage[key];
  return typeof n === 'number' ? n : 0;
}
