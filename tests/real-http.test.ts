import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Provider, ProviderEvent, ProviderRequest } from '../src/providers/types.js';
import { writeClientErrorProblem } from '../src/server.js';
import { parseSse, testApp } from './helpers.js';

/**
 * Real-socket regression tests. The client-disconnect detector once listened
 * on the REQUEST's `close` event, which fires when the request body completes
 * normally over real HTTP; every run aborted itself, yet all inject-based
 * tests passed because inject never emits that event. These tests go through
 * a real listening socket so that class of bug cannot pass again.
 */

let app: FastifyInstance | undefined;

afterEach(async () => {
  // fetch opens a spare connection after an abort and holds it open, so the
  // server is told to drop what is left instead of waiting for it.
  const closing = app?.close();
  app?.server.closeAllConnections();
  await closing;
  app = undefined;
});

async function listen(env: Record<string, string> = {}, provider?: Provider): Promise<string> {
  app = testApp(env, provider);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address() as { port: number };
  return `http://127.0.0.1:${address.port}`;
}

const json = { 'content-type': 'application/json' };

/**
 * A provider that streams one token, then waits for its signal and reports
 * what it saw. Cancellation is only real if it reaches here.
 */
class WaitingProvider implements Provider {
  readonly name = 'waiting';
  readonly aborted: Promise<AbortSignal>;
  private resolveAborted!: (signal: AbortSignal) => void;

  constructor() {
    this.aborted = new Promise((resolve) => {
      this.resolveAborted = resolve;
    });
  }

  async *stream(_request: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent, void, void> {
    yield { type: 'text', text: 'partial' };
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    this.resolveAborted(signal);
    throw signal.reason;
  }
}

async function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not cancelled within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Send raw bytes and return everything the server writes before it closes. */
async function exchange(base: string, raw: string): Promise<string> {
  const { connect } = await import('node:net');
  return new Promise((resolve, reject) => {
    let data = '';
    const socket = connect(Number(new URL(base).port), '127.0.0.1', () => socket.write(raw));
    socket.on('data', (chunk) => (data += chunk));
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
  });
}

it('answers a request that took too long to arrive as 408 problem+json', () => {
  app = testApp();
  let written = '';
  const socket = { destroyed: false, writable: true, write: (s: string) => (written += s), destroy: vi.fn() };
  const late = Object.assign(new Error('late'), { code: 'ERR_HTTP_REQUEST_TIMEOUT' });
  writeClientErrorProblem.call(app, late, socket as unknown as Socket);
  expect(written).toMatch(/^HTTP\/1\.1 408 Request Timeout\r\n/);
  expect(written).toContain('"status":408');
  expect(socket.destroy).toHaveBeenCalled();
});

describe('over a real HTTP socket', () => {
  it('completes a buffered run without self-aborting', async () => {
    const base = await listen();
    const res = await fetch(`${base}/v1/chat`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'calc: 6 * 7' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { answer: string };
    expect(body.answer).toContain('6 * 7 = 42');
  });

  it('streams SSE to completion with a done frame', async () => {
    const base = await listen();
    const res = await fetch(`${base}/v1/chat/stream`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'calc: 2 + 2' }),
    });
    expect(res.status).toBe(200);
    const frames = parseSse(await res.text());
    expect(frames.at(-1)?.event).toBe('done');
    expect(frames.some((f) => f.event === 'error')).toBe(false);
  });

