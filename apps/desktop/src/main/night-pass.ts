import type {
  AwayRead,
  Command,
  CommandResult,
  NightPassRead,
  OpenNightPassPayload,
} from '@crewkite/contracts';

// The app's part of a night pass (Proposed ADR 0093), without Electron. The page chooses and this
// process asks the person, so nothing the page draws or a script clicks there opens one alone. It
// also keeps the open pass in memory, and gives it to the controller that takes over from one that
// died.

/** Asks the person outside the page. Resolves false when they say no. */
export type PassPrompt = (ask: {
  reason: string;
  message: string;
  detail: string;
}) => Promise<boolean>;

const list = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export class PassKeeper {
  private readonly prompt: PassPrompt;
  private readonly now: () => number;
  private kept: OpenNightPassPayload | null = null;

  constructor(prompt: PassPrompt, now: () => number = Date.now) {
    this.prompt = prompt;
    this.now = now;
  }

  /**
   * Has the person approve what the page asks for, in the controller's own words for each project
   * and loop. A name the controller does not know is refused before anyone is asked.
   */
  async approve(asked: OpenNightPassPayload, read: NightPassRead): Promise<void> {
    if (asked.again !== null) throw new Error('Only the app gives a night pass back.');
    const chosen = asked.projects.map((project) => {
      const choice = read.choices.find((entry) => entry.projectId === project.projectId);
      const loops = project.loops.map(
        ({ recipeId, versionHash }) =>
          choice?.loops.find(
            (loop) => loop.recipeId === recipeId && loop.versionHash === versionHash,
          )?.name,
      );
      if (!choice || choice.held || choice.rules !== project.rules || loops.includes(undefined))
        throw new Error(
          'The projects or loops of this pass changed. Look at them, then try again.',
        );
      return { ...choice, loops, takeBack: project.takeBack };
    });
    const until = clock(asked.until);
    const deploys = chosen.filter(({ level }) => level === 'deploy');
    const does = deploys.length ? 'merge and deploy' : 'merge';
    const where = [
      ['merge', chosen.filter(({ level }) => level !== 'deploy')] as const,
      ['merge and deploy', deploys] as const,
    ].flatMap(([may, some]) =>
      some.length ? [`${may} in ${list(some.map(({ name }) => name))}`] : [],
    );
    const sure = await this.prompt({
      // macOS puts "CrewKite is trying to" in front of it.
      reason: `let every change that keeps your rules ${where.join(', and ')} until ${until}${chosen.some(({ takeBack }) => takeBack) ? ', and take back a merge that breaks its base' : ''}`,
      message: `Let changes ${does} until ${until}?`,
      detail: [
        ...chosen.map(
          ({ name, into, level, loops, takeBack }) =>
            `${name}: ${into}${level === 'deploy' ? ', then a deploy' : ''}. ${loops.length ? `Loops: ${loops.join(', ')}. ` : ''}A merge that breaks it is ${takeBack ? 'taken back' : 'left for you'}.`,
        ),
        '',
        `This one approval covers every ${does.replace(' and ', ' and every ')} until then that your rules allow. Changes that pass review and checks can land without another click. A spot check or a hold waits for you.`,
      ].join('\n'),
    });
    if (!sure) throw new Error('No night pass is open, because it was not confirmed.');
  }

  /** Follows what the controller applied for the page: a pass that opened, or its end. */
  heard(command: Command, result: CommandResult) {
    if (command.command === 'SetAway' || command.command === 'CloseNightPass') this.kept = null;
    if (command.command !== 'OpenNightPass' || result.data?.kind !== 'night-pass') return;
    const { pass } = result.data;
    this.kept = pass && { until: pass.until, projects: pass.projects, again: pass.since };
  }

  /** Forgets the pass once its time away is over, however that ended. */
  seen({ active, record }: AwayRead) {
    if (!active || record?.since !== this.kept?.again) this.kept = null;
  }

  /** The pass to give to a controller that has just started, or null. */
  again(): OpenNightPassPayload | null {
    if (this.kept && this.now() >= Date.parse(this.kept.until)) this.kept = null;
    return this.kept;
  }
}
