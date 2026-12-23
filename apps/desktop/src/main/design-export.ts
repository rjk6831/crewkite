import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { openSyncNoFollow } from '@crewkite/client/private-path';
import {
  type CommandResult,
  DesignSystemExportSchema,
  ExportDesignSystemPayloadSchema,
} from '@crewkite/contracts';
import type { SaveChoice } from './export.ts';
import { syncDirectory } from './receipts.ts';
import { saveTextFile } from './save-file.ts';

export type DesignExportDeps = {
  read(payload: { projectId: string; format: string }): Promise<CommandResult>;
  /** The save dialog, for an export of one file. */
  choose(options: { title: string; defaultPath: string }): Promise<SaveChoice>;
  /** The folder dialog, for an export of several files. */
  folder(options: { title: string }): Promise<{ canceled: boolean; filePaths: string[] }>;
};
export type DesignExportSaved = { files: number; place: string; version: number };

/** A write that cannot go ahead, with the reason in words and the file it is about. */
class Refused extends Error {}

/** The reason for a failed write in plain words. The page never sees a path or an errno code. */
function reason(failure: unknown): string {
  if (failure instanceof Refused) return failure.message;
  const code = (failure as NodeJS.ErrnoException | null)?.code;
  if (code === 'EEXIST') return 'a file or link with that name is already there';
  if (code === 'ELOOP') return 'a link is in the way';
  if (code === 'ENOTDIR') return 'a file is where a folder should be';
  if (code === 'EACCES' || code === 'EPERM') return 'the folder does not allow writing';
  if (code === 'ENOSPC') return 'the disk is full';
  return 'the system refused the write';
}

/**
 * Saves a design system export where the person picks. Main asks the controller for the files
 * itself, so the page never supplies a byte or a path.
 *
 * One file goes through the save dialog, which has already asked before it replaces a file.
 * Several go into a folder the person picks, as new files only: each is created with O_EXCL and
 * O_NOFOLLOW, each folder on the way is made one level at a time and checked to be a real folder,
 * and two names that differ only in case are refused first, since a case-blind disk would keep one
 * of them. A failed write removes what this save created, so a set is saved whole or not at all.
 */
export async function saveDesignExport(
  deps: DesignExportDeps,
  input: unknown,
): Promise<'cancelled' | DesignExportSaved> {
  const payload = ExportDesignSystemPayloadSchema.safeParse(input);
  if (!payload.success) throw new Error('Choose a project and a format to export.');
  const result = await deps.read(payload.data);
  if (
    (result.outcome !== 'applied' && result.outcome !== 'already-applied') ||
    result.data?.kind !== 'design-system-export'
  )
    throw new Error(result.next ?? 'The export could not be written.');
  const { kind: _kind, ...rest } = result.data;
  const parsed = DesignSystemExportSchema.safeParse(rest);
  if (
    !parsed.success ||
    parsed.data.projectId !== payload.data.projectId ||
    parsed.data.format !== payload.data.format
  )
    throw new Error('The controller answered with another export. Nothing was saved.');
  const answer = parsed.data;

  // A case-blind disk, the macOS default, keeps one of two names that fold to the same text, and
  // a file cannot share its name with a folder another file needs.
  const files = new Map<string, string>();
  const folders = new Map<string, string>();
  for (const file of answer.files) {
    const key = file.path.toLowerCase().normalize('NFC');
    const same = files.get(key);
    if (same)
      throw new Error(
        same === file.path
          ? `Nothing was saved. The export holds ${file.path} twice.`
          : `Nothing was saved. ${same} and ${file.path} would land on the same name on a disk that ignores case.`,
      );
    const needs = folders.get(key);
    if (needs)
      throw new Error(
        `Nothing was saved. ${file.path} is a file, and ${needs} needs a folder with that name.`,
      );
    files.set(key, file.path);
    for (let folder = dirname(key); folder !== '.'; folder = dirname(folder)) {
      const taken = files.get(folder);
      if (taken)
        throw new Error(
          `Nothing was saved. ${taken} is a file, and ${file.path} needs a folder with that name.`,
        );
      folders.set(folder, file.path);
    }
  }

  const [only] = answer.files;
  if (answer.files.length === 1 && only) {
    const choice = await deps.choose({
      title: 'Save the export',
      defaultPath: basename(only.path),
    });
    if (choice.canceled || !choice.filePath) return 'cancelled';
    const name = basename(choice.filePath);
    try {
      saveTextFile(choice.filePath, only.text);
    } catch (failure) {
      throw new Error(`Nothing was saved. ${name} could not be written: ${reason(failure)}.`);
    }
    return { files: 1, place: name, version: answer.version };
  }

  const choice = await deps.folder({
    title: `Choose a folder for the ${answer.files.length} files`,
  });
  const root = choice.filePaths[0];
  if (choice.canceled || !root) return 'cancelled';
  const createdFiles: string[] = [];
  const createdFolders: string[] = [];
  let current = basename(root);
  try {
    // The folder the person picked may itself be a link. Every path below starts at what it
    // resolves to, so the checks and the writes all name the same place.
    const real = realpathSync(root);
    const inPlace = (relativeFolder: string) =>
      realpathSync(join(real, relativeFolder)) === join(real, relativeFolder);
    for (const file of answer.files) {
      current = file.path;
      const parts = file.path.split('/');
      let folder = '.';
      for (const part of parts.slice(0, -1)) {
        folder = folder === '.' ? part : `${folder}/${part}`;
        const at = join(real, folder);
        try {
          mkdirSync(at);
          createdFolders.push(at);
        } catch (failure) {
          if ((failure as NodeJS.ErrnoException).code !== 'EEXIST') throw failure;
        }
        const found = lstatSync(at);
        if (!found.isDirectory() || !inPlace(folder))
          throw new Refused(`${folder} in that folder is a link or a file`);
      }
      const target = join(real, file.path);
      const handle = openSyncNoFollow(
        target,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      try {
        // shortcut: Node has no openat, so a folder on the way that is swapped for a link while
        // the file opens is not prevented. The save checks that the file it opened is the one at
        // its place in the folder before a byte is written, and refuses when it is not, which can
        // leave an empty file where the link pointed. Upgrade: open each file relative to a held
        // directory handle once Node offers one.
        const opened = fstatSync(handle);
        const placed = lstatSync(target, { throwIfNoEntry: false });
        if (
          !placed ||
          placed.dev !== opened.dev ||
          placed.ino !== opened.ino ||
          !inPlace(dirname(file.path))
        )
          throw new Refused('a folder on its way changed into a link while it was written');
        createdFiles.push(target);
        writeFileSync(handle, file.text);
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
    }
    for (const folder of new Set(createdFiles.map((file) => dirname(file)))) syncDirectory(folder);
  } catch (failure) {
    for (const file of createdFiles.reverse())
      try {
        unlinkSync(file);
      } catch {}
    for (const folder of createdFolders.reverse())
      try {
        rmdirSync(folder);
      } catch {}
    throw new Error(`Nothing was saved. ${current} could not be written: ${reason(failure)}.`);
  }
  return { files: answer.files.length, place: basename(root), version: answer.version };
}
