import { Agent } from '@mastra/core/agent';
import type { KianaConfig } from './config';
import { loadConfig, getApiKeyFromEnv } from './config';
import { withRetry, type RetryOptions } from './retry';
import {
  summarizeMessages,
  shouldSummarize,
  countTokensApproximate,
  type SummarizationConfig,
  type TriggerCondition,
  type Message,
} from './summarization';
import {
  readTool,
  writeTool,
  editTool,
  globTool,
  grepTool,
  bashTool,
  todoReadTool,
  todoWriteTool,
  taskTool,
  type TaskEventHandler,
} from './tools';
import { MCPClient, type MCPServerConfig } from './mcp';

const DEFAULT_INSTRUCTIONS = `You are an expert software engineer assistant.
You help users with coding tasks by reading, writing, and editing files.
Always use the available tools to interact with the codebase.
Be precise and careful when making changes.

Available tools:
- read: Read file contents with line numbers
- write: Create or overwrite files
- edit: Make targeted edits to files using string replacement
- glob: Find files matching patterns
- grep: Search file contents with regex
- bash: Execute shell commands
- todoRead: Read your current todo list
- todoWrite: Create and manage a structured task list
- task: Spawn a subagent to handle complex subtasks

Best practices:
- Always read a file before editing it to understand its current state
- Use glob to find relevant files before making changes
- Provide clear descriptions for bash commands
- Make minimal, focused changes`;

export interface KianaAgentOptions {
  config?: KianaConfig;
  configPath?: string;
  instructions?: string;
  cwd?: string;
  /** Additional MCP servers to connect to (merged with config.mcp) */
  mcpServers?: Record<string, MCPServerConfig>;
  /** Callback to receive events from subagent tasks */
  onTaskEvent?: TaskEventHandler;
  /** Retry options for rate limit handling */
  retry?: RetryOptions;
  /** Callback when a retry occurs due to rate limiting */
  onRetry?: (error: Error, attempt: number, delayMs: number) => void;
  /** Summarization config for long conversations */
  summarization?: SummarizationConfig & {
    /** Enable automatic summarization (default: false) */
    enabled?: boolean;
  };
}

