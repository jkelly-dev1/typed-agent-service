import { describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { ChatService, FETCH } from './chat';
import type { AgentEvent } from './sse';

function streamOf(events: AgentEvent[]): typeof fetch {
  return (async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        for (const e of events) {
          controller.enqueue(encoder.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
        }
        controller.close();
      },
    });
    return { ok: true, status: 200, body } as unknown as Response;
  }) as unknown as typeof fetch;
}

const run = (events: AgentEvent[]) => collect(streamOf(events));

/** A fetch whose body sends `wire` and then stays open. */
function openBody(wire: string): { fetchImpl: typeof fetch; cancelled: () => boolean } {
  let cancelled = false;
  const body = new ReadableStream({
    start: (controller) => controller.enqueue(new TextEncoder().encode(wire)),
    cancel: () => void (cancelled = true),
  });
  const fetchImpl = (async () => ({ ok: true, status: 200, body })) as unknown as typeof fetch;
  return { fetchImpl, cancelled: () => cancelled };
}

async function collect(
  fetchImpl: typeof fetch,
  also: (event: AgentEvent) => void = () => undefined,
  signal: AbortSignal = new AbortController().signal,
): Promise<AgentEvent[]> {
  TestBed.configureTestingModule({ providers: [{ provide: FETCH, useValue: fetchImpl }] });
  const seen: AgentEvent[] = [];
  await TestBed.inject(ChatService).run({
    message: 'hi',
    signal,
    onEvent: (e) => (seen.push(e), also(e)),
  });
  return seen;
}

describe('ChatService', () => {
  it('reports a stream that ended without done or error as incomplete', async () => {
    const seen = await run([{ type: 'token', text: 'partial' }]);
    expect(seen.at(-1)).toMatchObject({ type: 'error', code: 'incomplete_stream' });
  });

  it('adds nothing after a stream that ended with done', async () => {
    const seen = await run([{ type: 'done', answer: 'ok', iterations: 1, toolCalls: 0 }]);
    expect(seen.map((e) => e.type)).toEqual(['done']);
  });

  it('ends at the terminal frame, even if the body stays open or holds more', async () => {
    let cancelled = false;
    const open = (async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"type":"done","answer":"","iterations":1,"toolCalls":0}\n\ndata: {"type":"token","text":"late"}\n\n',
          ));
        },
        cancel: () => void (cancelled = true),
      }),
    })) as unknown as typeof fetch;
    expect((await collect(open)).map((e) => e.type)).toEqual(['done']);
    expect(cancelled).toBe(true);
  });

  it('falls back to the status line when an error body is not JSON', async () => {
    const html = (async () => new Response('<h1>Bad Gateway</h1>', { status: 502 })) as unknown as typeof fetch;
    expect(await collect(html)).toEqual([{ type: 'error', code: 'http_502', message: 'HTTP 502' }]);
  });

  it('ends at an error frame too, and gives the body back', async () => {
    const { fetchImpl, cancelled } = openBody('data: {"type":"error","code":"timeout","message":"m"}\n\n');
    expect((await collect(fetchImpl)).map((e) => e.type)).toEqual(['error']);
    expect(cancelled()).toBe(true);
  });

  it('gives the body back when the caller throws', async () => {
    const { fetchImpl, cancelled } = openBody('data: {"type":"token","text":"x"}\n\n');
    const thrown = new Error('from the caller');
    await expect(collect(fetchImpl, () => { throw thrown; })).rejects.toBe(thrown);
    expect(cancelled()).toBe(true);
  });

  it('reports nothing when a stopped run ends its body cleanly', async () => {
    const controller = new AbortController();
    const seen = await collect(streamOf([{ type: 'token', text: 'partial' }]), () => controller.abort(), controller.signal);
    expect(seen.map((e) => e.type)).toEqual(['token']);
  });
});
