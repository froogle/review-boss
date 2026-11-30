import { describe, expect, it } from 'vitest';

import {
  type MatchedDraft,
  type MatchedFinding,
  type MatchedNode,
  type MatchedRun,
  nodeFindings,
  type Severity,
} from './nodeFindings';

const node = (id: string, files: string[]): MatchedNode => ({ id, files });

let nextId = 1;
const finding = (file: string, severity: Severity): MatchedFinding => ({
  id: nextId++,
  severity,
  file,
});

const run = (
  id: number,
  agentKey: string,
  findings: MatchedFinding[],
  status = 'done',
): MatchedRun<MatchedFinding> => ({
  id,
  agentKey,
  name: agentKey.charAt(0).toUpperCase() + agentKey.slice(1),
  status,
  findings,
});

const draftFor = (f: MatchedFinding, state: string): MatchedDraft => ({ findingId: f.id, state });

describe('nodeFindings', () => {
  it('gives a node the findings in its files, with the worst severity and a count per severity', () => {
    const nodes = [node('api', ['server/app.ts', 'server/db.ts']), node('ui', ['web/App.tsx'])];
    const runs = [
      run(1, 'security', [finding('server/app.ts', 'minor'), finding('server/db.ts', 'major')]),
      run(2, 'tests', [finding('server/app.ts', 'minor'), finding('other.ts', 'blocker')]),
    ];
    const byNode = nodeFindings(nodes, runs, []);
    const api = byNode.get('api');
    if (!api) throw new Error('no findings for api');
    expect(api.worst).toBe('major');
    expect(api.counts).toEqual({ blocker: 0, major: 1, minor: 2, nit: 0 });
    expect(api.findings.map((f) => [f.severity, f.agentName])).toEqual([
      ['major', 'Security'],
      ['minor', 'Security'],
      ['minor', 'Tests'],
    ]);
    expect(byNode.has('ui')).toBe(false);
  });

  it('counts a finding on every node that lists its file, matching paths written differently', () => {
    const nodes = [
      node('a', ['./server/app.ts']),
      node('b', ['/server/app.ts']),
      node('c', ['server\\app.ts']),
    ];
    const byNode = nodeFindings(nodes, [run(1, 'security', [finding('server/app.ts', 'nit')])], []);
    expect(['a', 'b', 'c'].map((id) => byNode.get(id)?.counts.nit)).toEqual([1, 1, 1]);
  });

  it("gives each finding's file as the repo-relative path, so it can be opened", () => {
    const byNode = nodeFindings(
      [node('a', ['server/app.ts'])],
      [run(1, 'security', [finding('./server/app.ts', 'nit')])],
      [],
    );
    expect(byNode.get('a')?.findings[0]?.file).toBe('server/app.ts');
  });

  it('leaves out findings whose draft was discarded, and keeps accepted and suggested ones', () => {
    const kept = finding('server/app.ts', 'minor');
    const accepted = finding('server/app.ts', 'major');
    const gone = finding('server/app.ts', 'blocker');
    const byNode = nodeFindings(
      [node('api', ['server/app.ts'])],
      [run(1, 'security', [kept, accepted, gone])],
      [draftFor(kept, 'suggested'), draftFor(accepted, 'accepted'), draftFor(gone, 'discarded')],
    );
    expect(byNode.get('api')?.worst).toBe('major');
    expect(byNode.get('api')?.findings.map((f) => f.id)).toEqual([accepted.id, kept.id]);
  });

  it('leaves out findings whose draft was suppressed as a repeat (#22)', () => {
    const kept = finding('server/app.ts', 'minor');
    const repeat = finding('server/app.ts', 'blocker');
    const byNode = nodeFindings(
      [node('api', ['server/app.ts'])],
      [run(1, 'security', [kept, repeat])],
      [draftFor(kept, 'suggested'), draftFor(repeat, 'suppressed')],
    );
    expect(byNode.get('api')?.worst).toBe('minor');
    expect(byNode.get('api')?.findings.map((f) => f.id)).toEqual([kept.id]);
  });

  it("uses only each agent's newest run, and ignores runs still going", () => {
    const old = run(1, 'security', [finding('server/app.ts', 'blocker')]);
    const newer = run(5, 'security', [finding('server/app.ts', 'nit')]);
    const working = run(6, 'tests', [], 'working');
    const byNode = nodeFindings([node('api', ['server/app.ts'])], [newer, old, working], []);
    expect(byNode.get('api')?.counts).toEqual({ blocker: 0, major: 0, minor: 0, nit: 1 });
  });

  it('leaves out the findings of a run that is not done', () => {
    const done = run(1, 'security', [finding('server/app.ts', 'nit')]);
    const working = run(2, 'tests', [finding('server/app.ts', 'blocker')], 'working');
    const failed = run(3, 'docs', [finding('server/app.ts', 'major')], 'failed');
    const byNode = nodeFindings([node('api', ['server/app.ts'])], [done, working, failed], []);
    expect(byNode.get('api')?.counts).toEqual({ blocker: 0, major: 0, minor: 0, nit: 1 });
  });
});
