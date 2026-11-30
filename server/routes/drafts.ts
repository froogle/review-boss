import type { FastifyInstance } from 'fastify';

import { listChangedFiles } from '../diff';
import {
  addDraft,
  deleteDraft,
  describeDuplicate,
  describeThread,
  type Draft,
  type DraftView,
  getDraft,
  isOnDiff,
  listDrafts,
  setDraftState,
  updateDraftBody,
} from '../drafts';
import type { Session } from '../session';
import { getSession, hasSession } from '../sessions';
import { idParam, type RouteContext, sessionRange } from './context';

const POSTED = 'This draft was posted'; // a posted draft keeps what was sent (#20)
// A suppressed draft (#22) only becomes a suggestion again (Restore) before anything else.
const SUPPRESSED = 'Restore this draft first';

// The draft queue (spec §9): suggested drafts from agents and the user's own comments.
export function registerDraftRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, exec, agentRuns } = ctx;

  // Diffs run in the main repo (which holds the fetched objects), so they still work after close.
  const rangeOf = (s: Session) => sessionRange(exec, s);
  const diffRange = async (id: number) => {
    const s = await getSession(db, id);
    return s && rangeOf(s);
  };

  // The queue shows which agent a suggestion came from (spec §9), and what a suppressed draft
  // repeats (#22).
  const named = (d: Draft): DraftView => ({
    ...d,
    agentName: d.agentRunId === null ? null : (agentRuns.get(d.agentRunId)?.name ?? null),
    duplicateOf: describeDuplicate(db, d),
    thread: describeThread(db, d),
  });

  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/drafts',
    { schema: idParam },
    async (req, reply) => {
      if (!hasSession(db, req.params.id)) return reply.code(404).send({ error: 'No such session' });
      return listDrafts(db, req.params.id).map(named);
    },
  );

  // Your own comment: always accepted, anchored to the session's head (spec §9).
  app.post<{
    Params: { id: number };
    Body: { file: string; line: number; endLine?: number; body: string };
  }>(
    '/api/sessions/:id/drafts',
    {
      schema: {
        ...idParam,
        body: {
          type: 'object',
          required: ['file', 'line', 'body'],
          properties: {
            file: { type: 'string', minLength: 1 },
            line: { type: 'integer', minimum: 1 },
            endLine: { type: 'integer', minimum: 1 },
            body: { type: 'string', minLength: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const range = await diffRange(req.params.id);
      if (!range) return reply.code(404).send({ error: 'No such session' });
      const { file, line, body } = req.body;
      const endLine = req.body.endLine ?? line;
      if (endLine < line) return reply.code(400).send({ error: 'endLine is before line' });
      const changed = (await listChangedFiles(range)).find((f) => f.path === file);
      return named(
        addDraft(db, {
          sessionId: req.params.id,
          origin: 'user',
          agentRunId: null,
          state: 'accepted',
          file,
          line,
          endLine,
          body,
          suggestedFix: null,
          anchoredSha: range.headSha,
          onDiff: changed !== undefined && isOnDiff(changed.hunks, line, endLine),
        }),
      );
    },
  );

  const draftParams = {
    params: {
      type: 'object',
      properties: { id: { type: 'integer' }, draftId: { type: 'integer' } },
    },
  };

  // Edit the body and/or accept or discard (spec §9: only accepted drafts get posted); `suggested`
  // undoes an agent draft's decision (#41) and restores a suppressed one (#22), which allows
  // nothing else first.
  app.patch<{
    Params: { id: number; draftId: number };
    Body: { body?: string; state?: Draft['state'] };
  }>(
    '/api/sessions/:id/drafts/:draftId',
    {
      schema: {
        ...draftParams,
        body: {
          type: 'object',
          minProperties: 1,
          additionalProperties: false,
          properties: {
            body: { type: 'string', minLength: 1 },
            state: { enum: ['suggested', 'accepted', 'discarded'] },
          },
        },
      },
    },
    async (req, reply) => {
      const { id, draftId } = req.params;
      let draft = getDraft(db, id, draftId);
      if (draft?.state === 'posted') return reply.code(409).send({ error: POSTED });
      if (
        draft?.state === 'suppressed' &&
        (req.body.body !== undefined || req.body.state !== 'suggested')
      )
        return reply.code(409).send({ error: SUPPRESSED });
      if (draft?.origin === 'user' && req.body.state === 'suggested')
        return reply.code(400).send({ error: 'Your own drafts are not suggestions' });
      if (draft && req.body.body !== undefined)
        draft = updateDraftBody(db, id, draftId, req.body.body);
      if (draft && req.body.state !== undefined)
        draft = setDraftState(db, id, draftId, req.body.state);
      return draft ? named(draft) : reply.code(404).send({ error: 'No such draft' });
    },
  );

  app.delete<{ Params: { id: number; draftId: number } }>(
    '/api/sessions/:id/drafts/:draftId',
    { schema: draftParams },
    async (req, reply) => {
      if (getDraft(db, req.params.id, req.params.draftId)?.state === 'posted')
        return reply.code(409).send({ error: POSTED });
      if (!deleteDraft(db, req.params.id, req.params.draftId))
        return reply.code(404).send({ error: 'No such draft' });
      return reply.code(204).send();
    },
  );
}
