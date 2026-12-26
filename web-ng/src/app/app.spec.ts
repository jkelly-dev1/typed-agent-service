import { describe, expect, it, vi } from 'vitest';
import { TestBed } from '@angular/core/testing';
import type { ComponentFixture } from '@angular/core/testing';
import { App } from './app';
import { FETCH } from '../lib/chat';
import type { AgentEvent } from '../lib/sse';

/** A fetch that streams the given events as SSE frames, one chunk each. */
function streamingFetch(events: AgentEvent[], ok = true, status = 200): typeof fetch {
  return (async () => {
    if (!ok) {
      // What the service sends: a problem+json document, WITH a body. A stub
      // with no body would let a client pass on `!response.body` alone.
      const problem = JSON.stringify({ title: 'Bad Request', status, detail: 'message: too short' });
      return {
        ok: false,
        status,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(problem));
            controller.close();
          },
        }),
        json: async () => JSON.parse(problem) as unknown,
      } as unknown as Response;
    }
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

async function open(fetchImpl: typeof fetch): Promise<ComponentFixture<App>> {
  TestBed.configureTestingModule({ imports: [App], providers: [{ provide: FETCH, useValue: fetchImpl }] });
  const fixture = TestBed.createComponent(App);
  document.body.append(fixture.nativeElement as HTMLElement); // focus needs an attached element
  await fixture.whenStable();
  return fixture;
}

const button = (el: HTMLElement, name: string) =>
  [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;

async function send(fixture: ComponentFixture<App>): Promise<HTMLElement> {
  const el = fixture.nativeElement as HTMLElement;
  button(el, 'Send').click();
  await fixture.whenStable();
  return el;
}

async function runWith(events: AgentEvent[], ok = true, status = 200): Promise<HTMLElement> {
  return send(await open(streamingFetch(events, ok, status)));
}

const text = (el: HTMLElement, id: string) =>
  el.querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

const texts = (el: HTMLElement, id: string) =>
  [...el.querySelectorAll(`[data-testid="${id}"]`)].map((row) => row.textContent?.replace(/\s+/g, ' ').trim());

const status = (el: HTMLElement) => el.querySelector('[role="status"]')?.textContent?.trim();

/** A fetch whose stream sends one token, then stays open until it is aborted. */
function openFetch(): { fetchImpl: typeof fetch; signals: AbortSignal[] } {
  const signals: AbortSignal[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const signal = init.signal as AbortSignal;
    signals.push(signal);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"token","text":"partial"}\n\n'));
        signal.addEventListener('abort', () => controller.error(signal.reason));
      },
    });
    return { ok: true, status: 200, body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, signals };
}

/** A fetch whose stream sends one token, and `done` when the test says so. */
function heldFetch(): { fetchImpl: typeof fetch; finish: () => void } {
  let controller!: ReadableStreamDefaultController;
  const put = (wire: string) => controller.enqueue(new TextEncoder().encode(`data: ${wire}\n\n`));
  const body = new ReadableStream({ start: (c) => void (controller = c) });
  put('{"type":"token","text":"partial"}');
  return {
    fetchImpl: (async () => ({ ok: true, status: 200, body })) as unknown as typeof fetch,
    finish: () => put('{"type":"done","answer":"partial","iterations":1,"toolCalls":0}'),
  };
}

describe('the run view', () => {
  it('joins streamed tokens into one answer', async () => {
    const el = await runWith([
      { type: 'token', text: 'The answer ' },
      { type: 'token', text: 'is 80.' },
      { type: 'done', answer: 'The answer is 80.', iterations: 2, toolCalls: 1 },
    ]);
    expect(text(el, 'answer')).toBe('The answer is 80.');
  });

  it('shows each tool call with the input it was given', async () => {
    // This service validates tool inputs before they run. A UI that
    // hides the input hides the subject.
    const el = await runWith([
      { type: 'tool_call', name: 'calculator', input: { expression: '(2 + 3) * 4 ^ 2' } },
      { type: 'tool_result', name: 'calculator', ok: true, content: '80' },
      { type: 'tool_call', name: 'glossary_lookup', input: { term: 'guardrail' } },
      { type: 'tool_result', name: 'glossary_lookup', ok: true, content: 'a check' },
      { type: 'done', answer: '80', iterations: 2, toolCalls: 2 },
    ]);
    expect(texts(el, 'tool-call')).toEqual([
      'calculator{"expression":"(2 + 3) * 4 ^ 2"}',
      'glossary_lookup{"term":"guardrail"}',
    ]);
    expect(texts(el, 'tool-result')).toEqual(['calculatorok80', 'glossary_lookupoka check']);
  });

  it('marks a failed tool result as failed rather than hiding it', async () => {
    // A tool that throws is captured and fed back to the model; the loop
    // survives it. That is a feature and it has to be visible.
    const el = await runWith([
      { type: 'tool_call', name: 'calculator', input: { expression: 'nope' } },
      { type: 'tool_result', name: 'calculator', ok: false, content: 'invalid expression' },
      { type: 'done', answer: 'I could not compute that.', iterations: 2, toolCalls: 1 },
    ]);
    expect(text(el, 'tool-result')).toContain('failed');
    expect(el.querySelector('[data-testid="tool-result"]')?.className).toContain('failed');
  });

  it('renders an in-flight failure that arrived as an error FRAME', async () => {
    // Once the stream has started the HTTP status is already sent, so a later
    // failure can only arrive as a frame. It must not look like success.
    const el = await runWith([
      { type: 'token', text: 'partial' },
      { type: 'error', code: 'provider_error', message: 'upstream refused' },
    ]);
    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('provider_error');
    expect(alert?.textContent).toContain('upstream refused');
  });

  it('reports a rejected request, which arrives as a real status and not a frame', async () => {
    // The other half of that asymmetry: an invalid body is refused BEFORE the
    // stream starts, with problem+json.
    const el = await runWith([], false, 400);
    const alert = el.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('http_400');
    expect(alert?.textContent).toContain('message: too short');
  });

  it('reports the iteration and tool-call count when the run completes', async () => {
    const el = await runWith([{ type: 'done', answer: 'x', iterations: 3, toolCalls: 1 }]);
    expect(text(el, 'done')).toContain('3 iterations');
    expect(text(el, 'done')).toContain('1 tool call');
  });
});

