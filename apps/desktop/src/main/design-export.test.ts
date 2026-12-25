import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CommandResult } from '@crewkite/contracts';
import { setMode } from '@crewkite/testkit/program';
import { saveDesignExport } from './design-export.ts';

const PROJECT = 'prj_0000000000000000000000000A';

/** Every path under a folder, files and folders, sorted. */
function tree(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' }).sort();
}

// Claim: a design export saved as several files writes them all as new files or writes nothing.
// A file or link already at a path, a link in place of a folder, two names a case-blind disk
// would fold together, and a write that fails part way each refuse with one plain line that names
// the file, and the folder is left exactly as it was found.
test('a design export saves every file new or none, and refuses a file, a link or a case clash in the way', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'crewkite-design-export-'));
  t.after(() => {
    try {
      setMode(join(base, 'failed', 'res'), 0o700);
    } catch {}
    rmSync(base, { recursive: true, force: true });
  });
  const outside = join(base, 'outside');
  mkdirSync(outside);
  const rows: {
    name: string;
    files: string[];
    prepare?: (folder: string) => void;
    refused?: string;
  }[] = [
    {
      name: 'saved',
      files: ['design.tokens.json', 'res/values/colors.xml'],
    },
    {
      name: 'existing',
      files: ['a.json', 'b.json'],
      prepare: (folder) => writeFileSync(join(folder, 'b.json'), 'mine'),
      refused:
        'Nothing was saved. b.json could not be written: a file or link with that name is already there.',
    },
    {
      name: 'link',
      files: ['a.json', 'tokens/x.json'],
      prepare: (folder) => symlinkSync(outside, join(folder, 'tokens')),
      refused:
        'Nothing was saved. tokens/x.json could not be written: tokens in that folder is a link or a file.',
    },
    {
      name: 'case',
      files: ['brand-Acme.json', 'brand-acme.json'],
      refused:
        'Nothing was saved. brand-Acme.json and brand-acme.json would land on the same name on a disk that ignores case.',
    },
    {
      name: 'file-folder',
      files: ['a/b.json', 'a'],
      refused: 'Nothing was saved. a is a file, and a/b.json needs a folder with that name.',
    },
    {
      // The folders made for the first file go again when the second one is refused.
      name: 'made-folder',
      files: ['res/values/a.xml', 'b.json'],
      prepare: (folder) => writeFileSync(join(folder, 'b.json'), 'mine'),
      refused:
        'Nothing was saved. b.json could not be written: a file or link with that name is already there.',
    },
    {
      name: 'failed',
      files: ['a.json', 'res/values/colors.xml'],
      prepare: (folder) => {
        mkdirSync(join(folder, 'res'));
        setMode(join(folder, 'res'), 0o500);
      },
      refused:
        'Nothing was saved. res/values/colors.xml could not be written: the folder does not allow writing.',
    },
  ];

  // An administrator, as on a build machine, writes through a folder that refuses everyone else.
  const writesAnyway = (folder: string) => {
    try {
      mkdirSync(join(folder, 'probe'));
    } catch {
      return false;
    }
    rmdirSync(join(folder, 'probe'));
    return true;
  };
  for (const row of rows) {
    const folder = join(base, row.name);
    mkdirSync(folder);
    row.prepare?.(folder);
    if (row.name === 'failed' && writesAnyway(join(folder, 'res'))) continue;
    const before = tree(folder);
    const answer = {
      outcome: 'applied',
      data: {
        kind: 'design-system-export',
        projectId: PROJECT,
        format: 'w3c-tokens',
        version: 3,
        files: row.files.map((path) => ({ path, text: `${path}\n` })),
      },
    } as unknown as CommandResult;
    const save = saveDesignExport(
      {
        read: async () => answer,
        choose: async () => ({ canceled: true }),
        folder: async () => ({ canceled: false, filePaths: [folder] }),
      },
      { projectId: PROJECT, format: 'w3c-tokens' },
    );
    if (!row.refused) {
      assert.deepEqual(await save, { files: 2, place: 'saved', version: 3 }, row.name);
      for (const path of row.files)
        assert.equal(readFileSync(join(folder, path), 'utf8'), `${path}\n`);
      continue;
    }
    await assert.rejects(save, { message: row.refused }, row.name);
    assert.deepEqual(tree(folder), before, row.name);
  }
  assert.deepEqual(readdirSync(outside), []);
});
