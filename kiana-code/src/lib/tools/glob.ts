import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { glob } from 'glob';
import fs from 'fs/promises';
import path from 'path';

const DESCRIPTION = `Find files matching a glob pattern. Results sorted by modification time (newest first).

Usage:
- pattern: Glob pattern (e.g., "**/*.ts", "src/**/*.js")
- path: The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.
- Returns up to 100 matching files
- Ignores node_modules and .git directories by default`;

const globOutputSchema = z.object({
  count: z.number(),
  truncated: z.boolean(),
  files: z.array(z.string()),
  output: z.string(),
});

export function globTool(options: { cwd: string }) {
  return createTool({
    id: 'glob',
    description: DESCRIPTION,
    inputSchema: z.object({
      pattern: z.string().describe('The glob pattern to match files against'),
      path: z
        .string()
        .optional()
        .describe(
          'The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter "undefined" or "null" - simply omit it for the default behavior. Must be a valid directory path if provided.',
        ),
    }),
    outputSchema: globOutputSchema,
    execute: async params => {
      let search = params.path ?? options.cwd;
      search = path.isAbsolute(search) ? search : path.resolve(options.cwd, search);

      const limit = 100;
      const files: Array<{ path: string; mtime: number }> = [];
      let truncated = false;

      // Use glob to find files matching pattern
      const matches = await glob(params.pattern, {
        cwd: search,
        nodir: true,
        absolute: false,
        ignore: ['**/node_modules/**', '**/.git/**'],
      });

      for (const file of matches) {
        if (files.length >= limit) {
          truncated = true;
          break;
        }

        const full = path.resolve(search, file);
        let mtime = 0;
        try {
          const stat = await fs.stat(full);
          mtime = stat.mtime.getTime();
        } catch {
          mtime = 0;
        }

        files.push({
          path: full,
          mtime,
        });
      }

      // Sort by modification time (newest first)
      files.sort((a, b) => b.mtime - a.mtime);

      const output: string[] = [];
      if (files.length === 0) {
        output.push('No files found');
      } else {
        output.push(...files.map(f => f.path));
        if (truncated) {
          output.push('');
          output.push('(Results are truncated. Consider using a more specific path or pattern.)');
        }
      }

      return {
        count: files.length,
        truncated,
        files: files.map(f => f.path),
        output: output.join('\n'),
      };
    },
  });
}
