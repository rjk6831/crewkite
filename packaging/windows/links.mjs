import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The installer runs this once, with the bundled Node, after the files are in place. links.json
// lists the folder links between bundled packages. A Windows junction needs no special right.
const root = dirname(fileURLToPath(import.meta.url));
const within = (path) => {
  const part = relative(root, join(root, path));
  if (!part || part === '..' || part.startsWith(`..${sep}`)) throw new Error(`Bad link: ${path}`);
  return join(root, part);
};
for (const { path, target } of JSON.parse(readFileSync(join(root, 'links.json'), 'utf8'))) {
  mkdirSync(dirname(within(path)), { recursive: true });
  symlinkSync(within(target), within(path), 'junction');
}
