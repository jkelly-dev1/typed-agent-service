/**
 * Provider-agnostic conversation model. The agent loop speaks only these
 * types; each provider adapts them to its own wire format. Adding a provider
 * means implementing one interface, not touching the loop.
 */

export type ContentBlock =
  | { kind: 'text'; text: string }
  /** A provider's own reasoning block. Opaque here, and returned to it unchanged. */
  | { kind: 'reasoning'; block: object }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; content: string; isError: boolean };

export interface ChatMessage {
  role: 'user' | 'assistant';
  blocks: ContentBlock[];
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the tool input, generated from the Zod schema. */
  inputSchema: Record<string, unknown>;
}

export interface ProviderRequest {
  system: string;
  messages: ChatMessage[];
  tools: ToolSpec[];
  maxTokens: number;
}

export type ProviderEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; block: object }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'stop'; reason: StopReason };

/**
 * Why a turn ended. Every complete turn ends with exactly one `stop` event; a
 * stream without one was cut off. `max_tokens` covers any token limit and
 * `refused` covers a refusal and a content filter.
 */
export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refused';

export interface Provider {
  readonly name: string;
  stream(request: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent, void, void>;
}
