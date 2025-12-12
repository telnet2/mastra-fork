import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

const DEFAULT_TIMEOUT = 60000; // 1 minute

/**
 * Configuration for a local MCP server (spawned as subprocess)
 */
export interface MCPLocalServer {
  type: 'local';
  /** Command and arguments to execute, e.g. ["npx", "@modelcontextprotocol/server-filesystem", "/path"] */
  command: string[];
  /** Environment variables to pass to the subprocess */
  environment?: Record<string, string>;
  /** Whether the server is enabled (default: true) */
  enabled?: boolean;
  /** Timeout for tool calls in milliseconds (default: 60000) */
  timeout?: number;
}

/**
 * Configuration for a remote MCP server (HTTP/SSE)
 */
export interface MCPRemoteServer {
  type: 'remote';
  /** URL endpoint of the MCP server */
  url: string;
  /** HTTP headers for authentication etc. */
  headers?: Record<string, string>;
  /** Whether the server is enabled (default: true) */
  enabled?: boolean;
  /** Timeout for tool calls in milliseconds (default: 60000) */
  timeout?: number;
}

export type MCPServerConfig = MCPLocalServer | MCPRemoteServer;

export interface MCPClientOptions {
  /** Map of server names to their configurations */
  servers: Record<string, MCPServerConfig>;
  /** Default timeout in milliseconds */
  timeout?: number;
}

export interface MCPClientStatus {
  status: 'connected' | 'failed' | 'disabled';
  error?: string;
  toolCount?: number;
}

interface ConnectedClient {
  client: Client;
  transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport;
  config: MCPServerConfig;
}

/**
 * MCP Client that connects to multiple MCP servers and exposes their tools
 */
export class MCPClient {
  private clients: Map<string, ConnectedClient> = new Map();
  private statuses: Map<string, MCPClientStatus> = new Map();
  private serverConfigs: Record<string, MCPServerConfig>;
  private defaultTimeout: number;

  constructor(options: MCPClientOptions) {
    this.serverConfigs = options.servers;
    this.defaultTimeout = options.timeout ?? DEFAULT_TIMEOUT;
  }

  /**
   * Connect to all configured MCP servers
   */
  async connect(): Promise<void> {
    const connectPromises = Object.entries(this.serverConfigs).map(async ([name, config]) => {
      if (config.enabled === false) {
        this.statuses.set(name, { status: 'disabled' });
        return;
      }

      try {
        const result = await this.connectServer(name, config);
        this.clients.set(name, result);

        // Get tool count for status
        const { tools } = await result.client.listTools();
        this.statuses.set(name, {
          status: 'connected',
          toolCount: tools.length,
        });
      } catch (error) {
        this.statuses.set(name, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });

    await Promise.all(connectPromises);
  }

  private async connectServer(name: string, config: MCPServerConfig): Promise<ConnectedClient> {
    const client = new Client({ name: 'kiana-code', version: '1.0.0' }, { capabilities: {} });

    let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport;

    if (config.type === 'local') {
      const [cmd, ...args] = config.command;
      if (!cmd) {
        throw new Error(`Invalid command for MCP server "${name}": command array is empty`);
      }

      // Filter out undefined values from process.env
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined) {
          env[key] = value;
        }
      }

      transport = new StdioClientTransport({
        command: cmd,
        args,
        env: {
          ...env,
          ...config.environment,
        },
        stderr: 'ignore',
      });

      await client.connect(transport);
    } else {
      // Remote server - try StreamableHTTP first, fall back to SSE
      const url = new URL(config.url);
      const requestInit: RequestInit = config.headers ? { headers: config.headers } : {};

      try {
        transport = new StreamableHTTPClientTransport(url, { requestInit });
        await client.connect(transport);
      } catch {
        // Fall back to SSE
        transport = new SSEClientTransport(url, { requestInit });
        await client.connect(transport);
      }
    }

    return { client, transport, config };
  }

  /**
   * Get connection status for all servers
   */
  getStatus(): Record<string, MCPClientStatus> {
    return Object.fromEntries(this.statuses);
  }

