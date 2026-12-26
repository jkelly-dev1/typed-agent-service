import { createServer, type Server } from 'node:http';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { parseSse, testApp } from './helpers.js';

/**
 * The two real adapters, each running its real SDK against a server on the
 * loopback interface that replies with a scripted stream. Nothing leaves the
 * machine and no key is real.
 */

type Name = 'openai' | 'anthropic';
interface Upstream {
  requests: Array<{ messages: Array<Record<string, unknown>>; reasoning_effort?: string }>;
  /** Resolves when the adapter closes a request the server had not finished. */
  closedEarly: Promise<void>;
}

beforeAll(() => Promise.all([import('openai'), import('@anthropic-ai/sdk')]), 60000);

let app: FastifyInstance | undefined;
let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await app?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  app = server = undefined;
  vi.unstubAllEnvs();
});

/** Start the service on `name`. Request n gets script n; `hang` leaves it open. */
async function start(name: Name, scripts: string[], opts: { hang?: boolean; timeoutMs?: number; env?: Record<string, string> } = {}) {
  let closed!: () => void;
  const upstream: Upstream = { requests: [], closedEarly: new Promise((resolve) => (closed = resolve)) };
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      upstream.requests.push(JSON.parse(body));
      const script = scripts[Math.min(upstream.requests.length, scripts.length) - 1];
      response.on('close', () => !response.writableFinished && closed());
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(script);
      if (!opts.hang) response.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.stubEnv('OPENAI_BASE_URL', `${base}/v1`);
  vi.stubEnv('ANTHROPIC_BASE_URL', base);
  app = testApp({
    AGENT_PROVIDER: name,
    OPENAI_API_KEY: 'not-a-key',
    ANTHROPIC_API_KEY: 'not-a-key',
    REQUEST_TIMEOUT_MS: String(opts.timeoutMs ?? 10000),
    ...opts.env,
  });
  return upstream;
}

async function chat() {
  const res = await app!.inject({ method: 'POST', url: '/v1/chat', payload: { message: 'hi' } });
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

const openai = {
  chunk: (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
  text: (text: string) => openai.chunk({ content: text }),
  tool: (...args: string[]) =>
    openai.chunk({ tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'calculator', arguments: '' } }] }) +
    args.map((part) => openai.chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] })).join(''),
  stop: (reason: string) => `${openai.chunk({}, reason)}data: [DONE]\n\n`,
};

const sse = (event: { type: string; [k: string]: unknown }) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const block = (index: number, content_block: object, deltas: object[]) =>
  sse({ type: 'content_block_start', index, content_block }) +
  deltas.map((delta) => sse({ type: 'content_block_delta', index, delta })).join('') +
  sse({ type: 'content_block_stop', index });
const anthropic = {
  start: sse({
    type: 'message_start',
    message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
  }),
  text: (index: number, ...parts: string[]) =>
    block(index, { type: 'text', text: '' }, parts.map((text) => ({ type: 'text_delta', text }))),
  tool: (index: number, ...parts: string[]) =>
    block(index, { type: 'tool_use', id: 't1', name: 'calculator', input: {} }, parts.map((partial_json) => ({ type: 'input_json_delta', partial_json }))),
  stop: (stop_reason: string) =>
    sse({ type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } }) + sse({ type: 'message_stop' }),
};

/** One turn of text ending for `reason`, in each provider's own words. */
const turn = {
  openai: (reason: string) => openai.text('The answer is 4') + openai.stop(reason),
  anthropic: (reason: string) => anthropic.start + anthropic.text(0, 'The answer is 4') + anthropic.stop(reason),
};
const cut = {
  openai: openai.text('The answer is'),
  anthropic: anthropic.start + sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The answer is' } }),
};
const toolTurn = {
  openai: (...args: string[]) => openai.tool(...args) + openai.stop('tool_calls'),
  anthropic: (...args: string[]) => anthropic.start + anthropic.tool(0, ...args) + anthropic.stop('tool_use'),
};
const ended = { openai: turn.openai('stop'), anthropic: turn.anthropic('end_turn') };

describe.each(['openai', 'anthropic'] as const)('the %s adapter over its real SDK', (name) => {
  it('reports a run stopped by the time limit mid-answer as a timeout, never as done', async () => {
    const upstream = await start(name, [cut[name]], { hang: true, timeoutMs: 1000 });
    expect(await chat()).toMatchObject({ status: 504, body: { code: 'timeout' } });
    await upstream.closedEarly; // the cancellation reached the request to the provider
  });

  it('reports a stream that ends early as a provider failure, never as done', async () => {
    await start(name, [cut[name]]);
    expect(await chat()).toMatchObject({ status: 502, body: { code: 'provider_error' } });
    const stream = await app!.inject({ method: 'POST', url: '/v1/chat/stream', payload: { message: 'hi' } });
    expect(parseSse(stream.payload).at(-1)).toMatchObject({ event: 'error', data: { code: 'provider_error' } });
  });

  it('assembles tool arguments from their fragments and answers from the result', async () => {
    const upstream = await start(name, [toolTurn[name]('{"expres', 'sion":"6 * 7"}'), ended[name]]);
    const { status, body } = await chat();
    expect(status).toBe(200);
    expect(body.toolCalls).toEqual([
      { name: 'calculator', input: { expression: '6 * 7' }, ok: true, content: '6 * 7 = 42' },
    ]);
    expect(JSON.stringify(upstream.requests[1]?.messages)).toContain('6 * 7 = 42');
  });

  it('refuses malformed tool arguments and reports them as the model sent them', async () => {
    for (const raw of ['{broken', '{"expression":"1+1', '{"expression":"1+1"} trailing']) {
      const upstream = await start(name, [toolTurn[name](raw), ended[name]]);
      const { status, body } = await chat();
      expect(status).toBe(200);
      expect(body.toolCalls).toMatchObject([{ input: raw, ok: false }]);
      if (name === 'anthropic') {
        // The API accepts only an object as the input of a tool call it is sent back.
        const [call] = upstream.requests[1]?.messages[1]?.content as [{ type: string; input: unknown }];
        expect(call.type).toBe('tool_use');
        expect(call.input).toEqual({});
      }
      server?.closeAllConnections();
      await app?.close();
      await new Promise((resolve) => server?.close(resolve));
    }
  });

  it('refuses to guess at a stop reason it does not know', async () => {
    await start(name, [turn[name]('something_new')]);
    expect(await chat()).toMatchObject({ status: 502, body: { code: 'provider_error' } });
  });
});

