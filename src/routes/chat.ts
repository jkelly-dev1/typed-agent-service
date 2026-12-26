import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AgentEvent } from '../agent/loop.js';
import { runAgent } from '../agent/loop.js';
import type { AppConfig } from '../config.js';
import { AppError, ValidationError } from '../errors.js';
import type { Provider } from '../providers/types.js';
import type { ToolRegistry } from '../tools/registry.js';

const ChatBodySchema = z.object({
  message: z.string().min(1).max(4000),
  system: z.string().min(1).max(2000).optional(),
});

const DEFAULT_SYSTEM = [
  'You are a careful assistant with tools. Use a tool whenever one applies',
  'instead of answering from memory: calculator for arithmetic, unit_convert',
  'for unit conversions, glossary_lookup for AI-governance terms. Answer',
  'glossary questions only from the tool result; if the tool reports the term',
  'is not found, say you do not have a definition rather than inventing one.',
  'Reply in plain text with no markdown formatting.',
].join(' ');

export interface ChatDeps {
  provider: Provider;
  registry: ToolRegistry;
  config: AppConfig;
}

interface CompletedRun {
  answer: string;
  iterations: number;
  tools: Array<{ name: string; input: unknown; ok: boolean; content: string }>;
}

/**
 * A terminal error event becomes a problem+json status, and each of the
 * service's own controls gets its own status: a client that left is 499,
 * the server time limit is 504, and the iteration cap is 500. A refusal by
 * the model is 422: the request was understood and will not be answered.
 *
 * The cap is not 502. That status states an upstream server returned something
 * invalid, and when the cap is reached every provider call has succeeded: the
 * service stopped because its own configured budget ran out. Reporting
 * that as an upstream failure sends whoever is debugging to the wrong system.
 * 500 says only "this end", which is true, and the body carries the code, the
 * cap and the count, which is what the caller needs to act on it.
 *
 * The other candidate, 429, is not used: it is scoped to request RATE and
 * it invites a retry, and an identical retry reaches the same cap immediately.
 * If the cap ever becomes a per-request budget the caller can raise, 429
 * becomes the right answer and this mapping should change with it.
 *
 * A code absent from this table is a provider failure, which IS 502.
 */
const STATUS_BY_CODE: Record<string, number> = {
  aborted: 499,
  timeout: 504,
  max_iterations_exceeded: 500,
  // The model stopped at a token limit. The output limit is this service's
  // setting, so the incomplete run is reported as this end's.
  truncated: 500,
  refused: 422,
};

function parseBody(request: FastifyRequest): z.infer<typeof ChatBodySchema> {
  const parsed = ChatBodySchema.safeParse(request.body);
  if (!parsed.success) throw new ValidationError(parsed.error);
  return parsed.data;
}

/**
 * Client disconnect and the server-side timeout both cancel the same run.
 * Disconnect is detected on the RESPONSE: `close` before the response has
 * finished writing means the client went away. (Listening on the request
 * instead is a trap: its `close` fires when the request body completes
 * normally, which aborts every run over real HTTP while passing under
 * inject-based tests.)
 */
function requestSignal(request: FastifyRequest, reply: FastifyReply, timeoutMs: number): AbortSignal {
  const clientAbort = new AbortController();
  // The socket is watched too: a response queued behind another on the same
  // connection emits no `close` of its own when the client leaves.
  const { socket } = request.raw;
  const leave = (): void => {
    if (!reply.raw.writableFinished) clientAbort.abort();
    socket.off('close', leave);
  };
  reply.raw.on('close', leave);
  socket.on('close', leave);
  return AbortSignal.any([clientAbort.signal, AbortSignal.timeout(timeoutMs)]);
}

async function collectRun(events: AsyncGenerator<AgentEvent>): Promise<CompletedRun> {
  const tools: CompletedRun['tools'] = [];
  let pending: { name: string; input: unknown } | undefined;
  for await (const event of events) {
    switch (event.type) {
      case 'token':
        break;
      case 'tool_call':
        pending = { name: event.name, input: event.input };
        break;
      case 'tool_result':
        tools.push({
          name: event.name,
          input: pending?.input,
          ok: event.ok,
          content: event.content,
        });
        pending = undefined;
        break;
      case 'done':
        return { answer: event.answer, iterations: event.iterations, tools };
      case 'error':
        throw new AppError(event.code, event.message, STATUS_BY_CODE[event.code] ?? 502);
    }
  }
  throw new AppError('incomplete_run', 'Agent stream ended without a terminal event', 502);
}

/** How long a client has to take the last frames of a run that was cut short. */
const LAST_FRAMES_MS = 5000;

/** Write one frame. False means the client is reading slower than the run writes. */
function sseWrite(reply: FastifyReply, event: AgentEvent): boolean {
  return reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

/** Wait until the socket takes more, the client leaves, or the run is canceled. */
async function drained(reply: FastifyReply, signal: AbortSignal): Promise<void> {
  if (signal.aborted || reply.raw.destroyed) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      reply.raw.off('drain', finish);
      reply.raw.off('close', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    reply.raw.on('drain', finish);
    reply.raw.on('close', finish);
    signal.addEventListener('abort', finish);
  });
}

export function registerChatRoutes(app: FastifyInstance, deps: ChatDeps): void {
  const { provider, registry, config } = deps;

  const startRun = (request: FastifyRequest, reply: FastifyReply) => {
    const body = parseBody(request);
    const signal = requestSignal(request, reply, config.REQUEST_TIMEOUT_MS);
    const events = runAgent({
      provider,
      registry,
      system: body.system ?? DEFAULT_SYSTEM,
      userMessage: body.message,
      maxIterations: config.MAX_TOOL_ITERATIONS,
      maxTokens: config.MAX_TOKENS,
      signal,
      log: request.log,
    });
    return { events, signal };
  };

  // Buffered JSON: the whole run in one response body.
  app.post('/v1/chat', async (request, reply) => {
    const run = await collectRun(startRun(request, reply).events);
    return {
      provider: provider.name,
      answer: run.answer,
      iterations: run.iterations,
      toolCalls: run.tools,
    };
  });

  // Streaming SSE: one frame per agent event. Note the error asymmetry: once
  // the stream starts the HTTP status is already sent, so failures arrive as
  // an `error` event frame rather than a problem+json response.
  app.post('/v1/chat/stream', async (request, reply) => {
    const { events, signal } = startRun(request, reply); // validation errors still become 400s
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      // An error frame carries no request id, so the stream's headers do.
      'x-request-id': request.id,
    });
    try {
      for await (const event of events) {
        if (!sseWrite(reply, event)) await drained(reply, signal);
      }
    } catch (err) {
      // The cause goes to the log under this request's id; the frame carries
      // a code and a fixed message, like every other error the client sees.
      request.log.error({ err }, 'stream failed');
      sseWrite(reply, { type: 'error', code: 'stream_failed', message: 'The stream failed' });
    } finally {
      reply.raw.end();
      // A client that has stopped reading never takes the last frames. Once
      // its run was canceled, it gets a few seconds and loses the socket.
      if (signal.aborted && !reply.raw.writableFinished) {
        const timer = setTimeout(() => reply.raw.destroy(), LAST_FRAMES_MS);
        reply.raw.on('close', () => clearTimeout(timer));
      }
    }
  });
}
