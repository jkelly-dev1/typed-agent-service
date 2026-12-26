import { parseToolArguments } from './tool-arguments.js';
import type { ContentBlock, Provider, ProviderEvent, ProviderRequest, StopReason } from './types.js';

/**
 * Anthropic adapter. The SDK is imported lazily so the service and its tests
 * never load (or need) it unless this provider is actually selected.
 *
 * Streaming strategy: text deltas are forwarded as they arrive; tool_use
 * blocks are taken from the final message, with their input parsed from the
 * JSON text the model sent. The SDK's own assembled input comes from a
 * tolerant parser that completes or drops malformed JSON. Thinking blocks
 * are kept in their place and sent back whole with the tool results, which is
 * what lets the model go on from its own reasoning; clients never see them.
 */
export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
  ) {}

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent, void, void> {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: this.apiKey });

    const stream = client.messages.stream(
      {
        model: this.model,
        max_tokens: request.maxTokens,
        system: request.system,
        messages: request.messages.map((m) => ({
          role: m.role,
          content: m.blocks.map((b) => toAnthropicBlock(b)),
        })),
        tools: request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          // The registry generates draft 2020-12 JSON Schema from Zod.
          input_schema: t.inputSchema as { type: 'object'; [k: string]: unknown },
        })),
      },
      { signal },
    );

    const toolJson = new Map<number, string>();
    let thinking: ThinkingBlockParam | undefined;
    for await (const event of stream) {
      if (event.type === 'content_block_start') {
        const block = event.content_block;
        thinking = block.type === 'thinking' || block.type === 'redacted_thinking' ? { ...block } : undefined;
      } else if (event.type === 'content_block_stop' && thinking) {
        yield { type: 'reasoning', block: thinking };
        thinking = undefined;
      }
      if (event.type !== 'content_block_delta') continue;
      if (event.delta.type === 'text_delta') {
        yield { type: 'text', text: event.delta.text };
      } else if (event.delta.type === 'input_json_delta') {
        toolJson.set(event.index, (toolJson.get(event.index) ?? '') + event.delta.partial_json);
      } else if (event.delta.type === 'thinking_delta' && thinking?.type === 'thinking') {
        thinking.thinking += event.delta.thinking;
      } else if (event.delta.type === 'signature_delta' && thinking?.type === 'thinking') {
        thinking.signature = event.delta.signature;
      }
    }

    const final = await stream.finalMessage();
    for (const [index, block] of final.content.entries()) {
      if (block.type === 'tool_use') {
        // A compatible server can send the whole input at the block's start,
        // with no JSON text after it.
        const json = toolJson.get(index);
        const input = json === undefined ? block.input : parseToolArguments(json);
        yield { type: 'tool_use', id: block.id, name: block.name, input };
      }
    }
    yield { type: 'stop', reason: toStopReason(final.stop_reason) };
  }
}

/** A reason this adapter does not know is an error, not an ordinary end of turn. */
function toStopReason(reason: string | null): StopReason {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'tool_use':
      return 'tool_use';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refused';
    default:
      throw new Error(`Unknown stop_reason: ${reason}`);
  }
}

/**
 * Structural match for the SDK's ContentBlockParam variants, declared locally
 * so no SDK types are imported at module level (the SDK stays a lazy import).
 */
type ThinkingBlockParam =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };
type AnthropicBlockParam =
  | ThinkingBlockParam
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: object }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean };

/**
 * The API accepts only an object as a tool input. A call whose arguments were
 * anything else was refused, and its error result says so to the model.
 */
function toInputObject(input: unknown): object {
  return typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {};
}

function toAnthropicBlock(block: ContentBlock): AnthropicBlockParam {
  switch (block.kind) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'reasoning':
      return block.block as ThinkingBlockParam;
    case 'tool_use':
      return { type: 'tool_use', id: block.id, name: block.name, input: toInputObject(block.input) };
    case 'tool_result':
      return {
        type: 'tool_result',
        tool_use_id: block.toolUseId,
        content: block.content,
        is_error: block.isError,
      };
  }
}
