import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import {
  type AgentRun,
  getJson,
  postJson,
  type RebaseResult,
  type Session,
  type SessionStep,
} from './api';
import type { Rebase } from './Rebase';
import { type Head, RerunDialog } from './RerunDialog';
import { Step } from './SessionCreation';

// Re-run everything (#33), in the Agents sidebar header: after a confirm listing what will run,
// rebase onto the PR's new commits (if its head moved and the user keeps that ticked) or refresh
// a local session's snapshot, then re-run every reviewer and the Cartographer (POST /rerun-all).
// Agents queue behind the server's shared limit; their cards update as usual.

type Phase =
  | { kind: 'idle' }
  | { kind: 'confirm' }
  | {
      kind: 'running';
      steps: SessionStep[];
      error: string | null;
      started: AgentRun[] | null;
      regenerateBaseMap: boolean;
    };

type Running = Extract<Phase, { kind: 'running' }>;

// An update to a re-run in progress; once it has been dismissed there is nothing to update.
const whileRunning =
  (update: (p: Running) => Partial<Running>) =>
  (p: Phase): Phase =>
    p.kind === 'running' ? { ...p, ...update(p) } : p;

const short = (sha: string) => sha.slice(0, 7);
const terminal = (r: AgentRun) => r.status === 'done' || r.status === 'error';

export function RerunAll({
  session,
  rebase,
  runs,
}: {
  session: Session;
  rebase: Rebase;
  runs: AgentRun[];
}): JSX.Element {
  const local = session.kind === 'local';
  const { phase, setPhase, run } = useRerunPhase(session, rebase);
  const { head, checkHead } = useHeadCheck(session.id);

  function openConfirm() {
    setPhase({ kind: 'confirm' });
    if (!local) checkHead();
  }

  const active = runs.some((r) => !terminal(r));
  const busy = phase.kind === 'running' && !finished(phase, runs) && phase.error === null;

  return (
    <>
      <button
        className="btn-subtle"
        onClick={openConfirm}
        disabled={active || busy || rebase.busy || phase.kind === 'confirm'}
        title={
          active
            ? 'Wait for the running agents to finish'
            : 'Re-run every reviewer and rebuild the diagram'
        }
      >
        Re-run everything
      </button>
      {phase.kind === 'confirm' && (
        <RerunDialog
          session={session}
          head={head}
          reviewers={runs.filter((r) => r.agentKey !== 'cartographer')}
          onConfirm={(doRebase, rebuildMap) =>
            void run(local || (head.state === 'moved' && doRebase), rebuildMap)
          }
          onCancel={() => setPhase({ kind: 'idle' })}
        />
      )}
      {phase.kind === 'running' && (
        <Progress phase={phase} runs={runs} onDismiss={() => setPhase({ kind: 'idle' })} />
      )}
    </>
  );
}

// Whether the PR's head has moved, asked of GitHub when the confirm opens.
function useHeadCheck(sessionId: number) {
  const [head, setHead] = useState<Head>({ state: 'checking' });
  function checkHead() {
    setHead({ state: 'checking' });
    getJson<{ headSha: string; changed: boolean }>(`/api/sessions/${sessionId}/remote-head`).then(
      (h) => setHead(h.changed ? { state: 'moved', headSha: h.headSha } : { state: 'same' }),
      (e: unknown) => setHead({ state: 'error', error: errorMessage(e) }),
    );
  }
  return { head, checkHead };
}

