import { open, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { errorCode } from '../../shared/errors';
import { pathExists } from '../files';
import { isJsonObject, type JsonObject, parseJson } from '../json';
import { messageEntries, MessageUsage } from './claudeMessages';
import type { AgentEvent, Usage } from './runner';
import { serialQueue } from './serialQueue';

// Reads the session log an interactive claude writes to ~/.claude/projects/<dir>/<session id>.jsonl
// (hc runs, ADR 0002): transcript, token usage, the resolved model, and startup checks that
// stand in for the CLI backend's `system/init` check. Its assistant/user lines look like
// stream-json's (read by claudeMessages.ts). Call poll() repeatedly; it reads only the lines
// added since the last call. Polls and remove() run one at a time, in call order, so two polls
// never read from the same offset.

// Claude Code adds these on top of --tools: a stand-in for deferred tools, the server-side advisor,
// and EndConversation (ends the session; no file, command or network access).
const BUILT_IN_EXTRAS = ['DeferredToolPlaceholder', 'advisor', 'EndConversation'];

export class SessionLog {
  private path: string | null = null;
  private offset = 0;
  private partial = '';
  private readonly decoder = new StringDecoder('utf8');
  private readonly messageUsage = new MessageUsage();
  private readonly serially = serialQueue();
  model: string | null = null;

  constructor(
    private readonly projectsDir: string,
    private readonly sessionId: string,
    private readonly expectedTools: string[],
  ) {}

  private check(e: JsonObject): string | null {
    if (e['type'] === 'permission-mode' && e['permissionMode'] !== 'dontAsk')
      return `permission mode is ${String(e['permissionMode'])}`;
    if (e['type'] === 'api-request-shape') {
      const allowed = new Set<unknown>([...this.expectedTools, ...BUILT_IN_EXTRAS]);
      const shape = e['shape'];
      const tools = (isJsonObject(shape) ? shape['tools'] : undefined) ?? [];
      if (!Array.isArray(tools)) return 'the tool list is not a list';
      const extra = tools
        .map((t) => (isJsonObject(t) ? t['name'] : undefined))
        .filter((n) => !allowed.has(n));
      if (extra.length > 0) return `unexpected tools: ${extra.join(', ')}`;
    }
    return null;
  }

  private toEvents(e: JsonObject, out: AgentEvent<never>[]) {
    const params = e['params'];
    const model = isJsonObject(params) ? params['model'] : undefined;
    if (typeof model === 'string' && model !== '' && e['type'] === 'api-request')
      this.model = model;
    for (const entry of messageEntries(e)) out.push({ type: 'transcript', entry });
    if (this.messageUsage.add(e)) out.push({ type: 'usage', usage: this.usage() });
  }

  private async newLines(): Promise<string[]> {
    this.path ??= await this.find();
    if (this.path === null) return [];
    const { size } = await stat(this.path);
    if (size <= this.offset) return [];
    const buf = Buffer.alloc(size - this.offset);
    const file = await open(this.path, 'r');
    try {
      await file.read(buf, 0, buf.length, this.offset);
    } finally {
      await file.close();
    }
    this.offset = size;
    const lines = (this.partial + this.decoder.write(buf)).split('\n');
    this.partial = lines.pop() ?? '';
    return lines.filter((l) => l.trim());
  }

  // The project dir name is derived from the cwd; finding the file by session id avoids copying that rule.
  private async find(): Promise<string | null> {
    let dirs: string[];
    try {
      dirs = await readdir(this.projectsDir);
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return null;
      throw e;
    }
    for (const dir of dirs) {
      const p = join(this.projectsDir, dir, `${this.sessionId}.jsonl`);
      if (await pathExists(p)) return p;
    }
    return null;
  }

  // New events, or the reason the session must not go on.
  poll(): Promise<{ events: AgentEvent<never>[]; problem: string | null }> {
    return this.serially(async () => {
      const events: AgentEvent<never>[] = [];
      const lines = await this.newLines();
      for (const line of lines) {
        let e: unknown;
        try {
          e = parseJson(line);
        } catch {
          continue;
        }
        if (!isJsonObject(e)) continue; // no type: nothing to check or show
        const problem = this.check(e);
        if (problem !== null) return { events, problem };
        this.toEvents(e, events);
      }
      return { events, problem: null };
    });
  }

  usage(): Usage {
    return this.messageUsage.total();
  }

  remove(): Promise<void> {
    return this.serially(async () => {
      this.path ??= await this.find();
      if (this.path !== null) await rm(this.path, { force: true });
    });
  }
}
