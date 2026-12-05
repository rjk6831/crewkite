import { parseArgs } from 'node:util';
import { CLI_EXIT, type CommandResult } from '@crewkite/contracts';
import { crewkiteHome } from '../settings.ts';
import { applied, type ChatClient } from './client.ts';
import {
  type Connect,
  failure,
  type Io,
  jsonLine,
  projectIdArg,
  resultLine,
  terminalText,
  UsageError,
} from './scripting.ts';

// `crewkite project remove`. The controller removes the project and its records. The folder on disk
// is never touched, so nothing here reads or writes it.

export const projectRemoveHelp = `Usage: crewkite project remove <project-id> --confirm [--json] [--home path]

Removes the project from CrewKite: its threads with their scratch copies, recipes, results,
notes, design system and policy. The folder and its branches stay on disk. Without --confirm it
says what would go and changes nothing. Exit status: 0 done, 1 failed, 2 nothing was done.
`;

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

export async function runProjectRemove(args: string[], io: Io, connect: Connect): Promise<number> {
  let client: ChatClient | undefined;
  let json = args.includes('--json');
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        home: { type: 'string' },
        confirm: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    json = values.json === true;
    if (values.help) {
      await io.out(projectRemoveHelp);
      return 0;
    }
    const [first, ...extra] = positionals;
    if (extra.length > 0) throw new UsageError('Give one project ID.');
    const projectId = projectIdArg(first);
    client = await connect(crewkiteHome(values.home));
    const report = async (command: string, result: CommandResult, done: string) => {
      if (json) await io.out(jsonLine(resultLine(command, result, null)));
      if (!applied(result)) {
        if (!json) io.err(`${result.next ?? result.reason ?? 'The controller refused.'}\n`);
        return CLI_EXIT.notDone;
      }
      if (!json && done) await io.out(`${terminalText(done)}\n`);
      return 0;
    };
    if (!values.confirm) {
      const read = await client.send('ReadProjectRemoval', { projectId });
      if (!applied(read) || read.data?.kind !== 'project-removal')
        return await report('ReadProjectRemoval', read, '');
      const what = read.data;
      const runs = what.runTasks
        ? ` ${counted(what.runTasks, 'task holds', 'tasks hold')} records of runs from before chat, so the removal will refuse.`
        : '';
      throw new UsageError(
        terminalText(
          `This deletes ${counted(what.threads, 'thread and its scratch copy', 'threads and their scratch copies')}, ${counted(what.recipes, 'recipe', 'recipes')}, ${counted(what.results, 'result', 'results')} and ${counted(what.notes, 'note', 'notes')}. The folder ${what.path ?? 'of the project'} stays on disk, untouched.${runs} Run it again with --confirm to remove the project.`,
        ),
      );
    }
    const result = await client.send('RemoveProject', { projectId, confirm: 'explicit' });
    return await report(
      'RemoveProject',
      result,
      [`Removed ${projectId}. Its folder stays on disk.`, result.next].filter(Boolean).join(' '),
    );
  } catch (error) {
    return failure(error, io, json);
  } finally {
    client?.transport.close();
  }
}