  it('cancels the run at the provider when the client disconnects mid-stream', async () => {
    const provider = new WaitingProvider();
    const base = await listen({}, provider);
    const controller = new AbortController();
    const res = await fetch(`${base}/v1/chat/stream`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'hi' }),
      signal: controller.signal,
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read(); // the first frame has arrived: the run is in flight
    controller.abort();

    const signal = await withDeadline(provider.aborted, 3000);
    expect(signal.aborted).toBe(true);
    expect((signal.reason as { name?: string }).name).not.toBe('TimeoutError');
  });

  it('cancels the run at the provider when the server time limit passes, as a 504', async () => {
    const provider = new WaitingProvider();
    const base = await listen({ REQUEST_TIMEOUT_MS: '1000' }, provider);
    const res = await fetch(`${base}/v1/chat`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(res.status).toBe(504);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'timeout' });

    const signal = await withDeadline(provider.aborted, 3000);
    expect((signal.reason as { name?: string }).name).toBe('TimeoutError');
  });

  it('cancels a buffered run when the client disconnects, and records it as 499', async () => {
    const provider = new WaitingProvider();
    const base = await listen({}, provider);
    const outcome = new Promise<unknown>((resolve) => {
      vi.spyOn(app!.log, 'child').mockImplementation(() => app!.log);
      vi.spyOn(app!.log, 'info').mockImplementation(((fields: { code?: string }) => {
        if (fields?.code) resolve(fields.code);
      }) as never);
    });
    const started = new Promise<void>((resolve) => {
      const stream = provider.stream.bind(provider);
      provider.stream = (...args) => (resolve(), stream(...args));
    });
    const controller = new AbortController();
    const request = fetch(`${base}/v1/chat`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'hi' }),
      signal: controller.signal,
    }).catch(() => undefined);
    await started;
    controller.abort();
    await request;
    expect((await withDeadline(provider.aborted, 3000)).aborted).toBe(true);
    expect(await withDeadline(outcome, 3000)).toBe('aborted');
  });

  it('ends a stream when the client asked for the connection to close', async () => {
    const base = await listen();
    const body = '{"message":"hi"}';
    const reply = await withDeadline(exchange(base,
      `POST /v1/chat/stream HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`), 5000);
    expect(reply).toMatch(/connection: close/i);
    expect(reply).toContain('event: done');
  });

  it('serves an HTTP/1.0 request, which needs no Host header', async () => {
    const base = await listen();
    expect(await exchange(base, 'GET /healthz HTTP/1.0\r\n\r\n')).toMatch(/^HTTP\/1\.1 200 /);
  });

  it('cancels every run on a connection the client closes, one queued behind another included', async () => {
    const signals: AbortSignal[] = [];
    const provider: Provider = {
      name: 'waiting',
      async *stream(_request, signal) {
        signals.push(signal);
        yield { type: 'text', text: 'partial' };
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        throw signal.reason;
      },
    };
    const base = await listen({}, provider);
    const { connect } = await import('node:net');
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    const body = '{"message":"hi"}';
    const one = `POST /v1/chat HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    socket.write(one + one);
    await vi.waitFor(() => expect(signals).toHaveLength(2), 5000);
    socket.destroy();
    await vi.waitFor(() => expect(signals.map((s) => s.aborted)).toEqual([true, true]), 5000);
    expect(signals.map((s) => (s.reason as Error).name)).toEqual(['AbortError', 'AbortError']);
  });

  it('ends the run and then the connection of a client that never reads, at the time limit', async () => {
    let reason: unknown;
    const provider: Provider = {
      name: 'fast',
      async *stream(_request, signal) {
        signal.addEventListener('abort', () => (reason = signal.reason), { once: true });
        // More than the socket's buffers hold, and not without end.
        for (let i = 0; i < 400 && !signal.aborted; i++) yield { type: 'text', text: 'x'.repeat(65536) };
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        ended = true;
        throw signal.reason;
      },
    };
    let ended = false;
    const base = await listen({ REQUEST_TIMEOUT_MS: '1000' }, provider);
    const { connect } = await import('node:net');
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    socket.on('error', () => undefined);
    const body = '{"message":"hi"}';
    socket.write(`POST /v1/chat/stream HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    socket.pause();
    await vi.waitFor(() => expect(ended).toBe(true), 5000);
    expect((reason as Error).name).toBe('TimeoutError');
    const open = () => new Promise<number>((resolve) => app!.server.getConnections((_err, n) => resolve(n)));
    await vi.waitFor(async () => expect(await open()).toBe(0), { timeout: 9000, interval: 100 });
    socket.destroy();
  }, 20000);

  it('answers a missing Host header and an Expect it cannot meet as problem+json', async () => {
    const base = await listen();
    for (const [raw, status, code] of [
      ['GET /healthz HTTP/1.1\r\nConnection: close\r\n\r\n', 400, 'missing_host'],
      ['GET /healthz HTTP/1.1\r\nHost: x\r\nExpect: magic\r\nConnection: close\r\n\r\n', 417, 'expectation_failed'],
    ] as const) {
      const reply = await exchange(base, raw);
      expect(reply).toMatch(new RegExp(`^HTTP/1\\.1 ${status} `));
      expect(reply).toContain('application/problem+json');
      expect(reply).toMatch(new RegExp(`"code":"${code}".*"requestId":"[0-9a-f-]{36}"`));
    }
  });

  it('answers a request that completes while the server is closing like any other', async () => {
    const base = await listen();
    const { connect } = await import('node:net');
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    let reply = '';
    socket.on('data', (chunk) => (reply += chunk));
    const closed = new Promise((resolve) => socket.on('close', resolve));
    const head = 'GET /healthz HTTP/1.1\r\nHost: x\r\n';
    const first = new Promise((resolve) => socket.once('data', resolve));
    socket.write(head + '\r\n' + head);
    await first;
    reply = '';
    const closing = app!.close();
    while (app!.server.listening) await new Promise((resolve) => setImmediate(resolve));
    socket.write('\r\n');
    await withDeadline(closing, 3000);
    app = undefined;
    socket.end();
    await closed;
    expect(reply).toMatch(/^HTTP\/1\.1 200 /);
  });

  it('writes no second response into a stream when the client sends garbage after its request', async () => {
    const provider = new WaitingProvider();
    const base = await listen({}, provider);
    const { connect } = await import('node:net');
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    const body = '{"message":"hi"}';
    let reply = '';
    const closed = new Promise((resolve) => socket.on('close', resolve));
    socket.on('data', (chunk) => {
      const first = !reply.includes('partial');
      reply += chunk;
      if (first && reply.includes('partial')) socket.write('GARBAGE\r\n\r\n');
    });
    socket.write(`POST /v1/chat/stream HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    await withDeadline(closed as Promise<void>, 3000);
    expect(reply.match(/HTTP\/1\.1/g)).toHaveLength(1);
  });

  it('stops pulling from the provider while the client is not reading', async () => {
    const total = 400;
    let pulled = 0;
    const provider: Provider = {
      name: 'fast',
      async *stream() {
        for (; pulled < total; pulled++) yield { type: 'text', text: 'x'.repeat(65536) };
        yield { type: 'stop', reason: 'end_turn' };
      },
    };
    const base = await listen({}, provider);
    const { connect } = await import('node:net');
    const socket = connect(Number(new URL(base).port), '127.0.0.1');
    const body = '{"message":"hi"}';
    socket.write(`POST /v1/chat/stream HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    socket.pause();
    let before = -1;
    while (pulled === 0 || before !== pulled) {
      before = pulled;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(pulled).toBeLessThan(total); // the socket's buffers are full, and the run waits
    socket.resume();
    while (pulled < total) await new Promise((resolve) => setTimeout(resolve, 20)); // and goes on
    socket.destroy();
  });

  it('answers a request that is not HTTP with problem+json', async () => {
    // Fastify writes these straight to the socket from its client-error
    // handler, before any route, hook or error handler runs.
    const base = await listen();
    const logInfo = vi.spyOn(app!.log, 'info');
    const { port } = new URL(base);
    const { connect } = await import('node:net');
    for (const raw of ['GARBAGE\r\n\r\n',
                       'POST /v1/chat HTTP/1.1\r\nHost: x\r\nContent-Length: abc\r\n\r\n']) {
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(Number(port), '127.0.0.1', () => socket.write(raw));
        let data = '';
        socket.on('data', (chunk) => { data += chunk.toString(); });
        socket.on('close', () => resolve(data));
        socket.on('error', reject);
      });
      expect(reply).toMatch(/^HTTP\/1\.1 400 /);
      expect(reply).toContain('application/problem+json');
      expect(reply).toContain('"code":"bad_request"');
      // The id in the body is only useful if a log line carries it too.
      const { requestId } = JSON.parse(reply.slice(reply.indexOf('\r\n\r\n') + 4)) as {
        requestId: string;
      };
      expect(logInfo).toHaveBeenCalledWith(
        expect.objectContaining({ requestId, code: expect.any(String) }),
        'client error',
      );
    }
  });

  it('answers request headers over the size limit as 431 problem+json', async () => {
    // Node's default limit on the whole header block is 16 KiB.
    const base = await listen();
    const { port } = new URL(base);
    const { connect } = await import('node:net');
    const raw = `GET /healthz HTTP/1.1\r\nHost: x\r\nX-Big: ${'a'.repeat(20000)}\r\n\r\n`;
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1', () => socket.write(raw));
      let data = '';
      socket.on('data', (chunk) => { data += chunk.toString(); });
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
    });
    expect(reply).toMatch(/^HTTP\/1\.1 431 /);
    expect(reply).toContain('application/problem+json');
    expect(reply).toContain('"status":431');
  });
});
