import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  createWindowsPrivateDirectory,
  type WindowsAccess,
  windowsAccess,
} from './windows-host.ts';

// The owner, mode and no-link checks in one place. macOS and Linux read them from the file. Windows
// reports owner 0 and mode 0666 for everything and ignores O_NOFOLLOW, so there they come from the
// access list and from comparing the opened file with its name (Proposed ADR 0085).

const windows = process.platform === 'win32';

type Owned = { uid: number | bigint; mode: number | bigint };

// An access list change moves the change time, so a cached answer never outlives its list.
const known = new Map<string, { identity: string; access: WindowsAccess }>();
const KNOWN_LIMIT = 4096;
/** Who can reach a path on Windows, or null when that could not be read. */
export function pathAccess(path: string): WindowsAccess | null {
  try {
    const { dev, ino, ctimeNs } = lstatSync(path, { bigint: true });
    const identity = `${dev}:${ino}:${ctimeNs}`;
    const cached = known.get(path);
    if (cached?.identity === identity) return cached.access;
    const read = windowsAccess(path);
    if (known.size >= KNOWN_LIMIT) known.clear();
    known.set(path, { identity, access: read });
    return read;
  } catch {
    return null;
  }
}

/**
 * The path belongs to this user, and nobody but the system can read or change it. `mode` asks for
 * exactly that mode where files have one.
 */
export function privateToUser(
  path: string,
  state: Owned,
  uid = process.getuid?.(),
  mode?: number,
): boolean {
  if (windows) {
    const read = pathAccess(path);
    return trusted(read) && !read.sharedRead && !read.sharedWrite;
  }
  const found = Number(state.mode);
  return (
    Number(state.uid) === uid && (mode === undefined ? !(found & 0o077) : (found & 0o777) === mode)
  );
}

// A link never passes, as its own mode never passes on macOS and Linux.
const trusted = (read: WindowsAccess | null): read is WindowsAccess =>
  !!read && read.owner !== 'other' && read.kind !== 'link';

/** The path belongs to this user, whoever else its mode or access list lets in. */
export function ownedByUser(path: string, state: Owned, uid = process.getuid?.()): boolean {
  if (windows) return trusted(pathAccess(path));
  return Number(state.uid) === uid;
}

/** The path belongs to this user, and nobody but the system can change it. */
export function changedOnlyByUser(path: string, state: Owned, uid = process.getuid?.()): boolean {
  if (windows) {
    const read = pathAccess(path);
    return trusted(read) && !read.sharedWrite;
  }
  return Number(state.uid) === uid && (Number(state.mode) & 0o022) === 0;
}

/** Someone other than this user and the system can change the path, or nobody can say. */
export function changedByOthers(path: string, state: Pick<Owned, 'mode'>): boolean {
  return windows ? (pathAccess(path)?.sharedWrite ?? true) : (Number(state.mode) & 0o022) !== 0;
}

/**
 * Make a folder only this user can open, or keep what is already there. The caller checks what it
 * kept: a real folder, and `privateToUser`.
 */
export function makePrivateFolder(path: string): void {
  if (!windows) mkdirSync(path, { recursive: true, mode: 0o700 });
  else if (!lstatSync(path, { throwIfNoEntry: false })) {
    mkdirSync(dirname(path), { recursive: true });
    createWindowsPrivateDirectory(path);
  }
}

const linked = () =>
  Object.assign(new Error('ELOOP: the path is a link, or changed while it was opened'), {
    code: 'ELOOP',
  });
const isLink = (path: string) =>
  lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;
const same = (path: string, opened: BigIntStats) => {
  const named = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return !!named && !named.isSymbolicLink() && named.dev === opened.dev && named.ino === opened.ino;
};

/**
 * Make a new name in a folder durable. Windows gives Node no handle that can flush a folder. NTFS
 * writes names to its own log, so a lost name there is a lost write and never a torn one.
 */
export function syncFolder(path: string): void {
  if (windows) return;
  const folder = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(folder);
  } finally {
    closeSync(folder);
  }
}

/**
 * Move a file or folder to a name that may be taken. Windows refuses while another program has
 * either one open, and a virus scanner opens each new file for a moment, so there the move is tried
 * again for about a second.
 */
export function moveOver(from: string, to: string): void {
  for (let wait = 10; ; wait *= 2)
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!windows || wait > 640 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
}

/** `openSync` that refuses a link at the last name of the path, on every platform. */
export function openSyncNoFollow(path: string, flags: number, mode?: number): number {
  if (!windows) return openSync(path, flags | constants.O_NOFOLLOW, mode);
  if (isLink(path)) throw linked();
  const file = openSync(path, flags, mode);
  try {
    if (same(path, fstatSync(file, { bigint: true }))) return file;
  } catch (error) {
    closeSync(file);
    throw error;
  }
  closeSync(file);
  throw linked();
}

/** `open` from `node:fs/promises` with the same refusal. */
export async function openNoFollow(
  path: string,
  flags: number,
  mode?: number,
): Promise<FileHandle> {
  if (!windows) return open(path, flags | constants.O_NOFOLLOW, mode);
  if (isLink(path)) throw linked();
  const file = await open(path, flags, mode);
  try {
    if (same(path, await file.stat({ bigint: true }))) return file;
  } catch (error) {
    await file.close();
    throw error;
  }
  await file.close();
  throw linked();
}