// The re-run's steps: the refresh or rebase first (when asked for), then starting the agents.
// `run` starts it; the steps follow the rebase as useRebase polls the session.
function useRerunPhase(session: Session, rebase: Rebase) {
  const local = session.kind === 'local';
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const refreshLabel = local
    ? 'Refreshing the working-tree snapshot'
    : 'Rebasing onto the new commits';

  // The refresh/rebase step, the first one.
  const setRefreshStep = (status: SessionStep['status'], label?: string) =>
    setPhase(
      whileRunning((p) => ({
        steps: p.steps.map((s, j) =>
          j === 0
            ? {
                ...s,
                status,
                label: label ?? s.label,
                startedAt: s.startedAt ?? new Date().toISOString(),
              }
            : s,
        ),
      })),
    );

  async function startAgents(regenerateBaseMap: boolean) {
    setPhase(
      whileRunning((p) => ({
        steps: p.steps.map((s) =>
          s.status === 'pending'
            ? { ...s, status: 'active', startedAt: new Date().toISOString() }
            : s,
        ),
      })),
    );
    try {
      const started = await postJson<AgentRun[]>(`/api/sessions/${session.id}/rerun-all`, {
        regenerateBaseMap,
      });
      setPhase(
        whileRunning((p) => ({
          started,
          steps: p.steps.map((s) => (s.status === 'active' ? { ...s, status: 'done' } : s)),
        })),
      );
    } catch (e) {
      setPhase(
        whileRunning((p) => ({
          error: `Starting the agents failed: ${errorMessage(e)}`,
          steps: p.steps.map((s) => (s.status === 'active' ? { ...s, status: 'failed' } : s)),
        })),
      );
    }
  }

  async function run(refreshFirst: boolean, rebuildMap: boolean) {
    const steps: SessionStep[] = [
      ...(refreshFirst
        ? [
            {
              label: refreshLabel,
              status: 'active' as const,
              startedAt: new Date().toISOString(),
              finishedAt: null,
            },
          ]
        : []),
      { label: 'Starting agents', status: 'pending', startedAt: null, finishedAt: null },
    ];
    setPhase({ kind: 'running', steps, error: null, started: null, regenerateBaseMap: rebuildMap });
    if (refreshFirst)
      await rebase.start(); // the effect below carries on once it has finished
    else await startAgents(rebuildMap);
  }

  // Waiting on the rebase/refresh: useRebase polls the session; carry on when it settles.
  const waiting =
    phase.kind === 'running' &&
    phase.steps[0]?.label === refreshLabel &&
    phase.steps[0].status === 'active';
  useEffect(() => {
    if (!waiting || rebase.busy) return;
    const state = session.rebase;
    if (!state || rebase.error !== null || state.status === 'failed') {
      setRefreshStep('failed');
      setPhase(
        whileRunning(() => ({
          error: `${refreshLabel} failed: ${rebase.error ?? state?.error ?? 'unknown error'}`,
        })),
      );
      return;
    }
    if (state.status !== 'done' || !state.result) return;
    setRefreshStep('done', refreshSummary(local, state.fromHead, state.result));
    void rebase.dismiss(); // its per-agent re-run offer is what this re-run does
    void startAgents(phase.regenerateBaseMap);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when the rebase settles; the other values are read as they are then
  }, [waiting, rebase.busy, rebase.error, session.rebase]);

  return { phase, setPhase, run };
}

// The refresh step's label once it is done: where the session went, and what became of the drafts.
function refreshSummary(local: boolean, fromHead: string, r: RebaseResult): string {
  const refreshed = local ? 'Snapshot refreshed to' : 'Rebased onto';
  return local && r.toHead === fromHead
    ? 'No changes since the last snapshot'
    : `${refreshed} ${short(r.toHead)}: ${r.reanchored} drafts re-anchored, ${r.flagged} flagged`;
}

// A started run counts as finished once it (or a later run of the same agent) has ended.
function counts(started: AgentRun[], runs: AgentRun[]) {
  const latest = started.map((s) => runs.find((r) => r.agentKey === s.agentKey && r.id >= s.id));
  const ended = latest.filter((r): r is AgentRun => !!r && terminal(r));
  return {
    finished: ended.length,
    failed: ended.filter((r) => r.status === 'error').length,
    total: started.length,
  };
}

const finished = (phase: Extract<Phase, { kind: 'running' }>, runs: AgentRun[]) => {
  if (!phase.started) return false;
  const c = counts(phase.started, runs);
  return c.finished === c.total;
};

function Progress({
  phase,
  runs,
  onDismiss,
}: {
  phase: Extract<Phase, { kind: 'running' }>;
  runs: AgentRun[];
  onDismiss: () => void;
}): JSX.Element {
  const c = phase.started === null ? null : counts(phase.started, runs);
  const done = phase.error !== null || (c !== null && c.finished === c.total);
  return (
    <div role="status" aria-label="Re-run progress" className="rerun-progress">
      <ol className="steps">
        {phase.steps.map((s, i) => (
          <Step key={i} step={s} />
        ))}
      </ol>
      {phase.error !== null && <p role="alert">{phase.error}</p>}
      {c &&
        (c.finished === c.total ? (
          <p>
            Re-run finished: {c.total - c.failed} done{c.failed > 0 && `, ${c.failed} failed`}
          </p>
        ) : (
          <>
            <progress max={c.total} value={c.finished} />
            <p className="card-sub">
              {c.finished} of {c.total} agents finished
            </p>
          </>
        ))}
      {done && (
        <button className="btn-subtle" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  );
}
