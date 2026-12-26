/**
 * Parsing the server's SSE frames, and the reason this is its own module.
 *
 * The service writes `event: <type>\n` then `data: <json>\n\n` for every
 * agent event. A network read does NOT respect those boundaries: one chunk
 * can carry two and a half frames, and the half has to survive until the rest
 * of it arrives. Getting that wrong produces a UI that works on a fast local
 * connection and drops events on a slow one, which is the worst kind of bug
 * to find later.
 *
 * EventSource would handle this, and it cannot be used here: it only issues
 * GET requests and this endpoint is a POST. So the framing is ours to do.
 *
 * This module is vendored into both clients, web/ and web-ng/, rather than
 * shared between them: the two are separate npm packages on separate
 * TypeScript and Vite versions, and each compiles and tests the parser under
 * its own toolchain. The copies are byte-identical, tests/sse-parity.test.ts
 * fails when they differ, and an edit to one is an edit to both.
 */

export type AgentEvent =
  | { type: 'token'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  | { type: 'tool_result'; name: string; ok: boolean; content: string }
  | { type: 'done'; answer: string; iterations: number; toolCalls: number }
  | { type: 'error'; code: string; message: string };

const BLANK_LINE = /\r?\n\r?\n/g;

const KNOWN = new Set(['token', 'tool_call', 'tool_result', 'done', 'error']);

/** True for the two frames that end a run. Nothing follows either one. */
export function isTerminal(event: AgentEvent): boolean {
  return event.type === 'done' || event.type === 'error';
}

function parseFrame(raw: string): AgentEvent | null {
  // The `event:` line is redundant with data.type and is not trusted: if the
  // two ever disagree, the payload is the one carrying the fields the UI
  // reads.
  const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:'));
  if (data.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.map((l) => l.slice(5)).join('\n'));
  } catch {
    return null; // A frame we cannot read is dropped, not thrown.
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const type = (parsed as { type?: unknown }).type;
  // An unknown event type is IGNORED rather than rendered or thrown. The
  // server may add one before this client is redeployed.
  if (typeof type !== 'string' || !KNOWN.has(type)) return null;
  return parsed as AgentEvent;
}

/**
 * A stateful parser. Feed it chunks in order; it returns whole events only,
 * and holds any partial frame until the rest of it arrives. A blank line ends a
 * frame, with either line ending: an intermediary may rewrite LF as CRLF.
 */
export function createSseParser(): (chunk: string) => AgentEvent[] {
  let buffer = '';
  let searched = 0;
  return function push(chunk: string): AgentEvent[] {
    buffer += chunk;
    const events: AgentEvent[] = [];
    // Only the new text is searched, and the three characters before it: a
    // blank line can begin there.
    BLANK_LINE.lastIndex = Math.max(0, searched - 3);
    let blank = BLANK_LINE.exec(buffer);
    while (blank) {
      const event = parseFrame(buffer.slice(0, blank.index));
      buffer = buffer.slice(blank.index + blank[0].length);
      if (event) events.push(event);
      BLANK_LINE.lastIndex = 0;
      blank = BLANK_LINE.exec(buffer);
    }
    searched = buffer.length;
    return events;
  };
}
