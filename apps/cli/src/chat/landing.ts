import { parseArgs } from 'node:util';
import {
  CLI_EXIT,
  type CommandResult,
  LANDING_DEPENDENCIES,
  LANDING_GATES,
  LANDING_LEVELS,
  type LandingGate,
  LandingIdSchema,
  type LandingRead,
  LandingReadSchema,
  LandingRecordCheckSchema,
  organizationLines,
} from '@crewkite/contracts';
import {
  draftOf,
  FACT_LABELS,
  GATE_LABELS,
  type LandingDraft,
  LIMITS,
  levelLabel,
  outcomeLine,
  pausedLine,
  policyOf,
  recordNote,
  repositoryName,
  spotCheckWords,
  stateLabel,
} from '../../../desktop/src/renderer/landing/model.ts';
import { crewkiteHome } from '../settings.ts';
import { applied, type ChatClient } from './client.ts';
import { table, timeWords } from './recipes.ts';
import {
  type Connect,
  failure,
  type Io,
  jsonLine,
  projectIdArg,
  resultLine,
  terminalText,
  threadIdArg,
  UsageError,
} from './scripting.ts';

// `crewkite landing`: how far finished changes go with no person in between, set per project. The
// controller holds the rules and decides, so this file reads options and prints its answers.

export const landingHelp = `Usage: crewkite landing <command>

  landing show <project-id>                 The project's rules, any pause and its last landings
  landing set <project-id> [rules]          Change the rules named. The others keep their value
  landing pause <project-id|all>            Stop what runs, and land nothing until you resume
  landing resume <project-id|all>
  landing start <task-id>                   Land a thread's finished change now
  landing stop <task-id>                    Stop a thread's landing and keep the thread out
  landing log <project-id> [task-id]        Every recorded step of the last landings
  landing check <project-id>                Whether the record is still what CrewKite wrote
  landing undo <landing-id> --confirm       Open a pull request that reverts a merged landing

Rules for set:
  --level off|branch|pull-request|merge|deploy
  --base branch  --remote name  --workflow file.yml
  --allow path   Where changes may land. Repeat it, or use none for any path
  --hold path    Paths that wait for you. Repeat it, or use none
  --check cmd    A command that must pass. Repeat it, or use none
  --site name    A site the checks may reach from their sandbox. Repeat it, or use none
  --reviewer other-family|any  --tests hold|allow  --dependencies hold|known|allow
  --scheduled on|off
  --scanner path The project's program that looks for passwords and keys. It runs as you, outside
                 the sandbox. none says it has none, and then changes wait at their pull request
  --push-hook path  --merge-hook path  --deploy-hook path
                 A program of yours that can stop a change there. It runs as you, outside the
                 sandbox. none removes it
  --repairs n  --minutes n  --per-day n  --files n  --lines n  --usage-left percent
  --spot-check n One change in n waits for you although every gate let it through. 0 for none

merge and deploy take a scanner, a review by another provider (other-family) and 2 repairs at most.

merge and deploy can put changes on your base branch with no person reading them. A script could run
this command, so those two levels are switched on, loosened, started and resumed in the CrewKite
window. They count until CrewKite closes, and it asks again after each start. Reading, stopping,
pausing and tighter rules work here at every level. Looser rules below merge wait until no turn
and no check runs.

A settings file such as JSON lands once --allow names its kind, as --allow 'src/locales/*.json'
does. Add --allow '**' to keep every other path.

Every command takes --json and --home path. Exit status: 0 done, 1 failed, 2 nothing was done.
`;

const ACTIONS = ['show', 'set', 'pause', 'resume', 'start', 'stop', 'log', 'check', 'undo'];
const LIMIT_OPTIONS = {
  repairs: 'repairs',
  minutes: 'minutes',
  'per-day': 'perDay',
  files: 'files',
  lines: 'lines',
  'usage-left': 'usageLeft',
  'spot-check': 'spotCheck',
} as const;