describe('how a run ends', () => {
  it('says "run complete" after done', async () => {
    expect(status(await runWith([{ type: 'done', answer: 'x', iterations: 1, toolCalls: 0 }]))).toBe('run complete');
  });

  it('never says "run complete" beside an error', async () => {
    const el = await runWith([{ type: 'error', code: 'timeout', message: 'm' }]);
    expect(el.querySelector('[role="alert"]')).not.toBeNull();
    expect(status(el)).toBe('');
  });

  it('stops on request, says so, reports no failure, and keeps focus on a usable control', async () => {
    const { fetchImpl, signals } = openFetch();
    const fixture = await open(fetchImpl);
    const el = await send(fixture);
    await vi.waitFor(() => expect(text(el, 'answer')).toBe('partial'));
    expect(document.activeElement).toBe(button(el, 'Stop'));
    button(el, 'Stop').click();
    await vi.waitFor(() => expect(status(el)).toBe('run stopped'));
    expect(signals[0]?.aborted).toBe(true);
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(el.querySelector('textarea'));
  });

  it.each(['control', 'selection'] as const)('takes focus on load from no one, and at the end not from a %s', async (where) => {
    const outside = document.body.appendChild(document.createElement('button'));
    const { fetchImpl, finish } = heldFetch();
    const fixture = await open(fetchImpl);
    expect(document.activeElement).toBe(document.body);
    const el = await send(fixture);
    await vi.waitFor(() => expect(text(el, 'answer')).toBe('partial'));
    if (where === 'control') outside.focus();
    else {
      (document.activeElement as HTMLElement).blur();
      document.getSelection()?.selectAllChildren(el.querySelector('h1')!);
    }
    finish();
    await vi.waitFor(() => expect(status(el)).toBe('run complete'));
    await fixture.whenStable();
    expect(document.activeElement).toBe(where === 'control' ? outside : document.body);
    document.getSelection()?.removeAllRanges();
    outside.remove();
  });

  it('aborts its run when the page goes away', async () => {
    const { fetchImpl, signals } = openFetch();
    const fixture = await open(fetchImpl);
    const el = await send(fixture);
    await vi.waitFor(() => expect(text(el, 'answer')).toBe('partial'));
    fixture.destroy();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('reports a request that never got an answer', async () => {
    const down = (async () => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch;
    const el = await send(await open(down));
    expect(text(el, 'error')).toBe('network Failed to fetch');
  });

  it('starts the next run empty', async () => {
    const runs = [
      streamingFetch([
        { type: 'token', text: 'first' },
        { type: 'tool_call', name: 'calculator', input: {} },
        { type: 'error', code: 'timeout', message: 'm' },
      ]),
      streamingFetch([{ type: 'done', answer: '', iterations: 1, toolCalls: 0 }]),
    ];
    const fixture = await open(((...args: Parameters<typeof fetch>) => runs.shift()!(...args)) as typeof fetch);
    expect(text(await send(fixture), 'answer')).toBe('first');
    const el = await send(fixture);
    expect(status(el)).toBe('run complete');
    for (const id of ['answer', 'tool-call', 'error']) expect(texts(el, id)).toEqual([]);
  });

  it('sends nothing for an empty message or while a run is going', async () => {
    const { fetchImpl, signals } = openFetch();
    const fixture = await open(fetchImpl);
    const el = fixture.nativeElement as HTMLElement;
    const area = el.querySelector('textarea')!;
    const submit = () => el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const type = (value: string) => {
      area.value = value;
      area.dispatchEvent(new Event('input'));
    };
    type('  ');
    submit();
    expect(signals).toHaveLength(0);
    type('hi');
    submit();
    await vi.waitFor(() => expect(text(el, 'answer')).toBe('partial'));
    submit();
    expect(signals).toHaveLength(1);
    button(el, 'Stop').click();
  });
});
