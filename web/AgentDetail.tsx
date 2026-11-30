import { type JSX, type SubmitEvent, useState } from 'react';

import { errorMessage } from '../shared/errors';
import { colour, STATUS_CLASS, statusLabel } from './agentStatus';
import { AgentTranscript } from './AgentTranscript';
import { type AgentRun, type Finding, postJson, type StoredEntry } from './api';
import { DraftControls } from './DraftControls';
import { type DraftsApi, isDecided } from './draftQueue';
import { Markdown } from './Markdown';
import {
  Chevron,
  Location,
  OpenInCodeView,
  ReviewBody,
  ReviewCardHead,
  splitTitle,
  SuggestedFix,
} from './ReviewCard';
import { useReviewFocus } from './reviewFocus';
import { Spinner } from './Spinner';

const SEVERITIES: Finding['severity'][] = ['blocker', 'major', 'minor', 'nit'];
const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// Agent detail (spec §4): verdict, findings by severity with their suggested drafts, rules used,
// the run's transcript and "Re-run with extra instructions" (§6.9).
export function AgentDetail({
  sessionId,
  run,
  live,
  drafts,
}: {
  sessionId: number;
  run: AgentRun;
  live: StoredEntry[];
  drafts?: DraftsApi | undefined;
}): JSX.Element {
  const jump = useReviewFocus() ?? undefined;
  const c = colour(run);
  // The rules the server sent (P2), marking those the model cited; cited ones it wasn't sent
  // (a general checklist, or runs from before rulesSent was stored) are listed after them.
  const sent = run.rulesSent;
  const cited = new Set(run.rulesUsed.map((r) => r.name));
  const citedOnly = run.rulesUsed.filter((r) => sent.every((s) => s.name !== r.name));
  return (
    <section aria-label={`${run.name} details`} className="panel stack agent-detail">
      <h3>{run.name}</h3>
      <p className={`row ${STATUS_CLASS[c]}`}>
        <span className="badge">{statusLabel(run)}</span>
        {run.error !== null && run.error !== '' && <span>{run.error}</span>}
      </p>
      {run.extraInstructions !== null && run.extraInstructions !== '' && (
        <p>
          <small className="muted">Extra instructions:</small> {run.extraInstructions}
        </p>
      )}
      {run.summary !== null && run.summary !== '' && (
        <Markdown className="agent-summary" jump={jump}>
          {legacyBullets(run.summary)}
        </Markdown>
      )}
      {SEVERITIES.map((sev) => {
        const findings = run.findings.filter((f) => f.severity === sev);
        if (findings.length === 0) return null;
        return (
          <section key={sev} aria-label={`${capitalised(sev)} findings`} className="stack">
            <h4>
              <span className={`badge sev-${sev}`}>{sev}</span> {findings.length}
            </h4>
            {findings.map((f) => (
              <FindingItem key={f.id} finding={f} drafts={drafts} />
            ))}
          </section>
        );
      })}
      {run.status === 'done' && run.findings.length === 0 && run.agentKey !== 'follow-up' && (
        <p className="empty-state">
          <strong>No findings</strong>
          {run.name} found nothing to comment on.
        </p>
      )}
      {sent.length > 0 && (
        <>
          <h4>Rules sent</h4>
          <ul aria-label="Rules sent" className="rows rules-used">
            {sent.map((r) => (
              <li key={r.name}>
                <code>{r.name}</code> <span className={`badge rule-${r.source}`}>{r.source}</span>
                {r.scope !== undefined && r.scope !== '' && (
                  <span className="muted"> {r.scope}</span>
                )}
                {r.truncated && <span className="badge status-working"> truncated</span>}
                {r.skipped && <span className="badge status-error"> skipped</span>}
                {cited.has(r.name) && <span className="badge status-pass"> cited</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {citedOnly.length > 0 && (
        <>
          <h4>{sent.length > 0 ? 'Also cited' : 'Rules used'}</h4>
          <ul aria-label="Rules used" className="rows rules-used">
            {citedOnly.map((r) => (
              <li key={`${r.source}:${r.name}`}>
                <code>{r.name}</code> <span className={`badge rule-${r.source}`}>{r.source}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <AgentTranscript
        sessionId={sessionId}
        runId={run.id}
        live={live}
        finished={run.status === 'done' || run.status === 'error'}
      />
      <Rerun sessionId={sessionId} run={run} />
    </section>
  );
}

function Rerun({ sessionId, run }: { sessionId: number; run: AgentRun }) {
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const active = run.status === 'queued' || run.status === 'working';

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      await postJson(`/api/sessions/${sessionId}/agents/${run.agentKey}/run`, {
        extraInstructions: text,
      });
      setText('');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="rerun-form" onSubmit={(e) => void submit(e)}>
      <label htmlFor={`rerun-${run.id}`}>Extra instructions</label>
      <textarea
        id={`rerun-${run.id}`}
        value={text}
        rows={4}
        placeholder="e.g. Focus on N+1 queries in the orders table"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (!pending && !active && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.currentTarget.form?.requestSubmit();
          }
        }}
      />
      <small className="muted">
        Replaces {run.name}'s suggestions you haven't accepted, edited or discarded. Ctrl+Enter to
        run.
      </small>
      <button type="submit" disabled={pending || active}>
        {pending && <Spinner />} {pending ? 'Starting re-run' : 'Re-run with extra instructions'}
      </button>
      {error !== null && <p role="alert">Re-run failed: {error}</p>}
    </form>
  );
}

// A decided finding (its draft accepted, discarded or suppressed as a repeat) rolls up to one line
// until opened (#41, #22).
function FindingItem({
  finding: f,
  drafts,
}: {
  finding: Finding;
  drafts?: DraftsApi | undefined;
}): JSX.Element {
  const draft = [...(drafts?.drafts ?? []), ...(drafts?.suppressed ?? [])].find(
    (d) => d.findingId === f.id,
  );
  const [open, setOpen] = useState(false);
  const title = (draft && splitTitle(draft.body).title) ?? f.title;
  const decided = !!draft && isDecided(draft);
  const rolled = decided && !open;
  const range = { line: f.line, endLine: f.endLine ?? f.line };
  const state = draft ? ` draft-${draft.state}` : '';
  return (
    <article
      className={`review-card accent-left sev-${f.severity}${state}${rolled ? ' rolled selectable' : ''}`}
      onClick={(e) => {
        if (rolled && !(e.target instanceof Element && e.target.closest('a, button'))) {
          setOpen(true);
        }
      }}
    >
      <ReviewCardHead
        title={title}
        state={draft?.state}
        Heading="h5"
        after={decided && <Chevron open={open} onToggle={() => setOpen(!open)} label={title} />}
      />
      {rolled && <Location file={f.file} range={range} />}
      {!rolled && (
        <>
          <div className="review-card-meta">
            <Location file={f.file} range={range} />
            <OpenInCodeView file={f.file} line={f.line} draftRef={{ findingId: f.id }} />
          </div>
          {draft && drafts ? (
            <DraftControls draft={draft} drafts={drafts} />
          ) : (
            <>
              <ReviewBody text={f.body} />
              {f.suggestedFix !== null && f.suggestedFix !== '' && (
                <SuggestedFix fix={f.suggestedFix} file={f.file} />
              )}
            </>
          )}
        </>
      )}
    </article>
  );
}

// Summaries from before they were asked for as Markdown put bullets inline: "Lead. - a - b".
const legacyBullets = (s: string): string =>
  !s.includes('\n') && (s.match(/ - (?=\S)/g)?.length ?? 0) >= 2
    ? s.replaceAll(/ - (?=\S)/g, '\n- ')
    : s;