const listText = (values: readonly string[], none: string) =>
  values.length ? values.join(', ') : none;

/** The rules and what came of them, as `landing show` prints them. */
export function landingText(read: LandingRead): string {
  const { policy } = read;
  const rows: string[][] = [
    ['Level', `${policy.level}: ${levelLabel(policy.level)}`],
    [
      'Base',
      `${policy.base} on ${policy.remote}${policy.repository ? ` (${repositoryName(policy.repository)})` : ''}`,
    ],
    ...(policy.workflow ? [['Workflow', policy.workflow]] : []),
    ['May land', listText(policy.allow, 'any path the fixed rules do not hold')],
    ['Held paths', listText(policy.hold, 'none of your own')],
    ['Checks', listText(policy.checks, "the thread's own")],
    ['Check sites', listText(policy.sites, 'none')],
    [
      'Review',
      policy.reviewer === 'other-family'
        ? 'by a provider that wrote none of the change'
        : 'by any provider',
    ],
    ['Changed tests', policy.tests === 'hold' ? 'held' : 'may land'],
    [
      'Dependencies',
      { hold: 'held', known: 'may land if GitHub knows no hole', allow: 'may land' }[
        policy.dependencies
      ],
    ],
    ['Scheduled runs', policy.scheduled ? 'may land' : 'do not land'],
    ['Scanner', policy.scanner?.path ?? 'none, so changes wait at their pull request'],
    ...LANDING_GATES.flatMap((gate) => {
      const hook = policy.hooks[gate];
      return hook ? [[GATE_LABELS[gate], hook.path]] : [];
    }),
    ...LIMITS.map(({ id, label }) =>
      id === 'spotCheck'
        ? ['Spot check', spotCheckWords(policy.limits.spotCheck)]
        : [label, policy.limits[id].toLocaleString('en-US')],
    ),
  ];
  const { organization } = read;
  const theirs = organization?.rules ? organizationLines(organization.rules) : [];
  const labels = [...rows.map(([name = '']) => name), ...theirs.map(({ label }) => label)];
  const width = Math.max(...labels.map((label) => label.length));
  const lines = rows.map(([name = '', value]) => `${name.padEnd(width)}  ${value}`);
  if (organization?.problem) lines.unshift(organization.problem);
  if (organization?.rules)
    lines.push(
      '',
      `${organization.rules.organization} sets rules on this computer. Yours can be tighter and never looser.`,
      ...theirs.map(({ label, says }) => `${label.padEnd(width)}  ${says}`),
      ...(read.logWaits ? [read.logWaits] : []),
    );
  const paused = pausedLine(read);
  if (paused) lines.unshift(paused);
  if (read.unconfirmed) lines.unshift(read.unconfirmed);
  if (read.remoteMoved) lines.unshift(read.remoteMoved);
  if (read.landings.length)
    lines.push(
      '',
      table(
        ['LANDING', 'STATE', 'THREAD', 'UPDATED', 'RESULT'],
        read.landings.map(({ landing }) => [
          landing.id,
          stateLabel(landing.state),
          landing.title,
          timeWords(landing.updatedAt),
          outcomeLine(landing),
        ]),
      ),
    );
  else if (policy.level !== 'off') lines.push('', 'Nothing landed yet.');
  return terminalText(lines.join('\n'));
}

/** Each landing's record, oldest line first. */
export function landingLog(read: LandingRead): string {
  if (!read.landings.length) return 'No landings.';
  return terminalText(
    read.landings
      .toReversed()
      .map(({ landing, events }) =>
        [
          `${landing.id}  ${landing.title}`,
          ...events.flatMap(({ at, text, facts = [] }) => [
            `  ${timeWords(at)}  ${text}`,
            ...facts.map(({ name, value }) => `    ${FACT_LABELS[name]}: ${value}`),
          ]),
          ...landing.findings.map(({ path, detail }) => `  - ${path ? `${path}: ` : ''}${detail}`),
        ].join('\n'),
      )
      .join('\n\n'),
  );
}

