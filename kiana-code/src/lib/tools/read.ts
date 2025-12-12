import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';

const DEFAULT_READ_LIMIT = 2000;
const MAX_LINE_LENGTH = 2000;

const DESCRIPTION = `Reads a file from the local filesystem.

Usage:
- The file_path parameter should be an absolute path or relative to the working directory
- By default, reads up to 2000 lines starting from the beginning of the file
- You can optionally specify a line offset and limit for large files
- Any lines longer than 2000 characters will be truncated
- Results are returned with line numbers starting at 1
- Binary files cannot be read
- Images are returned as base64-encoded data`;

function isImageFile(filePath: string): string | false {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.bmp':
      return 'image/bmp';
    case '.webp':
      return 'image/webp';
    default:
      return false;
  }
}

async function isBinaryFile(filepath: string): Promise<boolean> {
  const ext = path.extname(filepath).toLowerCase();
  // binary check for common non-text extensions
  switch (ext) {
    case '.zip':
    case '.tar':
    case '.gz':
    case '.exe':
    case '.dll':
    case '.so':
    case '.class':
    case '.jar':
    case '.war':
    case '.7z':
    case '.doc':
    case '.docx':
    case '.xls':
    case '.xlsx':
    case '.ppt':
    case '.pptx':
    case '.odt':
    case '.ods':
    case '.odp':
    case '.bin':
    case '.dat':
    case '.obj':
    case '.o':
    case '.a':
    case '.lib':
    case '.wasm':
    case '.pyc':
    case '.pyo':
      return true;
    default:
      break;
  }

  const stat = await fs.stat(filepath);
  const fileSize = stat.size;
  if (fileSize === 0) return false;

  const bufferSize = Math.min(4096, fileSize);
  const buffer = Buffer.alloc(bufferSize);

  const fd = await fs.open(filepath, 'r');
  try {
    await fd.read(buffer, 0, bufferSize, 0);
  } finally {
    await fd.close();
  }

  let nonPrintableCount = 0;
  for (let i = 0; i < bufferSize; i++) {
    const byte = buffer[i]!;
    if (byte === 0) return true;
    if (byte < 9 || (byte > 13 && byte < 32)) {
      nonPrintableCount++;
    }
  }
  // If >30% non-printable characters, consider it binary
  return nonPrintableCount / bufferSize > 0.3;
}

const readOutputSchema = z.object({
  error: z.string().optional(),
  type: z.enum(['text', 'image']).optional(),
  mimeType: z.string().optional(),
  data: z.string().optional(),
  message: z.string().optional(),
  content: z.string().optional(),
  filePath: z.string().optional(),
  totalLines: z.number().optional(),
  linesRead: z.number().optional(),
  hasMore: z.boolean().optional(),
});

export function readTool(options: { cwd: string }) {
  return createTool({
    id: 'read',
    description: DESCRIPTION,
    inputSchema: z.object({
      filePath: z.string().describe('The path to the file to read'),
      offset: z.number().optional().describe('The line number to start reading from (0-based)'),
      limit: z.number().optional().describe('The number of lines to read (default: 2000)'),
    }),
    outputSchema: readOutputSchema,
    execute: async params => {
      let filepath = params.filePath;
      if (!path.isAbsolute(filepath)) {
        filepath = path.join(options.cwd, filepath);
      }

      // Block .env files (except .env.sample, .example)
      const whitelist = ['.env.sample', '.example'];
      const shouldBlock = (() => {
        if (whitelist.some(w => filepath.endsWith(w))) return false;
        if (filepath.includes('.env')) return true;
        return false;
      })();

      if (shouldBlock) {
        return {
          error: `The user has blocked you from reading ${filepath}, DO NOT make further attempts to read it`,
        };
      }

      // Check if file exists
      try {
        await fs.access(filepath);
      } catch {
        // Try to suggest similar files
        const dir = path.dirname(filepath);
        const base = path.basename(filepath);
        try {
          const entries = fsSync.readdirSync(dir);
          const suggestions = entries
            .filter(
              entry =>
                entry.toLowerCase().includes(base.toLowerCase()) || base.toLowerCase().includes(entry.toLowerCase()),
            )
            .map(entry => path.join(dir, entry))
            .slice(0, 3);

          if (suggestions.length > 0) {
            return { error: `File not found: ${filepath}\n\nDid you mean one of these?\n${suggestions.join('\n')}` };
          }
        } catch {
          // Directory doesn't exist either
        }
        return { error: `File not found: ${filepath}` };
      }

      // Check if it's a directory first
      const stat = await fs.stat(filepath);
      if (stat.isDirectory()) {
        return { error: `Path is a directory, not a file: ${filepath}` };
      }

      // Check for images
      const mimeType = isImageFile(filepath);
      if (mimeType) {
        const buffer = await fs.readFile(filepath);
        return {
          type: 'image' as const,
          mimeType,
          data: buffer.toString('base64'),
          message: `Image read successfully: ${filepath}`,
        };
      }

      // Check for binary files
      const isBinary = await isBinaryFile(filepath);
      if (isBinary) {
        return { error: `Cannot read binary file: ${filepath}` };
      }

      // Read text file
      const text = await fs.readFile(filepath, 'utf-8');
      const lines = text.split('\n');

      const limit = params.limit ?? DEFAULT_READ_LIMIT;
      const offset = params.offset ?? 0;

      const raw = lines.slice(offset, offset + limit).map(line => {
        return line.length > MAX_LINE_LENGTH ? line.substring(0, MAX_LINE_LENGTH) + '...' : line;
      });

      const selectedLines = raw.map((line, index) => {
        return `${String(index + offset + 1).padStart(5, '0')}| ${line}`;
      });

      const totalLines = lines.length;
      const lastReadLine = offset + selectedLines.length;
      const hasMoreLines = totalLines > lastReadLine;

      let output = '<file>\n' + selectedLines.join('\n');

      if (hasMoreLines) {
        output += `\n\n(File has more lines. Use 'offset' parameter to read beyond line ${lastReadLine})`;
      } else {
        output += `\n\n(End of file - total ${totalLines} lines)`;
      }
      output += '\n</file>';

      return {
        type: 'text' as const,
        content: output,
        filePath: filepath,
        totalLines,
        linesRead: selectedLines.length,
        hasMore: hasMoreLines,
      };
    },
  });
}
