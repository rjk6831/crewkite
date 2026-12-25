import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ResultsPageRequest } from '@crewkite/client';
import { assertMode } from '@crewkite/client/path-mode';
import type { CommandResult } from '@crewkite/contracts';
import { saveResultsFile } from './results-save.ts';

const PROJECT = 'prj_0000000000000000000000000A';

// Claim: the Results view's Export JSON writes the file the command line writes, which is the
// file text `JSON.stringify(file, null, 2)` plus a newline, whole, with owner-only access, and a
// cancelled dialog or a refused page leaves no file behind.
test('the Results export writes the same bytes as crewkite results --export, and nothing when cancelled or refused', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'crewkite-results-save-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const page = (part: 'records' | 'runs', items: { id: string }[]): CommandResult =>
    ({
      outcome: 'applied',
      data: {
        kind: 'results-export',
        schema: 1,
        projectId: PROJECT,
        part,
        records: part === 'records' ? items : [],
        runs: part === 'runs' ? items : [],
        next: null,
      },
    }) as unknown as CommandResult;
  const asked: ResultsPageRequest[] = [];
  const send = async (request: ResultsPageRequest) => {
    asked.push(request);
    return request.part === 'records'
      ? page('records', [{ id: 'r2' }, { id: 'r1' }])
      : page('runs', []);
  };
  const now = () => new Date('2026-12-02T01:30:00.000Z');
  const target = join(directory, 'crewkite-results.json');

  const saved = await saveResultsFile(
    { send, now, choose: async () => ({ canceled: false, filePath: target }) },
    PROJECT,
  );
  assert.deepEqual(saved, { records: 2, file: 'crewkite-results.json' });
  // Every page of the project's records, then of its runs, and no recipe scope.
  assert.deepEqual(asked, [
    { projectId: PROJECT, part: 'records' },
    { projectId: PROJECT, part: 'runs' },
  ]);
  // The literal is the CLI's file: two-space indent, records in the order read, one newline.
  assert.equal(
    readFileSync(target, 'utf8'),
    `${JSON.stringify(
      {
        schema: 1,
        projectId: PROJECT,
        exportedAt: '2026-12-02T01:30:00.000Z',
        records: [{ id: 'r2' }, { id: 'r1' }],
        runs: [],
      },
      null,
      2,
    )}\n`,
  );
  assertMode(target, 0o600);

  const never = join(directory, 'never.json');
  assert.equal(
    await saveResultsFile(
      { send, now, choose: async () => ({ canceled: true, filePath: never }) },
      PROJECT,
    ),
    'cancelled',
  );
  await assert.rejects(
    saveResultsFile(
      {
        send: async () =>
          ({ outcome: 'blocked', next: 'Results are not available.' }) as CommandResult,
        now,
        choose: async () => ({ canceled: false, filePath: never }),
      },
      PROJECT,
    ),
    /Results are not available\./,
  );
  await assert.rejects(
    saveResultsFile({ send, now, choose: async () => ({ canceled: false }) }, 'not a project'),
    /Choose a project to export\./,
  );
  assert.deepEqual(readdirSync(directory), ['crewkite-results.json']);
});
