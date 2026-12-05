import {
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

if (process.argv.length !== 4) {
  console.error('Usage: node apply-chat.mjs /path/to/completed/checkout /path/to/reply.md');
  process.exit(2);
}
const checkout = realpathSync(resolve(process.argv[2]));
const reply = readFileSync(process.argv[3], 'utf8').replaceAll('\r\n', '\n');
const changes = new Map();
// Each file gets its own section so a missing closing fence cannot consume the next file.
for (const block of reply.split(/(?=^FILE [^\n]+$)/m)) {
  const opening = /^FILE ([^\n]+)\n(`{3,})[^`\n]*\n/.exec(block);
  if (!opening) continue;
  const [header, path, fence] = opening;
  const body = block.slice(header.length);
  const closing = [...body.matchAll(/^(`{3,})[ \t]*$/gm)].find(
    (match) => match[1].length >= fence.length,
  );
  if (!closing) continue;
  if (
    !/^(?:src|test|packages\/bench\/src)\/[a-z0-9][a-z0-9./-]*\.(?:mjs|ts)$/.test(path) ||
    path.split('/').some((part) => part === '.' || part === '..' || part === '') ||
    changes.has(path)
  ) {
    throw new Error(`Invalid or repeated replacement path: ${path}`);
  }
  changes.set(path, body.slice(0, closing.index));
}
if (!changes.size) {
  console.error('The reply supplied no complete FILE blocks.');
  process.exit(1);
}
const targets = [...changes].map(([path, content]) => {
  const parts = path.split('/');
  let target = checkout;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const entry = lstatSync(target, { throwIfNoEntry: false });
    const leaf = index === parts.length - 1;
    if (entry && !(leaf ? entry.isFile() && entry.nlink === 1 : entry.isDirectory()))
      throw new Error(`Unsafe replacement path: ${path}`);
  }
  return { path, target, content };
});
for (const { path, target, content } of targets) {
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true });
  if (realpathSync(directory) !== directory) throw new Error(`Unsafe replacement path: ${path}`);
  writeFileSync(target, content, {
    flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
  });
  console.log(path);
}
