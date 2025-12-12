import { Agent } from '@mastra/core/agent';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { withRetry, type RetryOptions } from '../retry';

const DESCRIPTION = `Launch a new agent to handle complex, multi-step tasks autonomously.

When to use the Task tool:
- Complex research tasks that require multiple file reads and searches
- Tasks that can be parallelized (launch multiple agents concurrently)
- When you need to delegate a subtask while continuing with other work

When NOT to use the Task tool:
- If you want to read a specific file, use the read tool directly
- If you are searching for a specific pattern, use the grep tool directly
- Simple tasks that don't require delegation

Usage notes:
1. Launch multiple agents concurrently when possible for better performance
2. The agent will return a single message with the result
3. Provide detailed task descriptions so the agent can work autonomously
4. The agent has access to the same tools as the parent agent`;

/**
 * Agent configuration for the task tool
 */
export interface TaskAgentConfig {
  /** Model configuration (string ID or object with url/apiKey) */
  model: string | { id: string; url?: string; apiKey?: string };
  /** System instructions for the subagent */
  instructions?: string;
  /** Maximum steps for the subagent */
  maxSteps?: number;
  /** Maximum retries for rate limit errors (passed to Mastra's built-in retry) */
  maxRetries?: number;
}

/**
 * Information about a subagent instance
 */
export interface SubagentInfo {
  /** Unique ID for this subagent instance */
  id: string;
  /** Short description of what this subagent is doing */
  description: string;
  /** The prompt given to the subagent */
  prompt: string;
  /** Timestamp when the subagent was created */
  createdAt: number;
}

/**
 * Event types emitted by subagents
 */
export type TaskEvent =
  | { type: 'task-start'; subagent: SubagentInfo }
  | { type: 'text-delta'; subagent: SubagentInfo; text: string }
  | { type: 'tool-call'; subagent: SubagentInfo; toolName: string; args: unknown }
  | { type: 'tool-result'; subagent: SubagentInfo; toolName: string; result: unknown; isError?: boolean }
  | { type: 'step-finish'; subagent: SubagentInfo }
  | { type: 'task-finish'; subagent: SubagentInfo; result: string }
  | { type: 'task-error'; subagent: SubagentInfo; error: string };

/**
 * Callback for receiving task events
 */
export type TaskEventHandler = (event: TaskEvent) => void;

/**
 * Task tool options
 */
export interface TaskToolOptions {
  cwd: string;
  agentConfig: TaskAgentConfig;
  tools: Record<string, ReturnType<typeof createTool>>;
  /** Optional callback to receive events from subagents */
  onEvent?: TaskEventHandler;
  /** Retry options for rate limit handling */
  retry?: RetryOptions;
}

/**
 * Task tool - spawns subagents to handle complex tasks
 */
