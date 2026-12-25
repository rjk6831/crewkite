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

/** Parse only the bytes the candidate read saw. No project module, config or hook is loaded. */
export function checkSliceSyntax(directory: string, file: CandidateHash) {
  const extension = extname(file.path);
  if (!SUPPORTED.has(extension)) return;
  const name = JSON.stringify(file.path);
  if (file.bytes > SOURCE_LIMIT)
    throw new SliceSyntaxError(`${name} is larger than the syntax gate's 8 MiB file limit.`);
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
  try {
    let source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (extension === '.json') {
      JSON.parse(source);
      return;
    }
    if (extension === '.ts' || extension === '.mts') {
      const { stripTypeScriptTypes } = nodeModule;
      if (typeof stripTypeScriptTypes !== 'function')
        throw new SliceSyntaxError('The bundled Node cannot strip TypeScript.');
      try {
        source = stripTypeScriptTypes(source, { mode: 'strip' });
      } catch (error) {
        if ((error as { code?: string }).code !== 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') throw error;
        source = stripTypeScriptTypes(source, { mode: 'transform' });
      }
    }
    // Bare --check on a .ts path can return before parsing the module. Check plain JS on stdin.
    const parsed = spawnSync(process.execPath, ['--check', '--input-type=module'], {
      env: { ELECTRON_RUN_AS_NODE: '1' },
      input: source,
      maxBuffer: 64 * 1024,
      timeout: 3000,
      windowsHide: true,
    });
    if (parsed.error || parsed.signal)
      throw new SliceSyntaxError('The module parser did not finish.');
    if (parsed.status !== 0) throw new SyntaxError('Invalid module syntax.');
  } catch (error) {
    if (error instanceof SliceSyntaxError) throw error;
    throw new SliceSyntaxError(
      `${name} failed the ${extension === '.json' ? 'JSON' : 'module'} syntax gate.`,
    );
  }
}
