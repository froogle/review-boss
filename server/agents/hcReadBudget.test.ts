import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadFixtureSchema } from '../testing/fakeClaude';
import { fakeHc, type HcRun } from '../testing/fakeHc';
import { createHcRunner } from './hcRunner';
import type { AgentEvent, AgentSpec } from './runner';

// T90 D1: every diff part must fit one Read of claude 2.1.332 (ADR 0002). Measured with that
// binary: a part of 423 lines of 76-char base64 (32.6 kB) came back cut at line 289, silently
// (truncatedByTokenCap). So a part may hold at most 231 such lines (289 less 20% headroom).

const spec: AgentSpec = {
  key: 'security',
  model: 'haiku',
  systemPrompt: 'You are the Security reviewer.',
  outputSchema: loadFixtureSchema(),
  readOutput: (output) => ({ output }),
};

// 422 lines of 76-char base64 (PEM/MIME style), deterministic: high-entropy bytes from a hash chain.
function base64Lines(n: number): string[] {
  const lines: string[] = [];
  let seed = Buffer.from('t90-d1');
  for (let i = 0; i < n; i++) {
    const a = createHash('sha256').update(seed).digest();
    const b = createHash('sha256').update(a).digest();
    seed = b;
    lines.push(Buffer.concat([a, b]).subarray(0, 57).toString('base64'));
  }
  return lines;
}

describe('hc diff parts fit one Read (T90 D1)', () => {
  it('splits a diff of 422 base64 lines into parts that each hold at most 231 of them', async () => {
    const path = 'fixtures/cert.pem';
    const b64 = base64Lines(422);
    const diff =
      `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n` +
      '@@ -0,0 +1,422 @@\n' +
      b64.map((l) => '+' + l + '\n').join('');
    const entry = `A\t${path}\t+422 -0`;
    const section = `### Changed files\n${entry}\n\n### Diff\n\`\`\`diff\n${diff.trimEnd()}\n\`\`\``;

    let parts: string[] = [];
    const hc = fakeHc((run: HcRun) => {
      const diffDir = join(dirname(run.findingsPath), 'diff');
      // In part order: the base file (part 1), then -part2, -part3, …
      const partNo = (n: string) => Number(/-part(\d+)\.diff$/.exec(n)?.[1] ?? 1);
      const names = existsSync(diffDir)
        ? readdirSync(diffDir).toSorted((x, y) => partNo(x) - partNo(y))
        : [];
      parts = names.map((n) => readFileSync(join(diffDir, n), 'utf8'));
      run.status('working');
      run.writeFindings({ summary: 'ok', findings: [], rulesUsed: [] });
      run.status('done');
    });
    const runner = createHcRunner({
      exec: hc.exec,
      spawn: hc.spawn,
      userHome: '/home/user',
      runsDir: mkdtempSync(join(tmpdir(), 'rb-hc-d1-')),
      trustRetryMs: 1,
    });
    const handle = runner.start(spec, {
      cwd: '/work/pr-1',
      prompt: `Review this PR.\n\n<untrusted-pr-content>\n${section}\n</untrusted-pr-content>`,
      name: 'review-7-security',
      labels: { pr: '7' },
      diff: { section, files: [{ path, entry }], note: '', diff },
    });
    const events: AgentEvent[] = [];
    for await (const e of handle.events) events.push(e);

    expect(events.at(-1)).toEqual({ type: 'status', status: 'done' });
    expect(parts.join('')).toBe(diff);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    for (const part of parts) {
      const b64InPart = part.split('\n').filter((l) => /^\+[A-Za-z0-9+/]{76}$/.test(l)).length;
      expect(b64InPart).toBeLessThanOrEqual(231);
    }
  });
});