export function taskTool(options: TaskToolOptions) {
  return createTool({
    id: 'task',
    description: DESCRIPTION,
    inputSchema: z.object({
      description: z.string().describe('A short (3-5 words) description of the task'),
      prompt: z.string().describe('The detailed task for the agent to perform'),
    }),
    outputSchema: z.object({
      success: z.boolean(),
      description: z.string(),
      result: z.string(),
    }),
    execute: async params => {
      const subagent: SubagentInfo = {
        id: `subagent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        description: params.description,
        prompt: params.prompt,
        createdAt: Date.now(),
      };
      const emit = options.onEvent ?? (() => {});

      try {
        emit({ type: 'task-start', subagent });

        // Create a subagent with the same tools (minus task to prevent infinite recursion)
        const subagentTools = { ...options.tools };
        delete subagentTools['task']; // Prevent recursive task spawning

        const subagentAgent = new Agent({
          id: subagent.id,
          name: 'Kiana Subagent',
          instructions:
            options.agentConfig.instructions ??
            `You are a helpful assistant performing a specific task. Complete the task thoroughly and return a clear result.

Working directory: ${options.cwd}

Task: ${params.description}`,
          model: options.agentConfig.model as `${string}/${string}`,
          tools: subagentTools,
          // Use Mastra's built-in retry for rate limits
          maxRetries: options.agentConfig.maxRetries ?? 5,
        });

        // Use streaming to capture events (with retry for rate limits)
        const stream = await withRetry(
          () =>
            subagentAgent.stream(params.prompt, {
              maxSteps: options.agentConfig.maxSteps ?? 20,
            }),
          {
            ...options.retry,
            onRetry: (error, attempt, delayMs) => {
              emit({
                type: 'task-error',
                subagent,
                error: `Rate limited, retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt})...`,
              });
              options.retry?.onRetry?.(error, attempt, delayMs);
            },
          },
        );

        // Accumulate text as we stream (in case of mid-stream failure)
        let accumulatedText = '';
        let hasError = false;
        let errorMessage = '';

        // Process the stream and emit events
        try {
          for await (const chunk of stream.fullStream) {
            switch (chunk.type) {
              case 'text-delta': {
                // Handle both formats: { payload: { text } } and { text } and { textDelta }
                const text =
                  (chunk as { payload?: { text?: string } }).payload?.text ??
                  (chunk as { text?: string }).text ??
                  (chunk as { textDelta?: string }).textDelta ??
                  '';
                if (text) {
                  accumulatedText += text;
                  emit({ type: 'text-delta', subagent, text });
                }
                break;
              }

              case 'tool-call': {
                // Handle payload wrapper: { payload: { toolName, args } } or direct { toolName, args }
                const chunkAny = chunk as unknown as { payload?: Record<string, unknown> };
                const payload = chunkAny.payload ?? chunk;
                const payloadAny = payload as Record<string, unknown>;
                const toolName = (payloadAny.toolName as string) ?? (payloadAny.name as string) ?? 'unknown';
                const args = payloadAny.args ?? payloadAny.input;
                emit({
                  type: 'tool-call',
                  subagent,
                  toolName,
                  args,
                });
                break;
              }

              case 'tool-result': {
                // Handle payload wrapper
                const chunkAny = chunk as unknown as { payload?: Record<string, unknown> };
                const payload = chunkAny.payload ?? chunk;
                const payloadAny = payload as Record<string, unknown>;
                const toolName = (payloadAny.toolName as string) ?? (payloadAny.name as string) ?? 'unknown';
                emit({
                  type: 'tool-result',
                  subagent,
                  toolName,
                  result: payloadAny.result,
                  isError: payloadAny.isError as boolean | undefined,
                });
                break;
              }

              case 'error': {
                // Capture errors from the stream
                const chunkAny = chunk as unknown as { payload?: { error?: unknown }; error?: unknown };
                const error = chunkAny.payload?.error ?? chunkAny.error;
                hasError = true;
                errorMessage = error instanceof Error ? error.message : String(error ?? 'Unknown error');
                emit({ type: 'task-error', subagent, error: errorMessage });
                break;
              }

              case 'step-finish': {
                emit({ type: 'step-finish', subagent });
                break;
              }
            }
          }
        } catch (streamError) {
          // Handle errors thrown during stream iteration
          hasError = true;
          errorMessage = streamError instanceof Error ? streamError.message : String(streamError);
          emit({ type: 'task-error', subagent, error: errorMessage });
        }

        // Get final result (use accumulated text as fallback)
        let finalText = '';
        try {
          finalText = await stream.text;
        } catch {
          finalText = accumulatedText;
        }

        // If no text and we had an error, report failure
        if (!finalText.trim() && hasError) {
          return {
            success: false,
            description: params.description,
            result: `Error: ${errorMessage}. Partial output: ${accumulatedText.slice(0, 500)}`,
          };
        }

        // If no text at all, something went wrong
        if (!finalText.trim() && !accumulatedText.trim()) {
          emit({ type: 'task-error', subagent, error: 'No output from subagent' });
          return {
            success: false,
            description: params.description,
            result:
              'Error: Subagent produced no output. This may be due to rate limiting or an error during execution.',
          };
        }

        const result = finalText.trim() || accumulatedText.trim();
        emit({ type: 'task-finish', subagent, result });

        return {
          success: true,
          description: params.description,
          result,
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        emit({ type: 'task-error', subagent, error: errorMessage });

        return {
          success: false,
          description: params.description,
          result: `Error: ${errorMessage}`,
        };
      }
    },
  });
}
