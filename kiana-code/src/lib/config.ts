import { z } from 'zod';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

/**
 * MCP server configuration schemas
 */
const MCPLocalServerSchema = z.object({
  type: z.literal('local'),
  /** Command and arguments to execute, e.g. ["npx", "@modelcontextprotocol/server-filesystem", "/path"] */
  command: z.array(z.string()),
  /** Environment variables to pass to the subprocess */
  environment: z.record(z.string()).optional(),
  /** Whether the server is enabled (default: true) */
  enabled: z.boolean().optional(),
  /** Timeout for tool calls in milliseconds (default: 60000) */
  timeout: z.number().optional(),
});

const MCPRemoteServerSchema = z.object({
  type: z.literal('remote'),
  /** URL endpoint of the MCP server */
  url: z.string().url(),
  /** HTTP headers for authentication etc. */
  headers: z.record(z.string()).optional(),
  /** Whether the server is enabled (default: true) */
  enabled: z.boolean().optional(),
  /** Timeout for tool calls in milliseconds (default: 60000) */
  timeout: z.number().optional(),
});

const MCPServerSchema = z.discriminatedUnion('type', [MCPLocalServerSchema, MCPRemoteServerSchema]);

/**
 * OpenAI-compatible model configuration
 * Use this for custom model endpoints (e.g., ARK, Azure OpenAI, local models)
 */
const OpenAICompatibleModelSchema = z.object({
  /** Model ID in format "provider/model" (e.g., "ark/model-id") */
  id: z.string().regex(/^[^/]+\/[^/]+$/, 'Model ID must be in format "provider/model"'),
  /** Custom API endpoint URL */
  url: z.string().optional(),
  /** API key (overrides provider-based env var lookup) */
  apiKey: z.string().optional(),
  /** Additional headers to send with requests */
  headers: z.record(z.string()).optional(),
});

export type OpenAICompatibleModelConfig = z.infer<typeof OpenAICompatibleModelSchema>;

/**
 * Model configuration - either a string ID or an OpenAI-compatible config object
 */
const ModelConfigSchema = z.union([z.string(), OpenAICompatibleModelSchema]);

export const ConfigSchema = z.object({
  /** Model configuration - string ID like "anthropic/claude-sonnet-4-20250514" or an object with url/apiKey */
  model: ModelConfigSchema.default('anthropic/claude-sonnet-4-20250514'),
  /** API key (used when model is a string, ignored for object config with apiKey) */
  apiKey: z.string().optional(),
  /** Provider for API key lookup (used when model is a string) */
  provider: z.enum(['anthropic', 'openai', 'google', 'openrouter']).default('anthropic'),
  maxSteps: z.number().default(50),
  /** Maximum number of retries for model calls on rate limit errors (default: 3) */
  maxRetries: z.number().default(3),
  temperature: z.number().optional(),
  instructions: z.string().optional(),
  allowedCommands: z.array(z.string()).optional(),
  deniedCommands: z.array(z.string()).optional(),
  /** MCP server configurations */
  mcp: z.record(MCPServerSchema).optional(),
});

export type KianaConfig = z.infer<typeof ConfigSchema>;

export async function loadConfig(configPath?: string): Promise<KianaConfig> {
  const homeDir = os.homedir();
  const defaultPaths = [
    configPath,
    path.join(process.cwd(), 'kiana.config.json'),
    path.join(process.cwd(), '.kiana.json'),
    path.join(homeDir, '.config', 'kiana', 'config.json'),
  ].filter((p): p is string => Boolean(p));

  for (const p of defaultPaths) {
    try {
      const content = await fs.readFile(p, 'utf-8');
      const parsed = JSON.parse(content);
      return ConfigSchema.parse(parsed);
    } catch {
      continue;
    }
  }

  // Return defaults if no config file found
  return ConfigSchema.parse({});
}

export function getApiKeyFromEnv(provider: string): string | undefined {
  const envMap: Record<string, string> = {
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    google: 'GOOGLE_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
  };
  const envKey = envMap[provider];
  if (!envKey) return undefined;
  return process.env[envKey];
}
