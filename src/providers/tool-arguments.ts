/**
 * Parse the accumulated JSON text of a tool call. Text that is not JSON is
 * handed back as it is, so the tool registry's Zod boundary refuses it with a
 * real validation message and the run reports what the model sent.
 */
export function parseToolArguments(raw: string): unknown {
  if (raw.trim().length === 0) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
