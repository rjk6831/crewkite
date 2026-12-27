import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, readSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { extname, join } from 'node:path';
import { TextDecoder } from 'node:util';
import { openSyncNoFollow } from '@crewkite/client/private-path';
import type { CandidateHash } from '../host/source.ts';

const SOURCE_LIMIT = 8 * 1024 * 1024;
const SUPPORTED = new Set(['.ts', '.mts', '.js', '.mjs', '.json']);

export class SliceSyntaxError extends Error {}

/**
 * Parse only the bytes the candidate read saw. No project module, config or hook is loaded. A file
 * the gate could not read on the base either, such as one with Flow types, is not the slice's
 * doing, so `before` gives the base's bytes and the project checks judge that file. The size limit
 * holds whatever the base was.
 */
export function checkSliceSyntax(
  directory: string,
  file: CandidateHash,
  before: () => Buffer | null = () => null,
) {
  const extension = extname(file.path);
  if (!SUPPORTED.has(extension)) return;
  const name = JSON.stringify(file.path);
  if (file.bytes > SOURCE_LIMIT)
    throw new SliceSyntaxError(`${name} is larger than the syntax gate's 8 MiB file limit.`);
  if (readable(extension, readCandidate(directory, file))) return;
  const old = before();
  if (old && !readable(extension, old)) return;
  throw new SliceSyntaxError(
    `${name} failed the ${extension === '.json' ? 'JSON' : 'module'} syntax gate.`,
  );
}

function readCandidate(directory: string, file: CandidateHash): Buffer {
  const name = JSON.stringify(file.path);
  const fd = openSyncNoFollow(
    join(directory, file.path),
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  let bytes: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== file.bytes)
      throw new Error(`${name} changed before the syntax gate.`);
    const content = Buffer.alloc(file.bytes + 1);
    let read = 0;
    for (let count = 1; read < content.length && count > 0; read += count)
      count = readSync(fd, content, read, content.length - read, null);
    bytes = content.subarray(0, read);
  } finally {
    closeSync(fd);
  }
  const oid = createHash(file.oid.length === 64 ? 'sha256' : 'sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
  if (oid !== file.oid) throw new Error(`${name} changed before the syntax gate.`);
  return bytes;
}

/** Whether the gate can read the bytes. It throws when its own parser is missing or never ends. */
function readable(extension: string, bytes: Buffer): boolean {
  if (bytes.length > SOURCE_LIMIT) return false;
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (extension === '.json') return parsesJson(source);
    if (extension === '.ts' || extension === '.mts') return parses(withoutTypes(source), 'module');
    // A .js file can be a CommonJS module, where a top level return and sloppy mode are fine.
    return parses(source, 'module') || (extension === '.js' && parses(source, 'commonjs'));
  } catch (error) {
    if (error instanceof SliceSyntaxError) throw error;
    return false;
  }
}

function withoutTypes(source: string): string {
  const { stripTypeScriptTypes } = nodeModule;
  if (typeof stripTypeScriptTypes !== 'function')
    throw new SliceSyntaxError('The bundled Node cannot strip TypeScript.');
  try {
    return stripTypeScriptTypes(source, { mode: 'strip' });
  } catch (error) {
    if ((error as { code?: string }).code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') throw error;
    return stripTypeScriptTypes(source, { mode: 'transform' });
  }
}

function parsesJson(source: string): boolean {
  try {
    JSON.parse(source);
  } catch (error) {
    const bare = withoutComments(source);
    if (bare === null) throw error;
    JSON.parse(bare);
  }
  return true;
}

/**
 * JSON without its comments, or null when it holds none. A comment says the file is JSON with
 * comments, as tsconfig.json is, which allows a last comma, so those go too. It is one pass in
 * plain steps: the controller waits for the gate, and a pattern can go over a file of up to 8 MiB
 * again for each quote in it.
 */
function withoutComments(source: string): string | null {
  const kept: string[] = [];
  let from = 0;
  let commented = false;
  const cut = (start: number, end: number) => {
    kept.push(source.slice(from, start));
    from = end;
  };
  /** Where the blanks and comments that start at `at` end. A comment left open is not one. */
  const skip = (at: number): number => {
    let next = at;
    for (;;) {
      const char = source[next];
      if (char === ' ' || char === '\n' || char === '\r' || char === '\t') next++;
      else if (source.startsWith('//', next)) {
        const line = source.indexOf('\n', next);
        next = line < 0 ? source.length : line;
      } else if (source.startsWith('/*', next)) {
        const close = source.indexOf('*/', next + 2);
        if (close < 0) return next;
        next = close + 2;
      } else return next;
    }
  };
  for (let at = 0; at < source.length; ) {
    const char = source[at];
    if (char === '"') {
      for (at++; at < source.length && source[at] !== '"'; at++) if (source[at] === '\\') at++;
      at++;
    } else if (char === '/') {
      const next = skip(at);
      // Anything else that starts with a slash is not JSON, so the parser refuses it.
      if (next === at) return null;
      cut(at, next);
      commented = true;
      at = next;
    } else {
      if (char === ',' && /[}\]]/.test(source[skip(at + 1)] ?? '')) cut(at, at + 1);
      at++;
    }
  }
  kept.push(source.slice(from));
  return commented ? kept.join(' ') : null;
}

/**
 * Bare --check on a .ts path can return before parsing the module, so plain JavaScript goes on
 * stdin. JSX and decorators are syntax a build compiles away. The parser stops at the character
 * that opens one and can say nothing about the file, so its project checks judge it.
 */
function parses(source: string, type: 'module' | 'commonjs'): boolean {
  const parsed = spawnSync(process.execPath, ['--check', `--input-type=${type}`], {
    env: { ELECTRON_RUN_AS_NODE: '1' },
    input: source,
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
    timeout: 3000,
    windowsHide: true,
  });
  if (parsed.error || parsed.signal)
    throw new SliceSyntaxError('The module parser did not finish.');
  if (parsed.status === 0) return true;
  const [, line = '', indent = ''] = /^\[stdin\]:\d+\n(.*)\n(\s*)\^/m.exec(parsed.stderr) ?? [];
  return /^(?:<(?!<)|@)/.test(line.slice(indent.length));
}
