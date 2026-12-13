import './catalogue.ts';

// The controller reads the catalogue when its modules load. Select it before loading any command.
export const { main, usage } = await import('./commands.ts');

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
