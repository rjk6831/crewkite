import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blobToFile, type PlannedFile, readPlannedBlobs, scratchPlan } from '../host/source.ts';
import { copyScratch, ScratchNoRoom } from './scratch-copy.ts';

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();

const GIGABYTE = 1024 * 1024 * 1024;
const fail = (code: string) => Object.assign(new Error(`${code}: write failed`), { code });

test('a copy that stops part way leaves no folder, and a full disk or a missing blob says what to do', () => {
  const root = mkdtempSync(join(tmpdir(), 'scratch-fail-'));
  const out = mkdtempSync(join(tmpdir(), 'scratch-fail-out-'));
  try {
    git(root, 'init', '-q');
    mkdirSync(join(root, 'src'));
    for (const name of ['a', 'b', 'c', 'd']) writeFileSync(join(root, 'src', name), `${name}\n`);
    // Past the run size below, so the copy streams this one from git.
    writeFileSync(join(root, 'large.txt'), 'x'.repeat(8192));
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'fixture');
    const base = git(root, 'rev-parse', 'HEAD');
    const plan = scratchPlan(root, base);
    const oid = (path: string) =>
      (plan.files.find((file) => file.path === path) as PlannedFile).oid;
    // A fresh commit keeps loose objects, so removing one file is a blob the store lost.
    const drop = (path: string) => () => {
      const at = join(root, '.git/objects', oid(path).slice(0, 2), oid(path).slice(2));
      rmSync(at);
      // The checkout still holds the bytes, so the next row gets the object back.
      return () => git(root, 'hash-object', '-w', path);
    };
    let free = 10 * GIGABYTE;
    const rows: {
      name: string;
      write?: (target: string, bytes: Buffer) => void;
      stream?: () => void;
      before?: () => () => void;
      expected: RegExp;
      room: boolean;
    }[] = [
      {
        name: 'ENOSPC on the third written file',
        write: (() => {
          let writes = 0;
          return (target: string, bytes: Buffer) => {
            if (++writes === 3) {
              free = 0;
              throw fail('ENOSPC');
            }
            writeFileSync(target, bytes, { flag: 'wx' });
          };
        })(),
        expected:
          /^The scratch copy of fixture needs about .* Free some space and send the message again\.$/,
        room: true,
      },
      {
        name: 'EDQUOT on the first written file',
        write: () => {
          free = 0;
          throw fail('EDQUOT');
        },
        expected: /^The scratch copy of fixture needs about /,
        room: true,
      },
      {
        // git fails with its own message when the disk fills under it.
        name: 'a streamed file that fails once the disk is full',
        stream: () => {
          free = 0;
          throw new Error('git: write failure');
        },
        expected: /and the disk has 0\.0 GB\./,
        room: true,
      },
      {
        // With room to spare, git's own failure is the cause and stays as it is.
        name: 'a streamed file that fails with room to spare',
        stream: () => {
          throw new Error('git: bad object');
        },
        expected: /^git: bad object$/,
        room: false,
      },
      {
        name: 'a missing blob read in a run',
        before: drop('src/c'),
        expected: /^A committed blob is unavailable locally\. Fetch it outside this workspace/,
        room: false,
      },
      {
        name: 'a missing blob streamed from git',
        before: drop('large.txt'),
        expected: /^A committed blob is unavailable locally\. Fetch it outside this workspace/,
        room: false,
      },
    ];
    for (const [index, row] of rows.entries()) {
      free = 10 * GIGABYTE;
      const restore = row.before?.();
      const target = join(out, String(index));
      const caught = (() => {
        try {
          copyScratch(target, plan.files, plan.links, {
            name: 'fixture',
            chunkBytes: 4096,
            free: () => free,
            read: (files) => readPlannedBlobs(root, files as PlannedFile[]),
            stream: (file, to) => {
              row.stream?.();
              blobToFile(root, (file as PlannedFile).oid, to);
            },
            ...(row.write ? { write: row.write } : {}),
          });
        } catch (error) {
          return error as Error;
        }
        assert.fail(`${row.name}: the copy finished`);
      })();
      assert.equal(caught instanceof ScratchNoRoom, row.room, row.name);
      assert.match(caught.message, row.expected, row.name);
      if (row.room) {
        // The partial copy is gone, so the sentence asks for the whole copy, and a disk that is
        // really full has less than that.
        const [, needed, available] = /needs about ([\d.]+) GB .* disk has ([\d.]+) GB/.exec(
          caught.message,
        ) as RegExpExecArray;
        assert.ok(Number(needed) >= Number(available), `${row.name}: ${caught.message}`);
      }
      // Nothing a turn could mistake for a finished copy stays behind.
      assert.equal(existsSync(target), false, row.name);
      restore?.();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
