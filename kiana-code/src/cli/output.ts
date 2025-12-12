import pc from 'picocolors';

/**
 * Format tool call arguments in a compact way
 */
function formatArgs(args: unknown): string {
  if (!args || typeof args !== 'object') {
    return String(args);
  }

  const entries = Object.entries(args as Record<string, unknown>);
  if (entries.length === 0) return '{}';

  // For simple single-value args, show inline
  if (entries.length === 1) {
    const [key, value] = entries[0]!;
    const valueStr = typeof value === 'string' ? value : JSON.stringify(value);
    const truncated = valueStr.length > 60 ? valueStr.slice(0, 60) + '...' : valueStr;
    return `${key}=${truncated}`;
  }

  // For multiple args, show key=value pairs
  return entries
    .map(([key, value]) => {
      const valueStr = typeof value === 'string' ? value : JSON.stringify(value);
      const truncated = valueStr.length > 40 ? valueStr.slice(0, 40) + '...' : valueStr;
      return `${key}=${truncated}`;
    })
    .join(', ');
}

export function formatToolCall(toolCall: { toolName?: string; name?: string; args?: unknown }): string {
  const name = toolCall.toolName ?? toolCall.name ?? 'unknown';
  try {
    const args = formatArgs(toolCall.args);
    return `  ${pc.yellow('⚡')} ${pc.yellow(name)}${pc.dim('(')}${pc.dim(args)}${pc.dim(')')}`;
  } catch {
    return `  ${pc.yellow('⚡')} ${pc.yellow(name)}`;
  }
}

export function formatToolCallVerbose(toolCall: { toolName?: string; name?: string; args?: unknown }): string {
  const name = toolCall.toolName ?? toolCall.name ?? 'unknown';
  const args = JSON.stringify(toolCall.args, null, 2);
  return `\n${pc.yellow('Tool Call:')} ${pc.bold(name)}\n${pc.dim(args)}`;
}

/**
 * Summarize tool result in a compact way
 */
function summarizeResult(result: unknown, toolName?: string): string {
  if (result === undefined || result === null) {
    return 'done';
  }

  if (typeof result === 'string') {
    // For file content, show line count
    const lines = result.split('\n');
    if (lines.length > 3) {
      return `${lines.length} lines`;
    }
    const truncated = result.slice(0, 80);
    return truncated.length < result.length ? truncated + '...' : truncated;
  }

  if (Array.isArray(result)) {
    return `${result.length} items`;
  }

  if (typeof result === 'object') {
    const obj = result as Record<string, unknown>;

    // Handle edit tool results with diff
    if ('diff' in obj && typeof obj.diff === 'string') {
      const additions = typeof obj.additions === 'number' ? obj.additions : 0;
      const deletions = typeof obj.deletions === 'number' ? obj.deletions : 0;
      return `${pc.green(`+${additions}`)} ${pc.red(`-${deletions}`)}`;
    }

    // Handle common result patterns
    if ('files' in obj && Array.isArray(obj.files)) {
      return `${obj.files.length} files`;
    }
    if ('matches' in obj && Array.isArray(obj.matches)) {
      return `${obj.matches.length} matches`;
    }
    if ('output' in obj && typeof obj.output === 'string') {
      const lines = obj.output.split('\n');
      if (lines.length > 1) {
        return `${lines.length} lines of output`;
      }
      const truncated = obj.output.slice(0, 60);
      return truncated.length < obj.output.length ? truncated + '...' : truncated;
    }
    if ('content' in obj && typeof obj.content === 'string') {
      const lines = obj.content.split('\n');
      return `${lines.length} lines`;
    }
    if ('success' in obj) {
      return obj.success ? 'success' : 'failed';
    }

    // Generic object summary
    const keys = Object.keys(obj);
    if (keys.length <= 3) {
      return keys.join(', ');
    }
    return `{${keys.slice(0, 3).join(', ')}...}`;
  }

  return String(result).slice(0, 60);
}

export function formatToolResult(toolResult: {
  toolName?: string;
  name?: string;
  result?: unknown;
  isError?: boolean;
}): string {
  const name = toolResult.toolName ?? toolResult.name ?? 'unknown';
  const summary = summarizeResult(toolResult.result);

  if (toolResult.isError) {
    return `  ${pc.red('✗')} ${pc.red(name)}: ${pc.dim(summary)}`;
  }
  return `  ${pc.green('✓')} ${pc.green(name)}: ${pc.dim(summary)}`;
}

/**
 * Format a unified diff with colors
 */
function formatDiff(diff: string): string {
  const lines = diff.split('\n');
  return lines
    .map(line => {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        return pc.green(line);
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        return pc.red(line);
      } else if (line.startsWith('@@')) {
        return pc.cyan(line);
      }
      return pc.dim(line);
    })
    .join('\n');
}

export function formatToolResultVerbose(toolResult: {
  toolName?: string;
  name?: string;
  result?: unknown;
  isError?: boolean;
}): string {
  const name = toolResult.toolName ?? toolResult.name ?? 'unknown';
  const color = toolResult.isError ? pc.red : pc.green;
  const label = toolResult.isError ? 'Tool Error:' : 'Tool Result:';

  // Special handling for edit results with diff
  if (
    toolResult.result &&
    typeof toolResult.result === 'object' &&
    'diff' in toolResult.result &&
    typeof (toolResult.result as Record<string, unknown>).diff === 'string'
  ) {
    const obj = toolResult.result as Record<string, unknown>;
    const diff = obj.diff as string;
    const additions = typeof obj.additions === 'number' ? obj.additions : 0;
    const deletions = typeof obj.deletions === 'number' ? obj.deletions : 0;

    return `${color(label)} ${pc.bold(name)} ${pc.green(`+${additions}`)} ${pc.red(`-${deletions}`)}\n${formatDiff(diff)}`;
  }

  let resultStr: string;
  if (typeof toolResult.result === 'string') {
    resultStr = toolResult.result.slice(0, 500) + (toolResult.result.length > 500 ? '...' : '');
  } else {
    const json = JSON.stringify(toolResult.result, null, 2);
    resultStr = json.slice(0, 500) + (json.length > 500 ? '...' : '');
  }

  return `${color(label)} ${pc.bold(name)}\n${pc.dim(resultStr)}`;
}

export function formatStepFinish(step: { output?: { text?: string; usage?: unknown } }): string {
  const lines: string[] = [];
  if (step.output?.text) {
    lines.push(pc.dim('--- Step complete ---'));
  }
  return lines.join('\n');
}

export function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${pc.red('Error:')} ${message}`;
}

export function formatUsage(usage: {
  promptTokens?: number;
  completionTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}): string {
  const parts: string[] = [];

  // Support both naming conventions
  const input = usage.inputTokens ?? usage.promptTokens;
  const output = usage.outputTokens ?? usage.completionTokens;
  const total = usage.totalTokens ?? (input !== undefined && output !== undefined ? input + output : undefined);

  if (input !== undefined) {
    parts.push(`Input: ${input}`);
  }
  if (output !== undefined) {
    parts.push(`Output: ${output}`);
  }
  if (total !== undefined) {
    parts.push(`Total: ${total}`);
  }

  if (parts.length === 0) {
    return '';
  }

  return pc.dim(`Tokens: ${parts.join(', ')}`);
}

export function formatLLMMessage(text: string): string {
  return `\n${pc.cyan('Assistant:')} ${text}`;
}