export async function runLandingCommand(args: string[], io: Io, connect: Connect): Promise<number> {
  let client: ChatClient | undefined;
  let json = args.includes('--json');
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        home: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        confirm: { type: 'boolean' },
        level: { type: 'string' },
        base: { type: 'string' },
        remote: { type: 'string' },
        workflow: { type: 'string' },
        allow: { type: 'string', multiple: true },
        hold: { type: 'string', multiple: true },
        check: { type: 'string', multiple: true },
        site: { type: 'string', multiple: true },
        reviewer: { type: 'string' },
        tests: { type: 'string' },
        dependencies: { type: 'string' },
        scheduled: { type: 'string' },
        scanner: { type: 'string' },
        'push-hook': { type: 'string' },
        'merge-hook': { type: 'string' },
        'deploy-hook': { type: 'string' },
        repairs: { type: 'string' },
        minutes: { type: 'string' },
        'per-day': { type: 'string' },
        files: { type: 'string' },
        lines: { type: 'string' },
        'usage-left': { type: 'string' },
        'spot-check': { type: 'string' },
      },
    });
    json = values.json === true;
    const [action, target, second, ...extra] = positionals;
    if (values.help || !action) {
      await io.out(landingHelp);
      return 0;
    }
    if (!ACTIONS.includes(action)) throw new UsageError(`Unknown landing command: ${action}.`);
    if (extra.length > 0 || (second !== undefined && action !== 'log'))
      throw new UsageError('That is one name too many. Use --help.');
    const rules = Object.keys(values).filter(
      (name) => !['json', 'home', 'help', 'confirm'].includes(name),
    );
    if (rules.length && action !== 'set') throw new UsageError('Rules go with landing set.');
    const every = target === 'all' && (action === 'pause' || action === 'resume');
    const projectId = ['show', 'set', 'pause', 'resume', 'log', 'check'].includes(action)
      ? every
        ? null
        : projectIdArg(target)
      : null;
    const taskId =
      action === 'start' || action === 'stop'
        ? threadIdArg(target)
        : second === undefined
          ? null
          : threadIdArg(second);
    if (action === 'undo') {
      if (!LandingIdSchema.safeParse(target).success)
        throw new UsageError('Give the landing ID that landing show lists. It starts with lnd_.');
      if (!values.confirm)
        throw new UsageError(
          'This pushes a branch that reverts the merge and opens a pull request for it. It merges nothing. Run it again with --confirm.',
        );
    }
    if (action === 'set' && !rules.length) throw new UsageError('Name a rule to change.');

    client = await connect(crewkiteHome(values.home));
    const send = client.send;
    // A refusal prints the controller's sentence and means nothing was done.
    const report = async (command: string, result: CommandResult, words: () => string) => {
      if (json) await io.out(jsonLine(resultLine(command, result, taskId)));
      if (!applied(result)) {
        if (!json) io.err(`${result.next ?? result.reason ?? 'The controller refused.'}\n`);
        return CLI_EXIT.notDone;
      }
      if (!json) await io.out(`${words()}\n`);
      return 0;
    };
    const dataOf = (result: CommandResult) => {
      const { kind: _kind, ...rest } = (result.data ?? {}) as Record<string, unknown>;
      return rest;
    };
    const parse = (result: CommandResult) => LandingReadSchema.parse(dataOf(result));
    switch (action) {
      case 'show':
      case 'log': {
        const result = await send('ReadLanding', { projectId, ...(taskId ? { taskId } : {}) });
        return await report('ReadLanding', result, () =>
          action === 'show' ? landingText(parse(result)) : landingLog(parse(result)),
        );
      }
      case 'set': {
        const before = await send('ReadLanding', { projectId });
        if (!applied(before)) return await report('ReadLanding', before, () => '');
        const { policy } = changed(draftOf(parse(before).policy), values);
        const result = await send('SetLandingPolicy', { projectId, policy });
        return await report(
          'SetLandingPolicy',
          result,
          () => `Saved.\n${landingText(parse(result))}`,
        );
      }
      case 'check': {
        const result = await send('ReadLandingRecord', { projectId });
        if (!applied(result)) return await report('ReadLandingRecord', result, () => '');
        const check = LandingRecordCheckSchema.parse(dataOf(result));
        const { text, failed } = recordNote(check);
        const newest = check.newest ? `\nNewest line: ${check.newest}` : '';
        const code = await report('ReadLandingRecord', result, () =>
          terminalText(`${text}${newest}`),
        );
        return failed ? CLI_EXIT.failed : code;
      }
      case 'pause':
        return await report('PauseLanding', await send('PauseLanding', { projectId }), () =>
          every ? 'Landing is paused in every project.' : 'Landing is paused in this project.',
        );
      case 'resume':
        return await report('ResumeLanding', await send('ResumeLanding', { projectId }), () =>
          every
            ? 'Landing goes on in every project with no pause of its own.'
            : 'Landing goes on in this project, unless every project is paused.',
        );
      case 'start':
        return await report(
          'StartLanding',
          await send('StartLanding', { taskId }),
          () => 'Started. Watch it with crewkite landing log <project-id> <task-id>.',
        );
      case 'stop':
        return await report(
          'StopLanding',
          await send('StopLanding', { taskId }),
          () => 'Stopped. This thread stays out of landing until you start it again.',
        );
      default: {
        const result = await send('UndoLanding', { landingId: target, confirm: 'explicit' });
        return await report('UndoLanding', result, () => {
          const url = parse(result).landings.find(({ landing }) => landing.id === target)?.landing
            .undo?.url;
          return `Opened ${url ?? 'the pull request'}. It merges when a person merges it.`;
        });
      }
    }
  } catch (error) {
    return failure(error, io, json);
  } finally {
    client?.transport.close();
  }
}

