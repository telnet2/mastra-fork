/**
 * Summarization module for kiana-code
 *
 * Automatically summarizes conversation history when token limits are approached,
 * similar to LangGraph's summarizationMiddleware.
 */

/**
 * Message type compatible with AI SDK's Message
 */
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | MessagePart[];
}

export interface MessagePart {
  type: 'text' | 'tool-call' | 'tool-result';
  text?: string;
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
}

// Average characters per token (rough approximation)
const CHARS_PER_TOKEN = 4;

/**
 * Default prompt for extracting context from conversation history
 */
const DEFAULT_SUMMARY_PROMPT = `<role>
Context Extraction Assistant
</role>

<primary_objective>
Your sole objective in this task is to extract the highest quality/most relevant context from the conversation history below.
</primary_objective>

<objective_information>
You're nearing the total number of input tokens you can accept, so you must extract the highest quality/most relevant pieces of information from your conversation history.
This context will then replace the conversation history presented below. Because of this, ensure the context you extract is only the most important information to your overall goal.
</objective_information>

<instructions>
The conversation history below will be replaced with the context you extract in this step. Because of this, you must do your very best to extract and record all of the most important context from the conversation history.
You want to ensure that you don't repeat any actions you've already completed, so the context you extract should be focused on:
- Key decisions made
- Important file paths and code changes
- Current state of the task
- What has been completed vs what remains
- Any errors encountered and their resolutions
</instructions>

<messages>
{messages}
</messages>

Respond ONLY with the extracted context. Do not include any additional information, or text before or after the extracted context.`;

/**
 * Trigger condition for summarization
 * When multiple properties are specified, ALL must be satisfied (AND logic)
 */
export interface TriggerCondition {
  /** Trigger when token count exceeds this threshold */
  tokens?: number;
  /** Trigger when message count exceeds this threshold */
  messages?: number;
}

/**
 * Configuration for summarization
 */
export interface SummarizationConfig {
  /**
   * Token threshold to trigger summarization (simple mode)
   * @deprecated Use `trigger: { tokens: value }` instead
   */
  triggerTokens?: number;
  /**
   * Trigger condition(s) for summarization
   * - Single condition: all specified properties must be satisfied (AND logic)
   * - Array of conditions: any condition being satisfied triggers summarization (OR logic)
   */
  trigger?: TriggerCondition | TriggerCondition[];
  /** Number of recent messages to preserve (not summarized) */
  keepMessages?: number;
  /** Custom summary prompt (use {messages} placeholder) */
  summaryPrompt?: string;
  /**
   * Maximum tokens to include when sending messages for summarization
   * Prevents context overflow when summarizing very long conversations
   * @default 4000
   */
  trimTokensToSummarize?: number;
  /** Callback when summarization occurs */
  onSummarize?: (originalCount: number, preservedCount: number) => void;
}

/**
 * Default configuration values
 */
const DEFAULT_TRIGGER_TOKENS = 100_000;
const DEFAULT_KEEP_MESSAGES = 6;
const DEFAULT_TRIM_TOKEN_LIMIT = 4_000;
const DEFAULT_FALLBACK_MESSAGE_COUNT = 15;

/**
 * Approximate token count for messages
 * Uses character-based estimation (4 chars ≈ 1 token)
 */
export function countTokensApproximate(messages: Message[]): number {
  let totalChars = 0;

  for (const message of messages) {
    if (typeof message.content === 'string') {
      totalChars += message.content.length;
    } else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part.type === 'text' && part.text) {
          totalChars += part.text.length;
        } else if (part.type === 'tool-call' && part.toolName) {
          totalChars += JSON.stringify(part.args).length + part.toolName.length;
        } else if (part.type === 'tool-result') {
          totalChars += JSON.stringify(part.result).length;
        }
      }
    }
  }

  return Math.ceil(totalChars / CHARS_PER_TOKEN);
}

/**
 * Check if a message contains tool calls
 */