export async function createKianaAgent(options: KianaAgentOptions = {}): Promise<{
  agent: Agent;
  config: KianaConfig;
  mcpClient: MCPClient | undefined;
  getMCPStatus: () => Record<string, any>;
  stream: (prompt: string, streamOptions?: { maxSteps?: number }) => Promise<any>;
  generate: (prompt: string, generateOptions?: { maxSteps?: number }) => Promise<any>;
  disconnect: () => Promise<void>;
  /** Get current conversation history (for summarization) */
  getConversationHistory: () => Message[];
  /** Get approximate token count of current conversation */
  getTokenCount: () => number;
  /** Manually trigger summarization */
  triggerSummarization: () => Promise<void>;
  /** Clear conversation history */
  clearHistory: () => void;
}> {
  const config = options.config ?? (await loadConfig(options.configPath));
  const cwd = options.cwd ?? process.cwd();

  // Determine the model configuration
  const modelConfig = config.model;
  const isObjectConfig = typeof modelConfig === 'object';

  // For string model configs, require API key from config or environment
  // For object configs with apiKey, the key is included in the model object
  if (!isObjectConfig) {
    const apiKey = config.apiKey ?? getApiKeyFromEnv(config.provider);
    if (!apiKey) {
      throw new Error(
        `No API key found for provider ${config.provider}. Set ${config.provider.toUpperCase()}_API_KEY environment variable or provide apiKey in config.`,
      );
    }
    // Set the API key in environment for the provider
    const envKey = `${config.provider.toUpperCase()}_API_KEY`;
    process.env[envKey] = apiKey;
  }

  // Built-in tools (without task tool initially - we'll add it after)
  const builtinTools = {
    read: readTool({ cwd }),
    write: writeTool({ cwd }),
    edit: editTool({ cwd }),
    glob: globTool({ cwd }),
    grep: grepTool({ cwd }),
    bash: bashTool({
      cwd,
      allowedCommands: config.allowedCommands,
      deniedCommands: config.deniedCommands,
    }),
    todoRead: todoReadTool({ cwd }),
    todoWrite: todoWriteTool({ cwd }),
  };

  // Merge MCP server configs from config file and options
  const mcpServers: Record<string, MCPServerConfig> = {
    ...config.mcp,
    ...options.mcpServers,
  };

  // Connect to MCP servers and get their tools
  let mcpClient: MCPClient | undefined;
  let mcpTools: Record<string, unknown> = {};

  if (Object.keys(mcpServers).length > 0) {
    mcpClient = new MCPClient({ servers: mcpServers });
    await mcpClient.connect();
    mcpTools = await mcpClient.getTools();
  }

  // Combine all tools (excluding task tool for now)
  const toolsWithoutTask = {
    ...builtinTools,
    ...mcpTools,
  };

  // Add task tool with reference to other tools
  const tools = {
    ...toolsWithoutTask,
    task: taskTool({
      cwd,
      agentConfig: {
        model: config.model,
        maxSteps: config.maxSteps,
        maxRetries: config.maxRetries,
      },
      tools: toolsWithoutTask,
      onEvent: options.onTaskEvent,
      retry: options.retry,
    }),
  };

  const agent = new Agent({
    id: 'kiana-code',
    name: 'Kiana Code Assistant',
    instructions: options.instructions ?? config.instructions ?? DEFAULT_INSTRUCTIONS,
    // Cast model config - Zod validates the format at runtime
    // The model config can be a string like "anthropic/claude-sonnet" or an object with id/url/apiKey
    model: config.model as `${string}/${string}`,
    tools,
    // Use Mastra's built-in retry with exponential backoff for rate limits
    maxRetries: config.maxRetries,
  });

  // Conversation history for summarization
  let conversationHistory: Message[] = [];
  const summarizationEnabled = options.summarization?.enabled ?? false;
  const summarizationConfig: SummarizationConfig = {
    triggerTokens: options.summarization?.triggerTokens,
    keepMessages: options.summarization?.keepMessages,
    summaryPrompt: options.summarization?.summaryPrompt,
    onSummarize: options.summarization?.onSummarize,
  };

  // Helper to generate summary using the agent
  const summarizationModel = {
    generate: async (prompt: string, opts?: { maxSteps?: number }) => {
      const result = await agent.generate(prompt, { maxSteps: opts?.maxSteps ?? 1 });
      return { text: result.text };
    },
  };

  // Check and perform summarization if needed
  const checkAndSummarize = async () => {
    if (summarizationEnabled && shouldSummarize(conversationHistory, summarizationConfig)) {
      conversationHistory = await summarizeMessages(conversationHistory, summarizationModel, summarizationConfig);
    }
  };

  return {
    agent,
    config,
    mcpClient,

    /** Get status of MCP server connections */
    getMCPStatus() {
      return mcpClient?.getStatus() ?? {};
    },

    async stream(prompt: string, streamOptions?: { maxSteps?: number }) {
      // Add user message to history
      conversationHistory.push({ role: 'user', content: prompt });

      // Check if summarization needed
      await checkAndSummarize();

      const result = await withRetry(
        () =>
          agent.stream(prompt, {
            maxSteps: streamOptions?.maxSteps ?? config.maxSteps,
          }),
        {
          ...options.retry,
          onRetry: options.onRetry ?? options.retry?.onRetry,
        },
      );

      // Note: For streaming, capturing full response requires consuming the stream
      // Caller should manually update history if needed via getConversationHistory()

      return result;
    },

    async generate(prompt: string, generateOptions?: { maxSteps?: number }) {
      // Add user message to history
      conversationHistory.push({ role: 'user', content: prompt });

      // Check if summarization needed
      await checkAndSummarize();

      const result = await withRetry(
        () =>
          agent.generate(prompt, {
            maxSteps: generateOptions?.maxSteps ?? config.maxSteps,
          }),
        {
          ...options.retry,
          onRetry: options.onRetry ?? options.retry?.onRetry,
        },
      );

      // Add assistant response to history
      conversationHistory.push({ role: 'assistant', content: result.text });

      return result;
    },

    /** Disconnect from all MCP servers */
    async disconnect() {
      await mcpClient?.disconnect();
    },

    /** Get current conversation history */
    getConversationHistory() {
      return conversationHistory;
    },

    /** Get approximate token count of current conversation */
    getTokenCount() {
      return countTokensApproximate(conversationHistory);
    },

    /** Manually trigger summarization */
    async triggerSummarization() {
      if (shouldSummarize(conversationHistory, summarizationConfig)) {
        conversationHistory = await summarizeMessages(conversationHistory, summarizationModel, summarizationConfig);
      }
    },

    /** Clear conversation history */
    clearHistory() {
      conversationHistory = [];
    },
  };
}

export type KianaAgent = Awaited<ReturnType<typeof createKianaAgent>>;