type Rules = Partial<Record<string, string | boolean | string[]>>;

/** The rules on the command line over the saved ones. Each list given replaces the whole list. */
function changed(draft: LandingDraft, values: Rules) {
  const choice = <Value extends string>(name: string, options: readonly Value[], now: Value) => {
    const value = values[name];
    if (value === undefined) return now;
    if (!options.includes(value as Value))
      throw new UsageError(`--${name} is one of ${options.join(', ')}.`);
    return value as Value;
  };
  const text = (name: string, now: string) => (values[name] as string | undefined) ?? now;
  const list = (name: string, now: string) => {
    const given = values[name] as string[] | undefined;
    if (!given) return now;
    return given.length === 1 && given[0] === 'none' ? '' : given.join('\n');
  };
  const limits = { ...draft.limits };
  for (const [name, field] of Object.entries(LIMIT_OPTIONS))
    limits[field] = text(name, limits[field]);
  const program = (name: string, now: string) => {
    const path = text(name, now);
    return path === 'none' ? '' : path;
  };
  const hook = (gate: LandingGate) => program(`${gate}-hook`, draft.hooks[gate]);
  const read = policyOf({
    ...draft,
    hooks: { push: hook('push'), merge: hook('merge'), deploy: hook('deploy') },
    scanner: program('scanner', draft.scanner),
    level: choice('level', LANDING_LEVELS, draft.level),
    base: text('base', draft.base),
    remote: text('remote', draft.remote),
    workflow: text('workflow', draft.workflow),
    allow: list('allow', draft.allow),
    hold: list('hold', draft.hold),
    checks: list('check', draft.checks),
    sites: list('site', draft.sites),
    reviewer: choice('reviewer', ['other-family', 'any'], draft.reviewer),
    tests: choice('tests', ['hold', 'allow'], draft.tests),
    dependencies: choice('dependencies', LANDING_DEPENDENCIES, draft.dependencies),
    scheduled: choice('scheduled', ['on', 'off'], draft.scheduled ? 'on' : 'off') === 'on',
    limits,
  });
  if ('problem' in read) throw new UsageError(read.problem);
  return read;
}
