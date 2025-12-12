import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import fs from 'fs/promises';
import path from 'path';

const DESCRIPTION = `Writes content to a file.

Usage:
- Provide absolute path or path relative to working directory
- Creates parent directories if they don't exist
- Overwrites existing files
- Creates new files as needed`;

const writeOutputSchema = z.object({
  success: z.boolean(),
  filePath: z.string(),
  existed: z.boolean(),
  message: z.string(),
});

export function writeTool(options: { cwd: string }) {
  return createTool({
    id: 'write',
    description: DESCRIPTION,
    inputSchema: z.object({
      filePath: z.string().describe('The absolute path to the file to write'),
      content: z.string().describe('The content to write to the file'),
    }),
    outputSchema: writeOutputSchema,
    execute: async params => {
      let filepath = params.filePath;
      if (!path.isAbsolute(filepath)) {
        filepath = path.join(options.cwd, filepath);
      }

      // Check if file exists
      let existed = false;
      try {
        await fs.access(filepath);
        existed = true;
      } catch {
        existed = false;
      }

      // Ensure parent directory exists
      await fs.mkdir(path.dirname(filepath), { recursive: true });

      await fs.writeFile(filepath, params.content, 'utf-8');

      return {
        success: true,
        filePath: filepath,
        existed,
        message: existed ? `File overwritten: ${filepath}` : `File created: ${filepath}`,
      };
    },
  });
}
