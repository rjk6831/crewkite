import { basename } from 'node:path';
import { exportResults, type ResultsPageRequest, resultsFileText } from '@crewkite/client';
import { replaceFile } from '@crewkite/client/node';
import { type CommandResult, ReadResultsPayloadSchema } from '@crewkite/contracts';
import type { ExportDeps } from './export.ts';

export type ResultsSaveDeps = {
  send(request: ResultsPageRequest): Promise<CommandResult>;
  choose: ExportDeps['choose'];
  now(): Date;
};

/**
 * The Results view's Export JSON. The text and the write are the ones `crewkite results --export`
 * uses, whole or not at all and never through a link.
 */
export async function saveResultsFile(
  deps: ResultsSaveDeps,
  projectId: unknown,
): Promise<'cancelled' | { records: number; file: string }> {
  const payload = ReadResultsPayloadSchema.safeParse({ projectId });
  if (!payload.success) throw new Error('Choose a project to export.');
  const results = await exportResults(deps.send, payload.data, deps.now);
  const choice = await deps.choose({
    title: 'Export results',
    defaultPath: 'crewkite-results.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (choice.canceled || !choice.filePath) return 'cancelled';
  try {
    replaceFile(choice.filePath, resultsFileText(results));
  } catch {
    throw new Error('The file could not be written there. Choose another place.');
  }
  return { records: results.records.length, file: basename(choice.filePath) };
}