function hasToolCalls(message: Message): boolean {
  if (message.role !== 'assistant') return false;
  if (Array.isArray(message.content)) {
    return message.content.some(part => part.type === 'tool-call');
  }
  return false;
}

/**
 * Extract tool call IDs from an assistant message
 */
function extractToolCallIds(message: Message): Set<string> {
  const ids = new Set<string>();
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return ids;

  for (const part of message.content) {
    if (part.type === 'tool-call' && part.toolCallId) {
      ids.add(part.toolCallId);
    }
  }
  return ids;
}

/**
 * Check if cutting at this index would separate tool call/result pairs
 */
function isSafeCutoffPoint(messages: Message[], cutoffIndex: number): boolean {
  if (cutoffIndex >= messages.length) return true;

  // Don't start preserved messages with an assistant message that has tool calls
  const messageAtCutoff = messages[cutoffIndex];
  if (!messageAtCutoff) return true;
  if (messageAtCutoff.role === 'assistant' && hasToolCalls(messageAtCutoff)) {
    return false;
  }

  // Check for separated tool pairs within a range
  const searchRange = 5;
  const searchStart = Math.max(0, cutoffIndex - searchRange);
  const searchEnd = Math.min(messages.length, cutoffIndex + searchRange);

  for (let i = searchStart; i < searchEnd; i++) {
    const msg = messages[i];
    if (!msg || !hasToolCalls(msg)) continue;

    const toolCallIds = extractToolCallIds(msg);

    // Look for corresponding tool results
    for (let j = i + 1; j < messages.length; j++) {
      const resultMsg = messages[j];
      if (!resultMsg) continue;
      if (resultMsg.role === 'tool') {
        // Check if this tool result corresponds to one of our tool calls
        if (Array.isArray(resultMsg.content)) {
          for (const part of resultMsg.content) {
            if (part.type === 'tool-result' && part.toolCallId && toolCallIds.has(part.toolCallId)) {
              // Check if cutoff separates them
              const assistantBeforeCutoff = i < cutoffIndex;
              const toolBeforeCutoff = j < cutoffIndex;
              if (assistantBeforeCutoff !== toolBeforeCutoff) {
                return false;
              }
            }
          }
        }
      }
    }
  }

  return true;
}

/**
 * Find safe cutoff point that preserves tool call/result pairs
 */
function findSafeCutoff(messages: Message[], messagesToKeep: number): number {
  if (messages.length <= messagesToKeep) return 0;

  const targetCutoff = messages.length - messagesToKeep;

  // Search backwards from target to find safe point
  for (let i = targetCutoff; i >= 0; i--) {
    if (isSafeCutoffPoint(messages, i)) {
      return i;
    }
  }

  return 0;
}

/**
 * Format messages for the summary prompt
 */
function formatMessagesForSummary(messages: Message[]): string {
  return messages
    .map((msg, i) => {
      let content: string;
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        content = msg.content
          .map(part => {
            if (part.type === 'text') return part.text;
            if (part.type === 'tool-call') return `[Tool Call: ${part.toolName}(${JSON.stringify(part.args)})]`;
            if (part.type === 'tool-result') return `[Tool Result: ${JSON.stringify(part.result).slice(0, 500)}...]`;
            return '[Unknown content]';
          })
          .join('\n');
      } else {
        content = JSON.stringify(msg.content);
      }

      return `[${i + 1}] ${msg.role.toUpperCase()}: ${content}`;
    })
    .join('\n\n');
}

/**
 * Trim messages to fit within a token limit for summarization
 * Uses a "last N messages" strategy to keep recent context
 */
