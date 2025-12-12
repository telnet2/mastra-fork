import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { spawn } from 'child_process';
import which from 'which';

const DEFAULT_MAX_OUTPUT_LENGTH = 30_000;
const MAX_OUTPUT_LENGTH = DEFAULT_MAX_OUTPUT_LENGTH;
const DEFAULT_TIMEOUT = 1 * 60 * 1000; // 1 minute (matching opencode)
const MAX_TIMEOUT = 10 * 60 * 1000; // 10 minutes
const SIGKILL_TIMEOUT_MS = 200;

const DESCRIPTION = `Execute shell commands.

Usage:
- command: The shell command to execute
- timeout: Optional timeout in milliseconds (default: 1 minute, max: 10 minutes)
- description: Brief description of what the command does

Safety:
- Commands run in the working directory
- Some dangerous commands may be restricted by configuration`;

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getShell(): string | true {
  const s = process.env.SHELL;
  if (s) {
    // Exclude fish and nu shells (they have different syntax)
    if (!new Set(['/bin/fish', '/bin/nu', '/usr/bin/fish', '/usr/bin/nu']).has(s)) {
      return s;
    }
  }

  if (process.platform === 'darwin') {
    return '/bin/zsh';
  }

  if (process.platform === 'win32') {
    // Let Node pick COMSPEC (usually cmd.exe)
    return process.env.COMSPEC || 'cmd.exe';
  }

  // Try to find bash
  try {
    const bashPath = which.sync('bash');
    if (bashPath) {
      return bashPath;
    }
  } catch {
    // bash not found
  }

  return true; // Let Node.js pick the default shell
}

export interface BashToolOptions {
  cwd: string;
  allowedCommands?: string[];
  deniedCommands?: string[];
}

const bashOutputSchema = z.object({
  error: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  output: z.string().optional(),
  timedOut: z.boolean().optional(),
  aborted: z.boolean().optional(),
  description: z.string().optional(),
});

export function bashTool(options: BashToolOptions) {
  const shell = getShell();

  return createTool({
    id: 'bash',
    description: DESCRIPTION,
    inputSchema: z.object({
      command: z.string().describe('The command to execute'),
      timeout: z.number().optional().describe('Optional timeout in milliseconds'),
      description: z
        .string()
        .describe(
          "Clear, concise description of what this command does in 5-10 words. Examples:\nInput: ls\nOutput: Lists files in current directory\n\nInput: git status\nOutput: Shows working tree status\n\nInput: npm install\nOutput: Installs package dependencies\n\nInput: mkdir foo\nOutput: Creates directory 'foo'",
        ),
    }),
    outputSchema: bashOutputSchema,
    execute: async params => {
      if (params.timeout !== undefined && params.timeout < 0) {
        return { error: `Invalid timeout value: ${params.timeout}. Timeout must be a positive number.` };
      }

      // Basic command validation
      const firstWord = params.command.trim().split(/\s+/)[0] ?? '';

      if (
        options.deniedCommands?.some(pattern => {
          if (pattern.endsWith('*')) {
            return firstWord.startsWith(pattern.slice(0, -1));
          }
          return firstWord === pattern || params.command.includes(pattern);
        })
      ) {
        return { error: `Command "${firstWord}" is not allowed` };
      }

      if (options.allowedCommands && options.allowedCommands.length > 0) {
        const allowed = options.allowedCommands.some(pattern => {
          if (pattern.endsWith('*')) {
            return firstWord.startsWith(pattern.slice(0, -1));
          }
          return firstWord === pattern;
        });
        if (!allowed) {
          return { error: `Command "${firstWord}" is not in the allowed list` };
        }
      }

      const timeout = Math.min(params.timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);

      const proc = spawn(params.command, {
        shell,
        cwd: options.cwd,
        env: {
          ...process.env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });

      let output = '';
      let timedOut = false;
      let exited = false;

      const killTree = async () => {
        const pid = proc.pid;
        if (!pid || exited) {
          return;
        }

        if (process.platform === 'win32') {
          await new Promise<void>(resolve => {
            const killer = spawn('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore' });
            killer.once('exit', () => resolve());
            killer.once('error', () => resolve());
          });
          return;
        }

        try {
          process.kill(-pid, 'SIGTERM');
          await sleep(SIGKILL_TIMEOUT_MS);
          if (!exited) {
            process.kill(-pid, 'SIGKILL');
          }
        } catch {
          proc.kill('SIGTERM');
          await sleep(SIGKILL_TIMEOUT_MS);
          if (!exited) {
            proc.kill('SIGKILL');
          }
        }
      };

      // Add 100ms buffer to timeout (matching opencode)
      const timeoutId = setTimeout(() => {
        timedOut = true;
        void killTree();
      }, timeout + 100);

      const append = (data: Buffer) => {
        if (output.length <= MAX_OUTPUT_LENGTH) {
          output += data.toString();
        }
      };

      proc.stdout?.on('data', append);
      proc.stderr?.on('data', append);

      await new Promise<void>((resolve, reject) => {
        proc.once('exit', () => {
          exited = true;
          clearTimeout(timeoutId);
          resolve();
        });

        proc.once('error', error => {
          exited = true;
          clearTimeout(timeoutId);
          reject(error);
        });
      }).catch(err => {
        return { error: `Command failed: ${err.message}` };
      });

      // Build result metadata (matching opencode format)
      const resultMetadata: string[] = ['<bash_metadata>'];

      if (output.length > MAX_OUTPUT_LENGTH) {
        output = output.slice(0, MAX_OUTPUT_LENGTH);
        resultMetadata.push(`bash tool truncated output as it exceeded ${MAX_OUTPUT_LENGTH} char limit`);
      }

      if (timedOut) {
        resultMetadata.push(`bash tool terminated commmand after exceeding timeout ${timeout} ms`);
      }

      if (resultMetadata.length > 1) {
        resultMetadata.push('</bash_metadata>');
        output += '\n\n' + resultMetadata.join('\n');
      }

      return {
        exitCode: proc.exitCode,
        output,
        timedOut,
        description: params.description,
      };
    },
  });
}