  /**
   * Get all tools from connected MCP servers as Mastra tools
   */
  async getTools(): Promise<Record<string, ReturnType<typeof createTool>>> {
    const tools: Record<string, ReturnType<typeof createTool>> = {};

    for (const [serverName, { client, config }] of this.clients) {
      try {
        const { tools: mcpTools } = await client.listTools();
        const timeout = config.timeout ?? this.defaultTimeout;

        for (const mcpTool of mcpTools) {
          // Sanitize names: replace non-alphanumeric characters with underscore
          const sanitizedServerName = serverName.replace(/[^a-zA-Z0-9_-]/g, '_');
          const sanitizedToolName = mcpTool.name.replace(/[^a-zA-Z0-9_-]/g, '_');
          const toolId = `${sanitizedServerName}_${sanitizedToolName}`;

          const inputSchema = this.jsonSchemaToZod(mcpTool.inputSchema);

          tools[toolId] = createTool({
            id: toolId,
            description: mcpTool.description || `MCP tool: ${mcpTool.name}`,
            inputSchema,
            execute: async input => {
              const result = await client.callTool({ name: mcpTool.name, arguments: input }, CallToolResultSchema, {
                timeout,
              });

              // Extract text content from MCP result
              if (result.content && Array.isArray(result.content)) {
                const textParts = result.content
                  .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
                  .map(c => c.text);

                if (textParts.length === 1) {
                  // Try to parse as JSON
                  try {
                    return JSON.parse(textParts[0]!);
                  } catch {
                    return { result: textParts[0] };
                  }
                }
                return { result: textParts.join('\n') };
              }

              return result;
            },
          });
        }
      } catch (error) {
        // Update status on error
        this.statuses.set(serverName, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return tools;
  }

  /**
   * Convert JSON Schema to Zod schema
   * This is a simplified conversion - handles common cases
   */
  private jsonSchemaToZod(schema: unknown): z.ZodType {
    if (!schema || typeof schema !== 'object') {
      return z.object({}).passthrough();
    }

    const s = schema as Record<string, unknown>;

    if (s.type === 'object' && s.properties) {
      const properties = s.properties as Record<string, Record<string, unknown>>;
      const required = (s.required as string[]) || [];

      const shape: Record<string, z.ZodType> = {};

      for (const [key, propSchema] of Object.entries(properties)) {
        let zodType = this.jsonSchemaPropertyToZod(propSchema);

        if (!required.includes(key)) {
          zodType = zodType.optional();
        }

        shape[key] = zodType;
      }

      return z.object(shape);
    }

    // Fallback: accept any object
    return z.object({}).passthrough();
  }

  private jsonSchemaPropertyToZod(schema: Record<string, unknown>): z.ZodType {
    const description = schema.description as string | undefined;

    let zodType: z.ZodType;

    switch (schema.type) {
      case 'string':
        zodType = z.string();
        if (schema.enum) {
          zodType = z.enum(schema.enum as [string, ...string[]]);
        }
        break;
      case 'number':
      case 'integer':
        zodType = z.number();
        break;
      case 'boolean':
        zodType = z.boolean();
        break;
      case 'array':
        if (schema.items) {
          zodType = z.array(this.jsonSchemaPropertyToZod(schema.items as Record<string, unknown>));
        } else {
          zodType = z.array(z.unknown());
        }
        break;
      case 'object':
        if (schema.properties) {
          zodType = this.jsonSchemaToZod(schema);
        } else {
          zodType = z.record(z.unknown());
        }
        break;
      default:
        zodType = z.unknown();
    }

    if (description) {
      zodType = zodType.describe(description);
    }

    return zodType;
  }

  /**
   * Disconnect from all MCP servers
   */
  async disconnect(): Promise<void> {
    const disconnectPromises = Array.from(this.clients.values()).map(async ({ client }) => {
      try {
        await client.close();
      } catch {
        // Ignore close errors
      }
    });

    await Promise.all(disconnectPromises);
    this.clients.clear();
  }
}

/**
 * Create an MCP client and connect to all servers
 */
export async function createMCPClient(options: MCPClientOptions): Promise<MCPClient> {
  const client = new MCPClient(options);
  await client.connect();
  return client;
}
