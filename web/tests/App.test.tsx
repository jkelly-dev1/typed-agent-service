import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App';
import type { AgentEvent } from '../src/lib/sse';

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

describe('the run view', () => {
  it('joins streamed tokens into one answer', async () => {
    render(
      <App
        fetchImpl={streamingFetch([
          { type: 'token', text: 'The answer ' },
          { type: 'token', text: 'is 80.' },
          { type: 'done', answer: 'The answer is 80.', iterations: 2, toolCalls: 1 },
        ])}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByTestId('done')).toBeInTheDocument());
    expect(screen.getByTestId('answer').textContent).toBe('The answer is 80.');
  });

  it('shows each tool call with the input it was given', async () => {
    // This service validates tool inputs before they run. A UI that
    // hides the input hides the subject.
    render(
      <App
        fetchImpl={streamingFetch([
          { type: 'tool_call', name: 'calculator', input: { expression: '(2 + 3) * 4 ^ 2' } },
          { type: 'tool_result', name: 'calculator', ok: true, content: '80' },
          { type: 'tool_call', name: 'glossary_lookup', input: { term: 'guardrail' } },
          { type: 'tool_result', name: 'glossary_lookup', ok: true, content: 'a check' },
          { type: 'done', answer: '80', iterations: 2, toolCalls: 2 },
        ])}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByTestId('done')).toBeInTheDocument());
    expect(screen.getAllByTestId('tool-call').map((row) => row.textContent)).toEqual([
      'calculator{"expression":"(2 + 3) * 4 ^ 2"}',
      'glossary_lookup{"term":"guardrail"}',
    ]);
    expect(screen.getAllByTestId('tool-result').map((row) => row.textContent)).toEqual([
      'calculatorok80',
      'glossary_lookupoka check',
    ]);
  });

  it('marks a failed tool result as failed rather than hiding it', async () => {
    // A tool that throws is captured and fed back to the model; the loop
    // survives it. That is a feature and it has to be visible.
    render(
      <App
        fetchImpl={streamingFetch([
          { type: 'tool_call', name: 'calculator', input: { expression: 'nope' } },
          { type: 'tool_result', name: 'calculator', ok: false, content: 'invalid expression' },
          { type: 'done', answer: 'I could not compute that.', iterations: 2, toolCalls: 1 },
        ])}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByTestId('tool-result')).toHaveTextContent('failed'));
  });

  it('renders an in-flight failure that arrived as an error FRAME', async () => {
    // Once the stream has started the HTTP status is already sent, so a later
    // failure can only arrive as a frame. It must not look like success.
    render(
      <App
        fetchImpl={streamingFetch([
          { type: 'token', text: 'partial' },
          { type: 'error', code: 'provider_error', message: 'upstream refused' },
        ])}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('provider_error'));
    expect(screen.getByRole('alert')).toHaveTextContent('upstream refused');
  });

  it('reports a rejected request, which arrives as a real status and not a frame', async () => {
    // The other half of that asymmetry: an invalid body is refused BEFORE the
    // stream starts, with problem+json.
    render(<App fetchImpl={streamingFetch([], false, 400)} />);
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('http_400'));
    expect(screen.getByRole('alert')).toHaveTextContent('message: too short');
  });

  it('reports the iteration and tool-call count when the run completes', async () => {
    render(
      <App
        fetchImpl={streamingFetch([
          { type: 'done', answer: 'x', iterations: 3, toolCalls: 1 },
        ])}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByTestId('done')).toHaveTextContent('3 iterations'));
    expect(screen.getByTestId('done')).toHaveTextContent('1 tool call');
  });
});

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

const send = () => userEvent.click(screen.getByRole('button', { name: 'Send' }));
const status = () => screen.getByRole('status').textContent;

describe('how a run ends', () => {
  it('says "run complete" after done, and never beside an error', async () => {
    const done: AgentEvent = { type: 'done', answer: 'x', iterations: 1, toolCalls: 0 };
    const { unmount } = render(<App fetchImpl={streamingFetch([done])} />);
    await send();
    await waitFor(() => expect(status()).toBe('run complete'));
    unmount();

    render(<App fetchImpl={streamingFetch([{ type: 'error', code: 'timeout', message: 'm' }])} />);
    await send();
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    expect(status()).toBe('');
  });

  it('stops on request, says so, reports no failure, and keeps focus on a usable control', async () => {
    const { fetchImpl, signals } = openFetch();
    render(<App fetchImpl={fetchImpl} />);
    await send();
    await waitFor(() => expect(screen.getByTestId('answer')).toHaveTextContent('partial'));
    const stop = screen.getByRole('button', { name: 'Stop' });
    expect(document.activeElement).toBe(stop);
    await userEvent.click(stop);
    await waitFor(() => expect(status()).toBe('run stopped'));
    expect(signals[0]?.aborted).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(screen.getByLabelText('Message'));
  });

  it('takes focus from no one: not on load, not from another control, not from selected text', async () => {
    const outside = document.body.appendChild(document.createElement('button'));
    for (const where of ['control', 'selection'] as const) {
      const { fetchImpl, finish } = heldFetch();
      const { unmount } = render(<App fetchImpl={fetchImpl} />);
      expect(document.activeElement).toBe(document.body);
      await send();
      await waitFor(() => expect(screen.getByTestId('answer')).toBeInTheDocument());
      if (where === 'control') outside.focus();
      else {
        (document.activeElement as HTMLElement).blur();
        document.getSelection()?.selectAllChildren(screen.getByRole('heading'));
      }
      finish();
      await waitFor(() => expect(status()).toBe('run complete'));
      expect(document.activeElement).toBe(where === 'control' ? outside : document.body);
      outside.blur();
      document.getSelection()?.removeAllRanges();
      unmount();
    }
    outside.remove();
  });

  it('aborts its run when the page goes away', async () => {
    const { fetchImpl, signals } = openFetch();
    const { unmount } = render(<App fetchImpl={fetchImpl} />);
    await send();
    await waitFor(() => expect(screen.getByTestId('answer')).toBeInTheDocument());
    unmount();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('reports a request that never got an answer', async () => {
    const down = (async () => Promise.reject(new TypeError('Failed to fetch'))) as unknown as typeof fetch;
    render(<App fetchImpl={down} />);
    await send();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('network Failed to fetch'));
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
    render(<App fetchImpl={((...args: Parameters<typeof fetch>) => runs.shift()!(...args)) as typeof fetch} />);
    await send();
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
    await send();
    await waitFor(() => expect(status()).toBe('run complete'));
    for (const id of ['answer', 'tool-call', 'error']) expect(screen.queryByTestId(id)).toBeNull();
  });

  it('sends nothing for an empty message or while a run is going', async () => {
    const { fetchImpl, signals } = openFetch();
    const { container } = render(<App fetchImpl={vi.fn(fetchImpl)} />);
    const form = container.querySelector('form')!;
    const submit = () => fireEvent.submit(form);
    await userEvent.clear(screen.getByLabelText('Message'));
    submit();
    expect(signals).toHaveLength(0);
    await userEvent.type(screen.getByLabelText('Message'), 'hi');
    submit();
    await waitFor(() => expect(screen.getByTestId('answer')).toBeInTheDocument());
    submit();
    expect(signals).toHaveLength(1);
  });
});