describe('what each stop reason becomes', () => {
  it.each([
    ['openai', 'stop', 200, undefined],
    ['openai', 'length', 500, 'truncated'],
    ['openai', 'content_filter', 422, 'refused'],
    ['anthropic', 'end_turn', 200, undefined],
    ['anthropic', 'stop_sequence', 200, undefined],
    ['anthropic', 'max_tokens', 500, 'truncated'],
    ['anthropic', 'model_context_window_exceeded', 500, 'truncated'],
    ['anthropic', 'refusal', 422, 'refused'],
  ] as const)('%s %s', async (name, reason, status, code) => {
    await start(name, [turn[name](reason)]);
    const got = await chat();
    expect(got.status).toBe(status);
    expect(got.body.code).toBe(code);
  });

  it('reports an OpenAI refusal, which arrives with an ordinary stop, as refused', async () => {
    await start('openai', [openai.chunk({ refusal: 'I cannot help with that.' }) + openai.stop('stop')]);
    expect(await chat()).toMatchObject({ status: 422, body: { code: 'refused' } });
    const stream = await app!.inject({ method: 'POST', url: '/v1/chat/stream', payload: { message: 'hi' } });
    expect(parseSse(stream.payload).map((f) => f.data.text ?? f.data.code)).toEqual(['I cannot help with that.', 'refused']);
  });

  it('runs an Anthropic tool call whose input arrives whole at the start of its block', async () => {
    const whole = block(0, { type: 'tool_use', id: 't1', name: 'calculator', input: { expression: '1+1' } }, []);
    await start('anthropic', [anthropic.start + whole + anthropic.stop('tool_use'), ended.anthropic]);
    expect((await chat()).body.toolCalls).toMatchObject([{ ok: true, content: '1+1 = 2' }]);
  });

  it('runs a tool call that arrives with an ordinary stop', async () => {
    await start('openai', [openai.tool('{"expression":"1+1"}') + openai.stop('stop'), ended.openai]);
    expect((await chat()).body.toolCalls).toMatchObject([{ ok: true, content: '1+1 = 2' }]);
  });
});

describe('the reasoning effort for OpenAI', () => {
  it.each([[{}, undefined], [{ OPENAI_REASONING_EFFORT: 'none' }, 'none']])('with %o, sends %s', async (env, sent) => {
    const upstream = await start('openai', [ended.openai], { env });
    expect((await chat()).status).toBe(200);
    expect(upstream.requests[0]?.reasoning_effort).toBe(sent);
  });
});

describe('the follow-up request to Anthropic', () => {
  it('returns thinking blocks whole and in their place, and shows them to no client', async () => {
    const thought = { type: 'thinking', thinking: 'Add them.', signature: 'sig-1' };
    const hidden = { type: 'redacted_thinking', data: 'opaque' };
    const first =
      anthropic.start +
      block(0, { type: 'thinking', thinking: '', signature: '' }, [
        { type: 'thinking_delta', thinking: 'Add ' },
        { type: 'thinking_delta', thinking: 'them.' },
        { type: 'signature_delta', signature: 'sig-1' },
      ]) +
      anthropic.text(1, 'Let me add.') +
      block(2, hidden, []) +
      anthropic.tool(3, '{"expression":"1+1"}') +
      anthropic.stop('tool_use');
    const upstream = await start('anthropic', [first, ended.anthropic]);
    const res = await app!.inject({ method: 'POST', url: '/v1/chat/stream', payload: { message: 'hi' } });
    expect(parseSse(res.body).at(-1)?.data).toMatchObject({ type: 'done' });
    expect(res.body).not.toMatch(/Add them|sig-1|opaque|thinking/);
    expect(upstream.requests[1]?.messages[1]?.content).toEqual([
      thought,
      { type: 'text', text: 'Let me add.' },
      hidden,
      expect.objectContaining({ type: 'tool_use', input: { expression: '1+1' } }),
    ]);
  });

  it('joins text fragments into one block and leaves blank text out', async () => {
    const withText = (...parts: string[]) =>
      anthropic.start + anthropic.text(0, ...parts) + anthropic.tool(1, '{"expression":"1+1"}') + anthropic.stop('tool_use');
    const upstream = await start('anthropic', [withText('Let me', ' ', 'check.'), withText('\n\n'), ended.anthropic]);
    expect((await chat()).status).toBe(200);
    const assistant = upstream.requests[2]?.messages.filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(assistant).toMatchObject([
      [{ type: 'text', text: 'Let me check.' }, { type: 'tool_use' }],
      [{ type: 'tool_use' }],
    ]);
  });
});
