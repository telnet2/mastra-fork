import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { spawn } from 'child_process';
import which from 'which';
import fs from 'fs/promises';

const MAX_LINE_LENGTH = 2000;

const DESCRIPTION = `Search file contents using regex patterns. Uses ripgrep for fast searching.

Usage:
- pattern: The regex pattern to search for in file contents
- path: The directory to search in. Defaults to the current working directory.
- include: File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")`;

async function findRipgrep(): Promise<string> {
  try {
    return await which('rg');
  } catch {
    throw new Error('ripgrep (rg) not found in PATH. Please install ripgrep.');
  }
}

const grepOutputSchema = z.object({
  error: z.string().optional(),
  matches: z.number().optional(),
  truncated: z.boolean().optional(),
  results: z
    .array(
      z.object({
        path: z.string(),
        line: z.number(),
        text: z.string(),
      }),
    )
    .optional(),
  output: z.string().optional(),
});

export function grepTool(options: { cwd: string }) {
  return createTool({
    id: 'grep',
    description: DESCRIPTION,
    inputSchema: z.object({
      pattern: z.string().describe('The regex pattern to search for in file contents'),
      path: z.string().optional().describe('The directory to search in. Defaults to the current working directory.'),
      include: z.string().optional().describe('File pattern to include in the search (e.g. "*.js", "*.{ts,tsx}")'),
    }),
    outputSchema: grepOutputSchema,
    execute: async params => {
      if (!params.pattern) {
        return { error: 'pattern is required' };
      }

      const searchPath = params.path || options.cwd;

      let rgPath: string;
      try {
        rgPath = await findRipgrep();
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }

      const args = ['-nH', '--field-match-separator=|', '--regexp', params.pattern];
      if (params.include) {
        args.push('--glob', params.include);
      }
      args.push(searchPath);

      return new Promise(resolve => {
        const proc = spawn(rgPath, args, {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';

        proc.stdout.on('data', data => {
          stdout += data.toString();
        });
        proc.stderr.on('data', data => {
          stderr += data.toString();
        });

        proc.on('error', err => {
          resolve({ error: `Search failed: ${err.message}` });
        });

        proc.on('close', async exitCode => {
          if (exitCode === 1 && stdout === '') {
            resolve({
              matches: 0,
              truncated: false,
              output: 'No files found',
            });
            return;
          }

          if (exitCode !== 0 && exitCode !== 1) {
            resolve({ error: `ripgrep failed: ${stderr}` });
            return;
          }

          const lines = stdout.trim().split('\n');
          const matches: Array<{ path: string; lineNum: number; lineText: string; modTime: number }> = [];

          for (const line of lines) {
            if (!line) continue;

            const [filePath, lineNumStr, ...lineTextParts] = line.split('|');
            if (!filePath || !lineNumStr || lineTextParts.length === 0) continue;

            const lineNum = parseInt(lineNumStr, 10);
            const lineText = lineTextParts.join('|');

            let modTime = 0;
            try {
              const stat = await fs.stat(filePath);
              modTime = stat.mtime.getTime();
            } catch {
              // File may have been deleted
              continue;
            }

            matches.push({
              path: filePath,
              lineNum,
              lineText,
              modTime,
            });
          }

          // Sort by modification time (newest first)
          matches.sort((a, b) => b.modTime - a.modTime);

          const limit = 100;
          const truncated = matches.length > limit;
          const finalMatches = truncated ? matches.slice(0, limit) : matches;

          if (finalMatches.length === 0) {
            resolve({
              matches: 0,
              truncated: false,
              output: 'No files found',
            });
            return;
          }

          const outputLines = [`Found ${finalMatches.length} matches`];

          let currentFile = '';
          for (const match of finalMatches) {
            if (currentFile !== match.path) {
              if (currentFile !== '') {
                outputLines.push('');
              }
              currentFile = match.path;
              outputLines.push(`${match.path}:`);
            }
            const truncatedLineText =
              match.lineText.length > MAX_LINE_LENGTH
                ? match.lineText.substring(0, MAX_LINE_LENGTH) + '...'
                : match.lineText;
            outputLines.push(`  Line ${match.lineNum}: ${truncatedLineText}`);
          }

          if (truncated) {
            outputLines.push('');
            outputLines.push('(Results are truncated. Consider using a more specific path or pattern.)');
          }

          resolve({
            matches: finalMatches.length,
            truncated,
            results: finalMatches.map(m => ({
              path: m.path,
              line: m.lineNum,
              text: m.lineText.length > MAX_LINE_LENGTH ? m.lineText.substring(0, MAX_LINE_LENGTH) + '...' : m.lineText,
            })),
            output: outputLines.join('\n'),
          });
        });
      });
    },
  });
}
