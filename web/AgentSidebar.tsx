import { type JSX, useEffect, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { AgentDetail } from './AgentDetail';
import { colour, STATUS_CLASS, statusLabel } from './agentStatus';
import { type AgentRun, getJson, postJson, type Session, type SessionConfig } from './api';
import type { DraftsApi } from './draftQueue';
import { OpenInTerminal } from './OpenInTerminal';
import { PromptDialog } from './PromptDialog';
import type { Rebase } from './Rebase';
import { RerunAll } from './RerunAll';
import { useSessionEvents } from './sessionEvents';
import { Spinner } from './Spinner';

// Left sidebar (spec §4): one card per agent, kept live over the session's SSE stream
// (sessionEvents.tsx). Clicking a card toggles its detail view. With `session` + `rebase` (SessionView)
// the header offers Re-run everything (#33).
export function AgentSidebar({
  sessionId,
  drafts,
  session,
  rebase,
}: {
  sessionId: number;
  drafts?: DraftsApi;
  session?: Session;
  rebase?: Rebase;
}): JSX.Element {
  const { runs, live } = useSessionEvents(sessionId);
  const [error, setError] = useState<string | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [reviewerErrors, setReviewerErrors] = useState<string[]>([]);
  const [runnerFallback, setRunnerFallback] = useState<string | null>(null);

  const [openKey, setOpenKey] = useState<string | null>(null);
  const [promptOf, setPromptOf] = useState<AgentRun | null>(null);
  // The agents the session's repo has a prompt override for (#45).
  const [customised, setCustomised] = useState<ReadonlySet<string>>(new Set());

  // The repo's .pr-review/config.json (base commit) and its customised agents. A failed check
  // stays quiet: runs report it too.
  useEffect(() => {
    getJson<SessionConfig>(`/api/sessions/${sessionId}/config`)
      .then((c) => {
        setConfigError(c.error);
        setReviewerErrors(c.reviewerErrors);
        setCustomised(new Set(c.customised));
      })
      .catch(() => {
        // stays quiet (see above)
      });
  }, [sessionId]);

  // Agents normally run in hc terminals; say so quietly when the server fell back to claude -p.
  useEffect(() => {
    getJson<{ fallback: string | null }>('/api/runner')
      .then((r) => setRunnerFallback(r.fallback))
      .catch(() => {
        // without the runner's answer there is nothing to say
      });
  }, []);

  async function post(url: string) {
    setError(null);
    try {
      await postJson(url);
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const open = runs?.find((r) => r.agentKey === openKey);
  return (
    <aside aria-label="Agents" className="stack">
      <div className="row agents-head">
        <h2>Agents</h2>
        {session && rebase && runs !== null && runs.length > 0 && (
          <RerunAll session={session} rebase={rebase} runs={runs} />
        )}
      </div>
      {runnerFallback !== null && (
        <p className="card-sub muted" title={`Running agents with claude -p: ${runnerFallback}`}>
          Headless agents · hc unavailable
        </p>
      )}
      {configError !== null && <p role="alert">{configError}</p>}
      {reviewerErrors.map((e) => (
        <p key={e} role="alert">
          {e}
        </p>
      ))}
      {runs?.length === 0 && (
        <button
          className="btn-primary"
          onClick={() => void post(`/api/sessions/${sessionId}/review`)}
        >
          Start review
        </button>
      )}
      {runs?.map((run) => (
        <AgentCard
          key={run.agentKey}
          run={run}
          customised={customised.has(run.agentKey)}
          open={openKey === run.agentKey}
          onToggle={() => setOpenKey((k) => (k === run.agentKey ? null : run.agentKey))}
          onRetry={() => void post(`/api/sessions/${sessionId}/agents/${run.agentKey}/run`)}
          onPrompt={() => setPromptOf(run)}
        />
      ))}
      {error !== null && <p role="alert">{error}</p>}
      {promptOf && (
        <PromptDialog
          sessionId={sessionId}
          agentKey={promptOf.agentKey}
          name={promptOf.name}
          onClose={() => setPromptOf(null)}
          onChange={(view) => {
            const key = promptOf.agentKey;
            setCustomised((s) => {
              const next = new Set(s);
              if (view.overridden) next.add(key);
              else next.delete(key);
              return next;
            });
            setPromptOf(null);
          }}
        />
      )}
      {open && (
        // A drawer over the main area (styles.css .agent-drawer), not stacked under the cards.
        <div className="agent-drawer">
          <button
            className="btn-subtle agent-drawer-close"
            aria-label={`Close ${open.name} details`}
            onClick={() => setOpenKey(null)}
          >
            ✕
          </button>
          <AgentDetail
            sessionId={sessionId}
            run={open}
            live={live[open.id] ?? []}
            drafts={drafts}
          />
        </div>
      )}
    </aside>
  );
}

function AgentCard({
  run,
  customised,
  open,
  onToggle,
  onRetry,
  onPrompt,
}: {
  run: AgentRun;
  customised: boolean; // the repo has a prompt override for the agent
  open: boolean;
  onToggle: () => void;
  onRetry: () => void;
  onPrompt: () => void;
}) {
  const c = colour(run);
  const map = run.agentKey === 'cartographer'; // draws the diagram; has no findings
  const followUp = run.agentKey === 'follow-up'; // writes follow-ups (#23), not findings
  const status = map && run.status === 'done' ? 'Map ready' : statusLabel(run);
  const active = run.status === 'queued' || run.status === 'working';
  return (
    <article
      aria-label={run.name}
      aria-expanded={open}
      aria-current={open || undefined}
      tabIndex={0}
      className={`card ${STATUS_CLASS[c]}`}
      onClick={onToggle}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onToggle();
        }
      }}
    >
      <span className="card-icon">{active ? <Spinner /> : run.name[0]}</span>
      <span className="card-body">
        <span className="card-label">
          {run.name}
          {customised && <span className="badge"> customised</span>}
        </span>
        <span className="card-sub">
          {status}
          {run.status === 'done' &&
            run.verdict !== 'no-rules' &&
            !map &&
            !followUp &&
            ` · ${run.findings.length} finding${run.findings.length === 1 ? '' : 's'}`}
        </span>
        <span className="card-sub" title={tokenBreakdown(run)}>
          {formatTokens(run.inputTokens + run.outputTokens)} tokens
        </span>
        {run.status === 'error' && (
          <span className="card-sub" title={run.error ?? undefined}>
            {run.error}
          </span>
        )}
        {/* A run that finished with a note, e.g. its duplicate check failed (#22). */}
        {run.status === 'done' && run.error !== null && run.error !== '' && (
          <span className="card-sub card-warning" title={run.error}>
            {run.error}
          </span>
        )}
        {run.status === 'working' && (
          <OpenInTerminal sessionId={run.sessionId} agentKey={run.agentKey} />
        )}
      </span>
      {run.status === 'error' && (
        <button
          className="btn-subtle"
          onClick={(e) => {
            e.stopPropagation();
            onRetry();
          }}
        >
          Retry
        </button>
      )}
      <button
        className="btn-subtle"
        onClick={(e) => {
          e.stopPropagation();
          onPrompt();
        }}
      >
        Prompt
      </button>
    </article>
  );
}

function formatTokens(n: number) {
  return n < 1000 ? String(n) : `${(n / 1000).toFixed(1)}k`;
}

// An exact count; 'en' so the separators don't depend on the machine.
const exactCount = (v: number) => v.toLocaleString('en');

// The input split, output and turns (#88); undefined (no tooltip) for a run without the split.
function tokenBreakdown(run: AgentRun): string | undefined {
  const { freshInputTokens: fresh, cacheReadTokens: read, cacheCreationTokens: write } = run;
  const turns = run.numTurns;
  if (fresh === null || read === null || write === null || turns === null) return undefined;
  const parts = [
    `fresh input ${exactCount(fresh)}`,
    `cache read ${exactCount(read)}`,
    `cache write ${exactCount(write)}`,
    `output ${exactCount(run.outputTokens)}`,
    `${exactCount(turns)} turn${turns === 1 ? '' : 's'}`,
  ];
  return parts.join(' · ');
}
