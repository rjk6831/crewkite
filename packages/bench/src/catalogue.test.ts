import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('only the bench command can select the original writing prompt and digest', () => {
  // Each process starts with a fresh module cache. Read the prompt without starting a run.
  const probe = `
    await import('./catalogue.ts');
    const { resolveWritingRules } = await import('../../../apps/controller/src/chat/prompt.ts');
    console.log(JSON.stringify(resolveWritingRules()));
  `;
  for (const [entry, args, version] of [
    ['cli.ts', ['--rules', 'v1'], 1],
    ['cli.ts', ['--rules=v1'], 1],
    ['cli.ts', [], 2],
    ['index.ts', ['--rules', 'v1'], 2],
  ] as const) {
    const output = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', probe, entry, ...args],
      {
        cwd: import.meta.dirname,
        encoding: 'utf8',
      },
    );
    const { set, section } = JSON.parse(output);
    assert.equal(set.catalogueVersion, version);
    if (version === 1) {
      assert.equal(set.digest, '3280ed9d4a990cf3bf3674e8d2429a1dd8d6e88aa8a358d5a5c72907525027ff');
      assert.match(section, /Do not add unrequested refactors, files or tests\./);
    } else {
      assert.match(section, /Do not add unrequested refactors or files\./);
    }
  }
});
