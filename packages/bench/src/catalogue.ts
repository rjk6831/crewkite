import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

// The CLI loads the controller dynamically after this runs. Its prompt and the digest
// both have to see the same catalogue on their first import.
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === new URL('./cli.ts', import.meta.url).href
) {
  const { values } = parseArgs({ strict: false, options: { rules: { type: 'string' } } });
  if (values.rules === 'v1') {
    const current = new URL('./writing-rules.ts', import.meta.resolve('@crewkite/contracts')).href;
    const baseline = new URL('./catalogue-v1.ts', import.meta.url).href;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const resolved = nextResolve(specifier, context);
        if (resolved.url === current && context.parentURL !== baseline)
          return { ...resolved, url: baseline };
        return resolved;
      },
    });
  }
}
