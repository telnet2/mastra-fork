import { Command } from 'commander';
import pc from 'picocolors';
import { runCommand } from './commands/run';

export const program = new Command();

program
  .name('kiana-code')
  .version('0.1.0')
  .description('Headless code assistant CLI using Mastra')
  .addHelpText(
    'before',
    `
${pc.bold(pc.cyan('Kiana Code'))} - A headless code assistant powered by Mastra

`,
  )
  .action(() => {
    program.help();
  });

program
  .command('run <instruction>')
  .description('Run a coding instruction')
  .option('-c, --config <path>', 'Path to config file')
  .option('-m, --model <model>', 'Model to use (e.g., anthropic/claude-sonnet-4-20250514)')
  .option('--max-steps <n>', 'Maximum execution steps', val => parseInt(val, 10))
  .option('--cwd <dir>', 'Working directory')
  .option('-v, --verbose', 'Show detailed output with full tool args and results')
  .option('-q, --quiet', 'Only show final result, hide tool calls')
  .option('--json', 'Output results as JSON')
  .action(runCommand);

export { program as cli };