function trimMessagesForSummary(messages: Message[], maxTokens: number): Message[] {
  if (messages.length === 0) return messages;

  const totalTokens = countTokensApproximate(messages);
  if (totalTokens <= maxTokens) {
    return messages;
  }

  // Binary search to find optimal cutoff from the end
  let left = 0;
  let right = messages.length;
  let bestCutoff = messages.length - 1; // At minimum, keep last message

  while (left < right) {
    const mid = Math.floor((left + right) / 2);
    const suffix = messages.slice(mid);
    const suffixTokens = countTokensApproximate(suffix);

    if (suffixTokens <= maxTokens) {
      bestCutoff = mid;
      right = mid;
    } else {
      left = mid + 1;
    }
  }

  // If even a single message exceeds limit, fall back to last N messages
  if (bestCutoff >= messages.length) {
    return messages.slice(-DEFAULT_FALLBACK_MESSAGE_COUNT);
  }

  return messages.slice(bestCutoff);
}

/**
 * Generate a summary of the given messages using the model
 *
 * @param messages - Messages to summarize
 * @param model - Model with generate method
 * @param summaryPrompt - Prompt template with {messages} placeholder
 * @param trimTokensToSummarize - Max tokens to include (prevents context overflow)
 */
export async function generateSummary(
  messages: Message[],
  model: { generate: (prompt: string, options?: { maxSteps?: number }) => Promise<{ text: string }> },
  summaryPrompt: string = DEFAULT_SUMMARY_PROMPT,
  trimTokensToSummarize: number = DEFAULT_TRIM_TOKEN_LIMIT,
): Promise<string> {
  if (messages.length === 0) {
    return 'No previous conversation history.';
  }

  // Trim messages to fit within token limit for summarization
  const trimmedMessages = trimMessagesForSummary(messages, trimTokensToSummarize);

  if (trimmedMessages.length === 0) {
    return 'Previous conversation was too long to summarize.';
  }

  const formattedMessages = formatMessagesForSummary(trimmedMessages);
  const prompt = summaryPrompt.replace('{messages}', formattedMessages);

  try {
    // Use maxSteps: 1 to prevent tool usage during summarization
    const response = await model.generate(prompt, { maxSteps: 1 });
    return response.text.trim();
  } catch (error) {
    console.error('Error generating summary:', error);
    return `Error generating summary: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Check if a single trigger condition is satisfied
 * All specified properties must be satisfied (AND logic)
 */
function checkTriggerCondition(condition: TriggerCondition, totalTokens: number, messageCount: number): boolean {
  let conditionMet = true;
  let hasAnyProperty = false;

  if (condition.tokens !== undefined) {
    hasAnyProperty = true;
    if (totalTokens < condition.tokens) {
      conditionMet = false;
    }
  }

  if (condition.messages !== undefined) {
    hasAnyProperty = true;
    if (messageCount < condition.messages) {
      conditionMet = false;
    }
  }

  // Condition is satisfied only if it has at least one property and all are met
  return hasAnyProperty && conditionMet;
}

/**
 * Check if summarization should be triggered
 *
 * Supports multiple trigger modes:
 * - `triggerTokens` (deprecated): Simple token threshold
 * - `trigger`: Single condition or array of conditions
 *   - Single condition: all properties must be satisfied (AND logic)
 *   - Array: any condition being satisfied triggers summarization (OR logic)
 */
export function shouldSummarize(messages: Message[], config: SummarizationConfig = {}): boolean {
  const totalTokens = countTokensApproximate(messages);
  const messageCount = messages.length;

  // Handle new trigger configuration
  if (config.trigger !== undefined) {
    const conditions = Array.isArray(config.trigger) ? config.trigger : [config.trigger];

    if (conditions.length === 0) {
      return false;
    }

    // OR logic between conditions - return true if ANY condition is satisfied
    for (const condition of conditions) {
      if (checkTriggerCondition(condition, totalTokens, messageCount)) {
        return true;
      }
    }
    return false;
  }

  // Fallback to deprecated triggerTokens (simple token threshold)
  const triggerTokens = config.triggerTokens ?? DEFAULT_TRIGGER_TOKENS;
  return totalTokens >= triggerTokens;
}

/**
 * Summarize conversation history, returning new message array with summary
 *
 * @param messages - Current conversation messages
 * @param model - Model to use for generating summary (needs .generate method)
 * @param config - Summarization configuration
 * @returns New message array with summary replacing older messages
 */
export async function summarizeMessages(
  messages: Message[],
  model: { generate: (prompt: string, options?: { maxSteps?: number }) => Promise<{ text: string }> },
  config: SummarizationConfig = {},
): Promise<Message[]> {
  const keepMessages = config.keepMessages ?? DEFAULT_KEEP_MESSAGES;
  const summaryPrompt = config.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT;
  const trimTokensToSummarize = config.trimTokensToSummarize ?? DEFAULT_TRIM_TOKEN_LIMIT;

  // Find safe cutoff point
  const cutoffIndex = findSafeCutoff(messages, keepMessages);

  if (cutoffIndex <= 0) {
    // Nothing to summarize
    return messages;
  }

  // Split messages
  const messagesToSummarize = messages.slice(0, cutoffIndex);
  const preservedMessages = messages.slice(cutoffIndex);

  // Generate summary (with trimming to prevent context overflow)
  const summary = await generateSummary(messagesToSummarize, model, summaryPrompt, trimTokensToSummarize);

  // Notify callback
  config.onSummarize?.(messages.length, preservedMessages.length);

  // Return new message array with summary as first message
  const summaryMessage: Message = {
    role: 'user',
    content: `Here is a summary of the conversation to date:\n\n${summary}`,
  };

  return [summaryMessage, ...preservedMessages];
}

/**
 * Create a summarization wrapper for the agent
 *
 * This wraps the agent's generate/stream methods to automatically
 * handle summarization when token limits are approached.
 */
export function withSummarization<
  T extends {
    generate: (prompt: string, options?: { maxSteps?: number }) => Promise<{ text: string }>;
    stream: (prompt: string, options?: { maxSteps?: number }) => Promise<any>;
  },
>(
  agent: T,
  config: SummarizationConfig = {},
): T & {
  /** Current conversation history (for manual inspection) */
  conversationHistory: Message[];
  /** Manually trigger summarization */
  triggerSummarization: () => Promise<void>;
  /** Clear conversation history */
  clearHistory: () => void;
} {
  let conversationHistory: Message[] = [];

  const triggerSummarization = async () => {
    if (shouldSummarize(conversationHistory, config)) {
      conversationHistory = await summarizeMessages(conversationHistory, agent, config);
    }
  };

  const clearHistory = () => {
    conversationHistory = [];
  };

  // Wrap generate method
  const originalGenerate = agent.generate.bind(agent);
  const wrappedGenerate = async (prompt: string, options?: { maxSteps?: number }) => {
    // Add user message to history
    conversationHistory.push({ role: 'user', content: prompt });

    // Check if summarization needed before calling model
    if (shouldSummarize(conversationHistory, config)) {
      conversationHistory = await summarizeMessages(conversationHistory, agent, config);
    }

    // Call original generate
    const result = await originalGenerate(prompt, options);

    // Add assistant response to history
    conversationHistory.push({ role: 'assistant', content: result.text });

    return result;
  };

  // Wrap stream method
  const originalStream = agent.stream.bind(agent);
  const wrappedStream = async (prompt: string, options?: { maxSteps?: number }) => {
    // Add user message to history
    conversationHistory.push({ role: 'user', content: prompt });

    // Check if summarization needed before calling model
    if (shouldSummarize(conversationHistory, config)) {
      conversationHistory = await summarizeMessages(conversationHistory, agent, config);
    }

    // Call original stream
    const result = await originalStream(prompt, options);

    // Note: For streaming, we can't easily capture the full response
    // The caller should manually add the response to history if needed

    return result;
  };

  return {
    ...agent,
    generate: wrappedGenerate as T['generate'],
    stream: wrappedStream as T['stream'],
    conversationHistory,
    triggerSummarization,
    clearHistory,
  };
}

export { DEFAULT_SUMMARY_PROMPT };
