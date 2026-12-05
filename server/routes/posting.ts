import type { FastifyInstance } from 'fastify';

import { OWN_PR_REFUSED } from '../../shared/review';
import { AgentRunError, runOnce } from '../agents/runOnce';
import { applyConsolidation, buildConsolidationPrompt, consolidationSpec } from '../consolidation';
import { type Draft, listDrafts } from '../drafts';
import { GhPostError } from '../github';
import {
  buildPreviewFromDrafts,
  DraftsChanged,
  isOwnPr,
  listPostedReviews,
  postReview,
  type PreviewComment,
  previewContext,
  renderPreview,
  REVIEW_EVENTS,
  type ReviewEvent,
} from '../posting';
import { runLabel } from '../review/runNames';
import { getSession, hasSession } from '../sessions';
import { idParam, openSession, prOnly, requestSignal, type RouteContext } from './context';

// Posting (spec §10): the preview is only a proposal; nothing reaches GitHub until the user
// confirms it with a POST to posted-reviews.
export function registerPostingRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, exec, github, now, runner, agentRuns } = ctx;
  const pr = prOnly(db);

  const postingDeps = { db, exec, github, now };

  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/post-preview',
    { schema: idParam, preHandler: pr },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      // Drafts a rebase flagged (stale) point at lines of an older head, so they aren't posted;
      // follow-ups are replies in their threads, listed apart in the preview (#24).
      const drafts = listDrafts(db, session.id).filter((d) => !d.stale && d.followUp === null);
      const preview = await buildPreviewFromDrafts(
        drafts,
        await previewContext(postingDeps, session),
      );
      return { ...preview, agentsRunning: agentRuns.running(session.id) };
    },
  );

  // Claude consolidation of the accepted drafts (spec §10.1). Waits for the agent; if the
  // client goes away first, the agent is cancelled. On failure the UI falls back to
  // GET post-preview.
  app.post<{ Params: { id: number }; Body: { polishMine?: boolean } | undefined }>(
    '/api/sessions/:id/consolidated-preview',
    {
      schema: {
        ...idParam,
        body: { type: 'object', properties: { polishMine: { type: 'boolean' } } },
      },
      preHandler: pr,
    },
    async (req, reply) => {
      const session = await openSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such open session' });
      if (agentRuns.running(session.id))
        return reply.code(409).send({ error: 'Reviewers are still running' });
      const signal = requestSignal(agentRuns, reply.raw, session.id);
      // Follow-ups are never consolidated: not merged, rewritten or mentioned (#23).
      const drafts = listDrafts(db, session.id).filter(
        (d) => d.state === 'accepted' && !d.stale && d.followUp === null,
      );
      const previewCtx = await previewContext(postingDeps, session);
      if (drafts.length === 0) return renderPreview([], '', previewCtx);

      const author = (d: Draft) =>
        d.agentRunId === null ? 'user' : `${agentRuns.get(d.agentRunId)?.name ?? 'an'} agent`;
      const prompt = buildConsolidationPrompt(drafts, req.body?.polishMine ?? false, author);
      const input = { cwd: session.worktreePath, prompt, labels: { pr: runLabel(session) } };
      let result;
      try {
        result = await runOnce(runner, consolidationSpec(), input, {
          signal,
        });
      } catch (e) {
        if (e instanceof AgentRunError)
          return reply.code(502).send({ error: `Consolidation failed: ${e.message}` });
        throw e;
      }
      return renderPreview(applyConsolidation(drafts, result), result.summary, previewCtx);
    },
  );

  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/posted-reviews',
    { schema: idParam },
    async (req, reply) => {
      if (!hasSession(db, req.params.id)) return reply.code(404).send({ error: 'No such session' });
      return listPostedReviews(db, req.params.id);
    },
  );

  app.post<{
    Params: { id: number };
    Body: {
      event: ReviewEvent;
      body: string;
      comments: PreviewComment[];
      summaryDraftIds: number[];
      followUpDraftIds?: number[];
      another?: boolean;
    };
  }>(
    '/api/sessions/:id/posted-reviews',
    {
      preHandler: pr,
      schema: {
        ...idParam,
        body: {
          type: 'object',
          required: ['event', 'body', 'comments', 'summaryDraftIds'],
          properties: {
            event: { enum: REVIEW_EVENTS },
            body: { type: 'string' },
            another: { type: 'boolean' }, // required once a review was posted for the session
            // The drafts the preview put in the summary; each comment names its own (#20).
            summaryDraftIds: { type: 'array', items: { type: 'integer' } },
            // Accepted follow-ups to post as replies in their threads (#24), bodies from the drafts.
            followUpDraftIds: { type: 'array', items: { type: 'integer' } },
            comments: {
              type: 'array',
              items: {
                type: 'object',
                required: ['path', 'line', 'endLine', 'body', 'draftIds'],
                properties: {
                  path: { type: 'string', minLength: 1 },
                  line: { type: 'integer', minimum: 1 },
                  endLine: { type: 'integer', minimum: 1 },
                  body: { type: 'string', minLength: 1 },
                  draftIds: { type: 'array', items: { type: 'integer' }, minItems: 1 },
                },
              },
            },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      if (agentRuns.running(session.id))
        return reply.code(409).send({ error: 'Reviewers are still running' });
      const { another, ...review } = req.body;
      if (!another && listPostedReviews(db, session.id).length > 0) {
        return reply.code(409).send({ error: 'A review was already posted for this session' });
      }
      if (review.event !== 'COMMENT' && (await isOwnPr(postingDeps, session)))
        return reply.code(422).send({ error: OWN_PR_REFUSED });
      try {
        return await postReview(postingDeps, session, review);
      } catch (e) {
        if (e instanceof DraftsChanged) return reply.code(409).send({ error: e.message });
        if (e instanceof GhPostError)
          return reply.code(502).send({ error: `GitHub rejected the review: ${e.message}` });
        throw e;
      }
    },
  );
}
