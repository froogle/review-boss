import type { FastifyInstance } from 'fastify';

import { runOnce } from '../agents/runOnce';
import { getFileDiff, isSafeRepoPath, lineCount, listChangedFiles, readHeadFile } from '../diff';
import { discardFollowUps } from '../drafts';
import {
  buildExplainPrompt,
  cachedExplanation,
  checkSymbols,
  explainSpec,
  saveExplanation,
} from '../explain';
import { findRepo, GhPostError, ReplyUnconfirmed } from '../github';
import { EMPTY_CONFIG, largePrOptions } from '../review/config';
import { getDiffSize } from '../review/largePr';
import { reviewPlan } from '../review/plan';
import { reviewThreadList } from '../review/pushback';
import { runLabel } from '../review/runNames';
import { getReviewThreads } from '../reviewThreads';
import type { Session } from '../session';
import { getSession } from '../sessions';
import {
  idParam,
  openSession,
  prOnly,
  requestSignal,
  type RouteContext,
  sessionRange,
  streamAgentReply,
} from './context';

const PENDING_REPLY =
  'Your reply went into your pending review on GitHub. It will be published when you submit that review.';

// The code under review (spec §8): changed files, diffs, files at the head, existing GitHub review
// threads and Explain this code.
export function registerCodeRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, exec, github, now, runner, agentRuns } = ctx;
  const pr = prOnly(db);

  // Diffs run in the main repo (which holds the fetched objects), so they still work after close.
  const rangeOf = (s: Session) => sessionRange(exec, s);
  const diffRange = async (id: number) => {
    const s = await getSession(db, id);
    return s && rangeOf(s);
  };

  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/files',
    { schema: idParam },
    async (req, reply) => {
      const range = await diffRange(req.params.id);
      if (!range) return reply.code(404).send({ error: 'No such session' });
      return listChangedFiles(range);
    },
  );

  // For the "large PR" badge (spec §4, §6.5).
  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/size',
    { schema: idParam },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      const { config } = await reviewPlan(ctx, session);
      return getDiffSize(
        rangeOf(session),
        largePrOptions(config.ok ? config.config : EMPTY_CONFIG),
      );
    },
  );

  app.get<{ Params: { id: number }; Querystring: { path: string } }>(
    '/api/sessions/:id/diff',
    {
      schema: {
        ...idParam,
        querystring: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      const range = await diffRange(req.params.id);
      if (!range) return reply.code(404).send({ error: 'No such session' });
      return (
        (await getFileDiff(range, req.query.path)) ??
        reply.code(404).send({ error: 'File not in this PR' })
      );
    },
  );

  // Any file at the PR head, for the read-only code view of unchanged diagram nodes (spec §8).
  app.get<{ Params: { id: number }; Querystring: { path: string } }>(
    '/api/sessions/:id/file',
    {
      schema: {
        ...idParam,
        querystring: {
          type: 'object',
          required: ['path'],
          properties: { path: { type: 'string' } },
        },
      },
    },
    async (req, reply) => {
      const range = await diffRange(req.params.id);
      if (!range) return reply.code(404).send({ error: 'No such session' });
      if (!isSafeRepoPath(req.query.path))
        return reply.code(400).send({ error: 'Path must be relative to the repo root' });
      return (
        (await readHeadFile(range, req.query.path)) ??
        reply.code(404).send({ error: 'No such file at the PR head' })
      );
    },
  );
  // Refetches the PR's existing review threads from GitHub, stores and returns them (spec §8), with
  // the threads to answer (#80).
  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/review-threads',
    { schema: idParam, preHandler: pr },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      const repo = session && findRepo(db, session.repo);
      if (!session || !repo) return reply.code(404).send({ error: 'No such session' });
      return reviewThreadList({ db, github }, repo, session);
    },
  );

  // The thread routes (#81, #82): a thread of a PR session, by its GitHub node id.
  const threadParams = {
    type: 'object',
    properties: { id: { type: 'integer' }, nodeId: { type: 'string' } },
  } as const;
  const sessionRepo = async (id: number) => {
    const session = await getSession(db, id);
    return { session, repo: session && findRepo(db, session.repo) };
  };
  const hasThread = (sessionId: number, nodeId: string) =>
    getReviewThreads(db, sessionId).some((t) => t.nodeId === nodeId);

  // Replies in a thread straight away, outside any review (#81, ADR 0005), then refetches the
  // threads as review-threads does. A reply that exists but isn't published (it went into the
  // viewer's pending review) or can't be confirmed comes back with a warning, not an error: it
  // must not be sent again.
  app.post<{ Params: { id: number; nodeId: string }; Body: { body: string } }>(
    '/api/sessions/:id/threads/:nodeId/reply',
    {
      schema: {
        params: threadParams,
        body: {
          type: 'object',
          required: ['body'],
          properties: { body: { type: 'string' } },
        },
      },
      preHandler: pr,
    },
    async (req, reply) => {
      const { nodeId } = req.params;
      const { session, repo } = await sessionRepo(req.params.id);
      if (!session || !repo) return reply.code(404).send({ error: 'No such session' });
      if (req.body.body.trim() === '') return reply.code(400).send({ error: 'The reply is empty' });
      if (!hasThread(session.id, nodeId)) return reply.code(404).send({ error: 'No such thread' });
      let warning: string | null = null;
      try {
        const posted = await github.replyToThread(repo, nodeId, req.body.body);
        if (posted.pending) warning = PENDING_REPLY;
      } catch (e) {
        if (e instanceof GhPostError)
          return reply.code(502).send({ error: `GitHub did not post the reply: ${e.message}` });
        if (!(e instanceof ReplyUnconfirmed)) throw e;
        warning = `The reply may have been posted on GitHub, but GitHub's answer could not be read (${e.message}). Check the thread before sending it again.`;
      }
      return { ...(await reviewThreadList({ db, github }, repo, session)), warning };
    },
  );

  // Resolves a thread outside any review (#82, ADR 0005), then refetches the threads as
  // review-threads does. A failed resolve changes nothing here; GitHub's refusal comes back as 502.
  app.post<{ Params: { id: number; nodeId: string } }>(
    '/api/sessions/:id/threads/:nodeId/resolve',
    {
      schema: { params: threadParams },
      preHandler: pr,
    },
    async (req, reply) => {
      const { nodeId } = req.params;
      const { session, repo } = await sessionRepo(req.params.id);
      if (!session || !repo) return reply.code(404).send({ error: 'No such session' });
      if (!hasThread(session.id, nodeId)) return reply.code(404).send({ error: 'No such thread' });
      try {
        await github.resolveThread(repo, nodeId);
      } catch (e) {
        if (e instanceof GhPostError)
          return reply.code(502).send({ error: `GitHub did not resolve the thread: ${e.message}` });
        throw e;
      }
      discardFollowUps(db, nodeId);
      return reviewThreadList({ db, github }, repo, session);
    },
  );

  // Explain a selected range of a file at the PR head (#25). Streams NDJSON: `{step}` progress
  // lines, then `{explanation, cached}` or `{error}`. The client going away cancels the agent.
  app.post<{ Params: { id: number }; Body: { path: string; line: number; endLine: number } }>(
    '/api/sessions/:id/explain',
    {
      schema: {
        ...idParam,
        body: {
          type: 'object',
          required: ['path', 'line', 'endLine'],
          properties: {
            path: { type: 'string', minLength: 1 },
            line: { type: 'integer', minimum: 1 },
            endLine: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (req, reply) => {
      const session = await openSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such open session' });
      const sel = req.body;
      if (!isSafeRepoPath(sel.path))
        return reply.code(400).send({ error: 'Path must be relative to the repo root' });
      const file = await readHeadFile(rangeOf(session), sel.path);
      const content = file?.content;
      if (typeof content !== 'string')
        return reply.code(404).send({ error: 'No such text file at the PR head' });
      if (sel.endLine < sel.line || sel.endLine > lineCount(content))
        return reply.code(400).send({ error: 'Lines are outside the file' });
      const signal = requestSignal(agentRuns, reply.raw, session.id);

      const cached = cachedExplanation(db, session, sel);
      if (cached !== undefined)
        return reply
          .type('application/x-ndjson')
          .send(`${JSON.stringify({ ...cached, cached: true })}\n`);

      const prompt = await buildExplainPrompt({ db, exec, github }, session, sel, content);
      await streamAgentReply(reply, async (onStatus) => {
        const input = { cwd: session.worktreePath, prompt, labels: { pr: runLabel(session) } };
        const out = await runOnce(runner, explainSpec(), input, { signal, onStatus });
        const answer = { ...out, symbols: await checkSymbols(rangeOf(session), out.symbols) };
        saveExplanation(db, session, sel, answer, now());
        return { ...answer, cached: false };
      });
    },
  );
}
