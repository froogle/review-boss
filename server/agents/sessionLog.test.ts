import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { SessionLog } from './sessionLog';

const said = (text: string) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n';

// A projects dir holding one session log, as claude writes it.
function sessionLogFile() {
  const projectsDir = mkdtempSync(join(tmpdir(), 'rb-projects-'));
  mkdirSync(join(projectsDir, '-work-pr-1'));
  const path = join(projectsDir, '-work-pr-1', 'abc.jsonl');
  writeFileSync(path, '');
  return { projectsDir, path };
}

const texts = (polled: Awaited<ReturnType<SessionLog['poll']>>) =>
  polled.events.map((e) =>
    e.type === 'transcript' && e.entry.kind === 'text' ? e.entry.text : e.type,
  );

describe('SessionLog', () => {
  it('reads each line once, even when polls overlap, and waits for the end of a partial line', async () => {
    const { projectsDir, path } = sessionLogFile();
    const log = new SessionLog(projectsDir, 'abc', []);
    appendFileSync(path, said('one'));

    const [first, second] = await Promise.all([log.poll(), log.poll()]);
    expect(texts(first)).toEqual(['one']);
    expect(texts(second)).toEqual([]);

    appendFileSync(path, said('two').slice(0, 10));
    expect(texts(await log.poll())).toEqual([]);
    appendFileSync(path, said('two').slice(10) + said('three'));
    expect(texts(await log.poll())).toEqual(['two', 'three']);
  });

  it('finds nothing before claude has made its projects dir, and removes the log once it exists', async () => {
    const { projectsDir, path } = sessionLogFile();
    const missing = new SessionLog(join(projectsDir, 'nope'), 'abc', []);
    expect(await missing.poll()).toEqual({ events: [], problem: null });
    await missing.remove();

    const log = new SessionLog(projectsDir, 'abc', []);
    appendFileSync(path, said('one'));
    const polling = log.poll();
    await log.remove();
    expect(texts(await polling)).toEqual(['one']);
    expect(existsSync(path)).toBe(false);
  });
});
