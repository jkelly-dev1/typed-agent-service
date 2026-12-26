import { useEffect, useRef, useState } from 'react';
import { runChat } from './lib/chat';
import type { AgentEvent } from './lib/sse';
import { EventStream } from './components/EventStream';

/** True when focus is on `button` or on nothing, and the reader has no text selected. */
function focusIsLoose(button: HTMLElement | null): boolean {
  const at = document.activeElement;
  return at === button || (at === document.body && document.getSelection()?.isCollapsed !== false);
}

/**
 * One page: ask, watch the run, stop it. No router, no state library, no
 * component library. The service is the subject; this exists to make its
 * event contract visible.
 */
export function App({ fetchImpl }: { fetchImpl?: typeof fetch } = {}) {
  const [message, setMessage] = useState('calc: (2 + 3) * 4 ^ 2');
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [answer, setAnswer] = useState('');
  const [running, setRunning] = useState(false);
  const [stopped, setStopped] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const stop = useRef<HTMLButtonElement>(null);
  const ran = useRef(false);

  // The control that had focus is disabled when a run starts and again when
  // it ends. Focus moves to the one that is usable, unless it is elsewhere.
  useEffect(() => {
    if (running) {
      ran.current = true;
      stop.current?.focus();
    } else if (ran.current && focusIsLoose(stop.current)) {
      input.current?.focus();
    }
  }, [running]);

  useEffect(() => () => abort.current?.abort(), []); // a page that is gone wants no run

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (running || !message.trim()) return;
    setEvents([]);
    setAnswer('');
    setStopped(false);
    setRunning(true);
    const controller = new AbortController();
    abort.current = controller;
    try {
      await runChat({
        message,
        signal: controller.signal,
        fetchImpl,
        onEvent: (event) => {
          // Tokens accumulate into the answer; everything else is a row.
          if (event.type === 'token') setAnswer((a) => a + event.text);
          else setEvents((list) => [...list, event]);
        },
      });
    } catch (err) {
      // An aborted run is a user action, not a failure to report as one.
      if (!controller.signal.aborted) {
        const detail = err instanceof Error ? err.message : String(err);
        setEvents((list) => [...list, { type: 'error', code: 'network', message: detail }]);
      }
    } finally {
      setStopped(controller.signal.aborted);
      setRunning(false);
      abort.current = null;
    }
  }

  // A failed run says so in the alert, so it has no status of its own.
  const completed = events.some((e) => e.type === 'done');
  const status = running ? '' : completed ? 'run complete' : stopped ? 'run stopped' : '';

  return (
    <main>
      <h1>typed-agent-service</h1>
      <p className="sub">
        A bounded agent loop over typed tools. Every tool call is validated against its
        schema before it runs, and the run is streamed as typed events.
      </p>

      <form onSubmit={send}>
        <label htmlFor="message">Message</label>
        <textarea
          id="message"
          ref={input}
          value={message}
          rows={3}
          onChange={(e) => setMessage(e.target.value)}
          disabled={running}
        />
        <div className="actions">
          <button type="submit" disabled={running || !message.trim()}>
            {running ? 'Running' : 'Send'}
          </button>
          <button
            type="button"
            ref={stop}
            onClick={() => abort.current?.abort()}
            disabled={!running}
          >
            Stop
          </button>
          <span className="hint" role="status">{status}</span>
        </div>
      </form>

      <EventStream events={events} answer={answer} />
    </main>
  );
}
