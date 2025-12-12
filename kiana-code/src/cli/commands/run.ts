import pc from 'picocolors';
import { createKianaAgent } from '../../lib/agent';
import { loadConfig } from '../../lib/config';
import type { TaskEvent } from '../../lib/tools';
import {
  formatToolCall,
  formatToolCallVerbose,
  formatToolResult,
  formatToolResultVerbose,
  formatError,
  formatUsage,
} from '../output';

export interface RunOptions {
  config?: string;
  model?: string;
  maxSteps?: number;
  cwd?: string;
  verbose?: boolean;
  quiet?: boolean;
  json?: boolean;
}

export async function runCommand(instruction: string, options: RunOptions) {
  try {
    const config = await loadConfig(options.config);

    if (options.model) {
      config.model = options.model;
    }
    if (options.maxSteps) {
      config.maxSteps = options.maxSteps;
    }

    const cwd = options.cwd ?? process.cwd();

    // Track active subagents and their accumulated text
    const activeSubagents = new Map<string, string>();
    const subagentText = new Map<string, string>();

    // Handler for subagent task events
    const handleTaskEvent = (event: TaskEvent) => {
      if (options.json || options.quiet) return;

      const prefix = pc.magenta('  ↳');
      const subagentLabel = pc.magenta(`[${event.subagent.description}]`);

      switch (event.type) {
        case 'task-start':
          activeSubagents.set(event.subagent.id, event.subagent.description);
          subagentText.set(event.subagent.id, '');
          console.log(`${prefix} ${subagentLabel} ${pc.dim('Starting subagent...')}`);
          break;

        case 'text-delta':
          // Accumulate text for this subagent
          const currentText = subagentText.get(event.subagent.id) ?? '';
          subagentText.set(event.subagent.id, currentText + event.text);
          if (options.verbose) {
            process.stdout.write(pc.dim(event.text));
          }
          break;

        case 'tool-call':
          // Show accumulated text before tool call (LLM's reasoning)
          {
            const text = subagentText.get(event.subagent.id)?.trim() ?? '';
            if (text && !options.verbose) {
              const truncated = text.slice(0, 150) + (text.length > 150 ? '...' : '');
              console.log(`${prefix} ${subagentLabel} ${pc.dim(pc.italic(truncated))}`);
            }
            subagentText.set(event.subagent.id, ''); // Reset after showing
          }
          if (options.verbose) {
            console.log(
              `${prefix} ${subagentLabel} ${pc.yellow('⚡')} ${pc.yellow(event.toolName)}${pc.dim('(')}${pc.dim(JSON.stringify(event.args).slice(0, 100))}${pc.dim(')')}`,
            );
          } else {
            console.log(`${prefix} ${subagentLabel} ${pc.yellow('⚡')} ${pc.yellow(event.toolName)}`);
          }
          break;

        case 'tool-result':
          if (event.isError) {
            console.log(`${prefix} ${subagentLabel} ${pc.red('✗')} ${pc.red(event.toolName)}`);
          } else if (options.verbose) {
            console.log(`${prefix} ${subagentLabel} ${pc.green('✓')} ${pc.green(event.toolName)}`);
          }
          break;

        case 'step-finish':
          // Show any remaining text after a step finishes
          {
            const text = subagentText.get(event.subagent.id)?.trim() ?? '';
            if (text && !options.verbose) {
              const truncated = text.slice(0, 150) + (text.length > 150 ? '...' : '');
              console.log(`${prefix} ${subagentLabel} ${pc.dim(pc.italic(truncated))}`);
            }
            subagentText.set(event.subagent.id, '');
          }
          break;

        case 'task-finish':
          // Show final text if any
          {
            const text = subagentText.get(event.subagent.id)?.trim() ?? '';
            if (text && !options.verbose) {
              const truncated = text.slice(0, 200) + (text.length > 200 ? '...' : '');
              console.log(`${prefix} ${subagentLabel} ${pc.dim(pc.italic(truncated))}`);
            }
          }
          activeSubagents.delete(event.subagent.id);
          subagentText.delete(event.subagent.id);
          console.log(`${prefix} ${subagentLabel} ${pc.green('✓')} ${pc.dim('Completed')}`);
          break;

        case 'task-error':
          activeSubagents.delete(event.subagent.id);
          subagentText.delete(event.subagent.id);
          console.log(`${prefix} ${subagentLabel} ${pc.red('✗')} ${pc.red(event.error)}`);
          break;
      }
    };

    // Handler for rate limit retries
    const handleRetry = (error: Error, attempt: number, delayMs: number) => {
      if (options.json || options.quiet) return;
      console.log(pc.yellow(`  ⏳ Rate limited, retrying in ${Math.round(delayMs / 1000)}s (attempt ${attempt})...`));
    };

    const kiana = await createKianaAgent({
      config,
      cwd,
      onTaskEvent: handleTaskEvent,
      onRetry: handleRetry,
      retry: {
        maxRetries: 5,
        initialDelayMs: 2000,
        maxDelayMs: 60000,
        backoffMultiplier: 2,
      },
    });

    if (!options.json && !options.quiet) {
      console.log(pc.cyan('Running:'), instruction);
      console.log(pc.dim('Model:'), typeof config.model === 'string' ? config.model : config.model.id);
      console.log(pc.dim('Directory:'), cwd);
      console.log();
    }

    const result = await kiana.stream(instruction);

    // Process the stream using fullStream property
    const toolCalls: unknown[] = [];
    const toolResults: unknown[] = [];
    let currentStepText = '';

    for await (const chunk of result.fullStream) {
      switch (chunk.type) {
        case 'text-delta': {
          // Handle both formats: { payload: { text } } and { text }
          const text =
            (chunk as { payload?: { text: string }; text?: string }).payload?.text ??
            (chunk as { text?: string }).text ??
            '';
          currentStepText += text;

          // In verbose mode, stream text as it comes
          if (!options.json && options.verbose) {
            process.stdout.write(text);
          }
          break;
        }

        case 'tool-call': {
          const toolCall = (chunk as { payload?: unknown }).payload ?? chunk;
          toolCalls.push(toolCall);

          if (!options.json && !options.quiet) {
            if (options.verbose) {
              console.log(formatToolCallVerbose(toolCall as Parameters<typeof formatToolCall>[0]));
            } else {
              console.log(formatToolCall(toolCall as Parameters<typeof formatToolCall>[0]));
            }
          }
          break;
        }

        case 'tool-result': {
          const toolResult = (chunk as { payload?: unknown }).payload ?? chunk;
          toolResults.push(toolResult);

          if (!options.json && !options.quiet) {
            if (options.verbose) {
              console.log(formatToolResultVerbose(toolResult as Parameters<typeof formatToolResult>[0]));
            } else {
              console.log(formatToolResult(toolResult as Parameters<typeof formatToolResult>[0]));
            }
          }
          break;
        }

        case 'step-finish': {
          // Print accumulated text from this step if there was any
          if (currentStepText.trim() && !options.json && !options.quiet && !options.verbose) {
            // Show intermediate LLM reasoning/messages between tool calls
            const trimmed = currentStepText.trim();
            if (trimmed.length > 0) {
              console.log(
                pc.dim('     └─'),
                pc.italic(pc.dim(trimmed.slice(0, 200) + (trimmed.length > 200 ? '...' : ''))),
              );
            }
          }
          currentStepText = '';

          if (!options.json && options.verbose) {
            console.log(pc.dim('\n--- Step complete ---\n'));
          }
          break;
        }

        case 'error': {
          if (!options.json) {
            const error = (chunk as { payload?: { error: unknown } }).payload?.error ?? chunk;
            console.error(formatError(error));
          }
          break;
        }
      }
    }

    // Get final text and usage from promises
    const finalText = await result.text;
    const usage = await result.usage;
    const finishReason = await result.finishReason;

    if (options.json) {
      console.log(
        JSON.stringify(
          {
            text: finalText,
            toolCalls,
            toolResults,
            usage,
            finishReason,
          },
          null,
          2,
        ),
      );
    } else {
      // Print final response
      console.log();
      console.log(pc.cyan('━'.repeat(60)));
      console.log();
      console.log(finalText);
      console.log();

      if (usage) {
        const usageStr = formatUsage(usage);
        if (usageStr) {
          console.log(usageStr);
        }
      }
    }
  } catch (error) {
    if (options.json) {
      console.log(JSON.stringify({ error: String(error) }));
    } else {
      console.error(formatError(error));
    }
    process.exit(1);
  }
}
