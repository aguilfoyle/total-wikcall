export { createCli } from './cli.js';

// If run directly, execute the CLI
const isDirectRun = process.argv[1]?.endsWith('cli/index.js') ||
                    process.argv[1]?.endsWith('cli/index.ts');
if (isDirectRun) {
  const { createCli } = await import('./cli.js');
  createCli().parse();
}
