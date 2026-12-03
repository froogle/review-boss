import type { FastifyInstance } from 'fastify';

import { runOnce } from '../agents/runOnce';
import { getFileDiff, isSafeRepoPath, lineCount, listChangedFiles, readHeadFile } from '../diff';
import {
  buildExplainPrompt,
  cachedExplanation,
  checkSymbols,
  explainSpec,
  saveExplanation,
} from '../explain';
import { findRepo } from '../github';
import { EMPTY_CONFIG, largePrOptions } from '../review/config';
import { getDiffSize } from '../review/largePr';
import { reviewPlan } from '../review/plan';
import { reviewThreadList } from '../review/pushback';
import { runLabel } from '../review/runNames';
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
