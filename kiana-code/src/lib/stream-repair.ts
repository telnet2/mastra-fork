import { parseJsonWithRepair } from './json-repair';

/**
 * Chunk type from Mastra's fullStream
 */
interface StreamChunk {
  type: string;
  payload?: {
    toolName?: string;
    toolCallId?: string;
    args?: unknown;
    argsTextDelta?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

/**
 * Wraps a Mastra stream result to repair malformed JSON in tool calls
 */
export function wrapStreamWithRepair<T extends { fullStream: AsyncIterable<StreamChunk> }>(
  result: T,
): T & { fullStream: AsyncIterable<StreamChunk> } {
  const originalStream = result.fullStream;

  // Track streaming tool call arguments for repair
  const streamingToolCalls = new Map<string, string>();

  async function* repairedStream(): AsyncIterable<StreamChunk> {
    for await (const chunk of originalStream) {
      // Handle tool-call-delta (streaming args)
      if (chunk.type === 'tool-call-delta' || chunk.type === 'tool-call-input-streaming-start') {
        const payload = chunk.payload;
        if (payload?.toolCallId) {
          const id = payload.toolCallId as string;
          if (chunk.type === 'tool-call-input-streaming-start') {
            streamingToolCalls.set(id, '');
          } else if (payload.argsTextDelta) {
            const current = streamingToolCalls.get(id) ?? '';
            streamingToolCalls.set(id, current + payload.argsTextDelta);
          }
        }
        yield chunk;
        continue;
      }

      // Handle tool-call-input-streaming-end - try to repair accumulated JSON
      if (chunk.type === 'tool-call-input-streaming-end') {
        const payload = chunk.payload;
        if (payload?.toolCallId) {
          const id = payload.toolCallId as string;
          const accumulated = streamingToolCalls.get(id);
          if (accumulated) {
            const { parsed, repaired } = parseJsonWithRepair(accumulated);
            if (repaired && parsed) {
              console.log(`[JSON Repair] Fixed malformed JSON for tool call ${id}`);
            }
            streamingToolCalls.delete(id);
          }
        }
        yield chunk;
        continue;
      }

      // Handle tool-call - repair args if they're undefined but we have raw input
      if (chunk.type === 'tool-call') {
        const payload = chunk.payload;

        // If args is undefined, the JSON parsing failed in Mastra
        // We can try to repair it if we have access to raw input
        if (payload && payload.args === undefined) {
          // Check if we have accumulated streaming data
          const id = payload.toolCallId as string;
          const accumulated = streamingToolCalls.get(id);

          if (accumulated) {
            const { parsed, repaired } = parseJsonWithRepair(accumulated);
            if (parsed) {
              if (repaired) {
                console.log(`[JSON Repair] Fixed malformed JSON for tool ${payload.toolName}`);
              }
              yield {
                ...chunk,
                payload: {
                  ...payload,
                  args: parsed,
                },
              };
              streamingToolCalls.delete(id);
              continue;
            }
          }
        }

        yield chunk;
        continue;
      }

      // Pass through all other chunks unchanged
      yield chunk;
    }
  }

  return {
    ...result,
    fullStream: repairedStream(),
  };
}
