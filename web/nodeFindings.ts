import type { AgentRun, DiagramNode, Draft, Finding } from './api';

export type Severity = Finding['severity'];
export const SEVERITIES: Severity[] = ['blocker', 'major', 'minor', 'nit'];

export interface NodeFinding extends Finding {
  agentName: string;
}

export interface NodeFindings {
  worst: Severity;
  counts: Record<Severity, number>;
  findings: NodeFinding[]; // worst first
}

// Repo-relative paths can come back as `./a`, `/a` or `a\b`; compare them as `a/b`.
const norm = (path: string) => path.replaceAll('\\', '/').replace(/^(\.\/|\/)+/, '');

// Which review findings land on which diagram node (spec §7): a finding belongs to every node
// whose `files` lists its file. Only each agent's newest finished run counts, minus findings
// whose suggested draft the user discarded or that were suppressed as repeats (#22). Nodes
// without findings are left out.
export function nodeFindings(
  nodes: DiagramNode[],
  runs: AgentRun[],
  drafts: Draft[],
): Map<string, NodeFindings> {
  const newest = new Map<string, AgentRun>();
  for (const r of runs) if ((newest.get(r.agentKey)?.id ?? -1) < r.id) newest.set(r.agentKey, r);
  const hidden = new Set(
    drafts
      .filter((d) => d.state === 'discarded' || d.state === 'suppressed')
      .map((d) => d.findingId),
  );

  const byFile = new Map<string, NodeFinding[]>();
  for (const r of newest.values()) {
    if (r.status !== 'done') continue;
    for (const f of r.findings) {
      if (hidden.has(f.id)) continue;
      const file = norm(f.file);
      byFile.set(file, [...(byFile.get(file) ?? []), { ...f, file, agentName: r.name }]);
    }
  }

  const result = new Map<string, NodeFindings>();
  for (const n of nodes) {
    const findings = [...new Set(n.files.map(norm))]
      .flatMap((file) => byFile.get(file) ?? [])
      .toSorted((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
    const [first] = findings;
    if (!first) continue;
    const counts = { blocker: 0, major: 0, minor: 0, nit: 0 };
    for (const f of findings) counts[f.severity]++;
    result.set(n.id, { worst: first.severity, counts, findings });
  }
  return result;
}
