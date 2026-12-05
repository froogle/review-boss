import { errorMessage } from '../../shared/errors';
import { addDraft, listPrHistory } from '../drafts';
import { type FollowUpOutput, resolveFollowUps } from './followUp';
import type { FollowUpBrief } from './plan';
import { answeredReplies, type Pushback, replyKey } from './pushback';
import type { RunDriver } from './runDriver';

// A follow-up agent's run (#23): one agent answers every pushback thread, and each answer becomes a
// suggested follow-up draft linked to its thread and the reply it answers.
export async function runFollowUp(run: RunDriver, brief: FollowUpBrief): Promise<void> {
  if (brief.pushback.length === 0) {
    // A retry once every reply has been answered.
    run.update(`summary = ?`, 'No replies to answer');
    run.finish();
    return;
  }
  const r = await run.runAgent(brief.spec, brief.prompt, { diff: brief.diff });
  if (!r) return;
  if ('error' in r) {
    run.fail(r.error);
    return;
  }
  try {
    saveFollowUps(run, r.output, r.model, brief.pushback);
  } catch (e) {
    run.fail(`Could not save the result: ${errorMessage(e)}`);
    return;
  }
  run.finish();
}

function saveFollowUps(
  run: RunDriver,
  output: FollowUpOutput,
  model: string | null,
  pushback: Pushback[],
) {
  if (run.isStopped()) return;
  const { id, session } = run;
  const { db } = run.deps;
  const answers = resolveFollowUps(output, pushback);
  db.transaction(() => {
    // Another run may have answered a reply since this one's threads were read: never answer twice.
    const answered = answeredReplies(listPrHistory(db, session.id));
    let added = 0;
    for (const { pushback: p, body } of answers) {
      const nodeId = p.thread.nodeId;
      if (nodeId === null || answered.has(replyKey(nodeId, p.reply.id))) continue;
      const line = Math.max(1, p.thread.startLine ?? p.thread.line);
      addDraft(db, {
        sessionId: session.id,
        origin: 'agent',
        agentRunId: id,
        state: 'suggested',
        file: p.thread.path,
        line,
        endLine: Math.max(line, p.thread.line),
        body,
        suggestedFix: null,
        anchoredSha: session.headSha,
        onDiff: false,
        followUp: { threadNodeId: nodeId, commentId: p.reply.id },
      });
      added++;
    }
    db.prepare(
      `UPDATE agent_runs SET summary = ?, raw_result = ?, model = COALESCE(?, model) WHERE id = ?`,
    ).run(
      `Answered ${added} of ${pushback.length} ${pushback.length === 1 ? 'thread' : 'threads'}`,
      JSON.stringify(output),
      model,
      id,
    );
  })();
}
