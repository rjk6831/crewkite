import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

if (process.argv.length !== 4) {
  console.error('Usage: node apply-chat.mjs /path/to/completed/checkout /path/to/reply.md');
  process.exit(2);
}
const checkout = resolve(process.argv[2]);
const reply = readFileSync(process.argv[3], 'utf8').replaceAll('\r\n', '\n');
const blocks = /^FILE ([^\n]+)\n```[^\n]*\n([\s\S]*?)^```[ \t]*$/gm;
const changes = new Map();
for (const match of reply.matchAll(blocks)) {
  const [, path, content] = match;
  if (
    !/^(?:src|test|packages\/bench\/src)\/[a-z0-9][a-z0-9./-]*\.(?:mjs|ts)$/.test(path) ||
    path.split('/').some((part) => part === '.' || part === '..' || part === '') ||
    changes.has(path)
  ) {
    throw new Error(`Invalid or repeated replacement path: ${path}`);
  }
  changes.set(path, content);
}
if (!changes.size) {
  console.error('The reply supplied no complete FILE blocks.');
  process.exit(1);
}
for (const [path, content] of changes) {
  const target = join(checkout, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
  console.log(path);
}
