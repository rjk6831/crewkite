import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkSliceSyntax } from './slice-syntax.ts';

/** Run the gate on one file of a copy, with what the base held there when it had the file. */
function gate(path: string, source: string, base?: string) {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-slice-syntax-'));
  try {
    const bytes = Buffer.from(source);
    writeFileSync(join(directory, path), bytes);
    const oid = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    const file = { path, oid, mode: '100644' as const, bytes: bytes.length };
    checkSliceSyntax(directory, file, () => (base === undefined ? null : Buffer.from(base)));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const jsx = "import React from 'react';\nexport const App = () => <div>hello</div>;\n";
const flow = '// @flow\nexport const size = (n: number): string => String(n);\n';

// Claim: a plan slice stops on a file it broke, never on a syntax the project's own build reads.
for (const [name, path, source] of [
  ['JSX in a .js file', 'App.js', jsx],
  ['JSX with Windows line ends', 'App.js', jsx.replaceAll('\n', '\r\n')],
  ['a JSX fragment', 'List.mjs', '\texport const list = (\n\t\t<>\n\t\t\t<b />\n\t\t</>\n\t);\n'],
  ['a decorated class', 'app.ts', "@Module({})\nexport class App {\n  @Input() name = '';\n}\n"],
  [
    'a decorated parameter',
    'app.ts',
    'export class A { constructor(@Inject() private b: B) {} }\n',
  ],
  ['a decorator in a .js file', 'store.js', '@observer\nexport class Store {}\n'],
  ['a CommonJS file that returns early', 'bin.js', 'if (process.env.CI) return;\nrun();\n'],
  ['a sloppy CommonJS file', 'mode.js', 'module.exports = 0755;\n'],
  [
    'JSON with comments',
    'tsconfig.json',
    '{\n  /* Bundler mode */\n  "url": "https://a.test/*", // kept\n  "paths": { "@/*": ["src/*"], },\n}\n',
  ],
] as const)
  test(`the slice syntax gate reads ${name}`, () => {
    assert.doesNotThrow(() => gate(path, source));
  });

for (const [name, path, source] of [
  ['a method chain left behind', 'app.ts', "const app = 1;\n  .get('/', () => 1);\n"],
  ['a decorated class that never closes', 'app.ts', '@Module({})\nexport class App {\n  run( }\n'],
  ['conflict markers', 'app.js', 'const a = 1;\n<<<<<<< HEAD\nconst b = 1;\n'],
  ['a cut off .js file', 'app.js', 'module.exports = {\n'],
  ['a last comma in plain JSON', 'en.json', '{ "hello": "Hello", }\n'],
  ['JSON with comments cut short', 'tsconfig.json', '{ // options\n  "strict": true\n'],
  ['JSON with a comment left open', 'tsconfig.json', '{ "strict": true } /* options\n'],
] as const)
  test(`the slice syntax gate refuses ${name}`, () => {
    assert.throws(() => gate(path, source), /syntax gate/);
  });

test('the slice syntax gate leaves a file it could not read on the base to the project checks', () => {
  assert.throws(() => gate('size.js', flow), /syntax gate/);
  assert.doesNotThrow(() => gate('size.js', `${flow}export const two = 2;\n`, flow));
  assert.throws(() => gate('size.js', 'export const = 2;\n', 'export const two = 2;\n'), /gate/);
});

test('the slice syntax gate refuses a file over 8 MiB whatever the base held', () => {
  const limit = 8 * 1024 * 1024;
  const large = JSON.stringify('x'.repeat(limit));
  for (const base of [undefined, '{}', '{'])
    assert.throws(() => gate('sample.json', large, base), /8 MiB file limit/);
  assert.doesNotThrow(() => gate('sample.json', JSON.stringify('x'.repeat(limit - 2)), '{'));
});

// Claim: the controller waits for this gate, so a file cut off inside a string costs one pass.
test('the slice syntax gate refuses a long cut off JSON file at once', () => {
  const started = performance.now();
  for (const start of ['{"a":"', '// options\n{"a":"'])
    assert.throws(() => gate('fixture.json', start + '\\"'.repeat(128 * 1024)), /syntax gate/);
  assert.ok(performance.now() - started < 5000);
});
