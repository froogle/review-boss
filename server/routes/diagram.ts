import type { FastifyInstance } from 'fastify';

import { AgentRunError, runOnce } from '../agents/runOnce';
import {
  buildNodeChatPrompt,
  clearThread,
  listTurns,
  nodeChatSpec,
  saveExchange,
  threadNodeIds,
} from '../nodeChat';
import { expandNode } from '../review/expand';
import { runLabel } from '../review/runNames';
import {
  type DiagramLayout,
  diagramLayoutSchema,
  getSessionDiagram,
  saveDiagramLayout,
} from '../review/sessionDiagram';
import { getSession } from '../sessions';
import {
  idParam,
  openSession,
  requestSignal,
  type RouteContext,
  streamAgentReply,
} from './context';

// The session's change map (spec §7): the Cartographer's diagram, its manual layout, expanding a
// node, and chatting about a node (#42, #44).
export function registerDiagramRoutes(app: FastifyInstance, ctx: RouteContext): void {
  const { db, exec, github, now, runner, agentRuns } = ctx;

  // The Cartographer's latest successful map for this session (spec §7); 404 until there is one.
  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/diagram',
    { schema: idParam },
    async (req, reply) => {
      return (
        getSessionDiagram(db, req.params.id) ?? reply.code(404).send({ error: 'No diagram yet' })
      );
    },
  );

  // The user's manual layout (#23): saved after each drag, cleared by Reset layout.
  app.put<{ Params: { id: number }; Body: DiagramLayout }>(
    '/api/sessions/:id/diagram/layout',
    { schema: { ...idParam, body: diagramLayoutSchema } },
    async (req, reply) => {
      if (!saveDiagramLayout(db, req.params.id, req.body))
        return reply.code(404).send({ error: 'No diagram yet' });
      return reply.code(204).send();
    },
  );
  app.delete<{ Params: { id: number } }>(
    '/api/sessions/:id/diagram/layout',
    { schema: idParam },
    async (req, reply) => {
      if (!saveDiagramLayout(db, req.params.id, null))
        return reply.code(404).send({ error: 'No diagram yet' });
      return reply.code(204).send();
    },
  );

  // Pulls one node's neighbours into the stored diagram (spec §7): a long request when it needs
  // an agent run; the client going away cancels it.
  app.post<{ Params: { id: number }; Body: { nodeId: string } }>(
    '/api/sessions/:id/diagram/expand',
    {
      schema: {
        ...idParam,
        body: { type: 'object', required: ['nodeId'], properties: { nodeId: { type: 'string' } } },
      },
    },
    async (req, reply) => {
      const session = await openSession(db, req.params.id);
      let diagram;
      try {
        diagram =
          session &&
          (await expandNode(
            { db, exec, now, runner },
            session,
            req.body.nodeId,
            requestSignal(agentRuns, reply.raw, session.id),
          ));
      } catch (e) {
        if (e instanceof AgentRunError)
          return reply.code(502).send({ error: `Expanding failed: ${e.message}` });
        throw e;
      }
      return diagram ?? reply.code(404).send({ error: 'No such open session or diagram node' });
    },
  );

  const threadParams = {
    schema: {
      params: {
        type: 'object',
        properties: { id: { type: 'integer' }, nodeId: { type: 'string' } },
      },
    },
  };

  // The nodes of the current map that have a chat thread (#45); none without a map; still
  // readable after the session is closed.
  app.get<{ Params: { id: number } }>(
    '/api/sessions/:id/diagram/chat',
    { schema: idParam },
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      return { nodeIds: threadNodeIds(db, session.id) };
    },
  );

  // A node's chat thread (#42), oldest turn first, and the head a new turn runs against (#44);
  // still readable after the session is closed.
  app.get<{ Params: { id: number; nodeId: string } }>(
    '/api/sessions/:id/diagram/chat/:nodeId',
    threadParams,
    async (req, reply) => {
      const session = await getSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such session' });
      return { turns: listTurns(db, session.id, req.params.nodeId), headSha: session.headSha };
    },
  );

  // Asks one question about a node (#42), with the thread so far (#43). Streams NDJSON: `{step}`
  // progress lines, then `{answer}` or `{error}`. The question is stored with its answer, so a
  // turn that fails or is cancelled (the client going away, from the start, cancels the agent)
  // leaves nothing. One turn at a time per thread: `running` holds `session:node` while a turn
  // builds its prompt and runs, and a second one is refused with 409.
  const running = new Set<string>();
  app.post<{ Params: { id: number }; Body: { nodeId: string; message: string } }>(
    '/api/sessions/:id/diagram/chat',
    {
      schema: {
        ...idParam,
        body: {
          type: 'object',
          required: ['nodeId', 'message'],
          properties: {
            nodeId: { type: 'string', minLength: 1 },
            message: { type: 'string', pattern: '\\S' }, // not empty or only whitespace
          },
        },
      },
    },
    async (req, reply) => {
      const session = await openSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such open session' });
      const { nodeId, message } = req.body;
      const thread = `${session.id}:${nodeId}`;
      if (running.has(thread))
        return reply.code(409).send({ error: 'A question about this node is already running' });
      running.add(thread);
      try {
        const signal = requestSignal(agentRuns, reply.raw, session.id);
        const deps = { db, exec, github, agentRuns };
        const prompt = await buildNodeChatPrompt(deps, session, nodeId, message);
        if (prompt === undefined)
          return await reply.code(404).send({ error: 'No such diagram node' });

        await streamAgentReply(reply, async (onStatus) => {
          const input = { cwd: session.worktreePath, prompt, labels: { pr: runLabel(session) } };
          const { answer } = await runOnce(runner, nodeChatSpec(), input, { signal, onStatus });
          saveExchange(db, session, nodeId, { question: message, answer }, now());
          return { answer };
        });
      } finally {
        running.delete(thread);
      }
    },
  );

  // Clear (#44): deletes a node's thread (204, also when it has no turns); 409 while a turn runs
  // on it, as that turn's question and answer would be stored after the clear.
  app.delete<{ Params: { id: number; nodeId: string } }>(
    '/api/sessions/:id/diagram/chat/:nodeId',
    threadParams,
    async (req, reply) => {
      const session = await openSession(db, req.params.id);
      if (!session) return reply.code(404).send({ error: 'No such open session' });
      if (running.has(`${session.id}:${req.params.nodeId}`))
        return reply.code(409).send({ error: 'A question about this node is still running' });
      clearThread(db, session.id, req.params.nodeId);
      return reply.code(204).send();
    },
  );
}
