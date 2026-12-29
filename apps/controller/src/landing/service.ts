import { randomInt } from 'node:crypto';
import {
  type AcceptanceAttempt,
  type AwayChanges,
  type AwayRecord,
  type ChatCheck,
  type ChatFamily,
  type ChatLanding,
  type ChatModelSelection,
  type Command,
  type CommandResult,
  commandWords,
  familyName,
  type GitHubRepository,
  isAway,
  LANDING_GATES,
  type Landing,
  type LandingFact,
  type LandingFinding,
  type LandingGate,
  type LandingPause,
  type LandingPolicy,
  type LandingRead,
  type LandingRecordCheck,
  type LandingState,
  landingLoosens,
  landingReaches,
  MAX_AWAY_LINES,
  MAX_CARRY_ONS,
  MAX_LANDING_FINDINGS,
  MAX_LANDING_PATHS,
  MAX_PASS_DESTINATION,
  MAX_RECORD_PULLS,
  MERGING_REPAIRS,
  type NightPass,
  type NightPassChoice,
  type NightPassLoop,
  NO_AWAY_CHANGES,
  NO_LANDING_HOOKS,
  type OrganizationRead,
  overFixedRules,
  overOrganization,
  type Project,
  projectLabels,
  type RemoteEffect,
  type RemoteEffectRequest,
  RUNNING_LANDING,
  type Task,
  underOrganization,
  type WebhookEventKind,
} from '@crewkite/contracts';
import type { Away } from '../chat/away.ts';
import { describe as describeCheck } from '../chat/checks.ts';
import { openChatPullRequest, pushChatBranch } from '../chat/git.ts';
import {
  attemptRuns,
  type LandingFacts,
  type LandingStep,
  type LandingThreads,
} from '../chat/landing-port.ts';
import type { ChatService } from '../chat/service.ts';
import {
  type LandingConfirmer,
  landingMerge,
  type RemoteEffects,
  sameRepository,
} from '../github/effects.ts';
import { checkCommit, PolicyRefused, repositoryPolicy } from '../github/policy.ts';
import { commitIdentity, type GitIdentitySource } from '../host/publication.ts';
import { type Sandbox, sandboxFault } from '../host/sandbox.ts';
import { git } from '../host/source.ts';
import type { Schedule } from '../host/worker.ts';
import { checkCommandProblem } from '../recipes/checks.ts';
import type { Store } from '../store/index.ts';
import { changeDigest, readChange, sideText } from './change.ts';
import {
  checkedFacts,
  deployFacts,
  gateFacts,
  hookFacts,
  mergeFacts,
  pullFacts,
  scanFacts,
  startFacts,
  yesWords,
} from './evidence.ts';
import { began, type FileWait, firstHold, sharedFile, type Unfinished, waitLine } from './files.ts';
import { clean, heldLine } from './gate.ts';
import { LandingHooks, pinHook } from './hooks.ts';
import { judgePush } from './judge.ts';
import { assemblyLine, plainLine } from './line.ts';
import { LandingLog, type LandingLogDeps } from './log.ts';
import { NightPasses } from './night-pass.ts';
import { packageFiles, packageFindings } from './packages.ts';
import { LandingRecords, policyDigest, underPolicy } from './records.ts';
import {
  checksBrief,
  count,
  landedLine,
  landingBranch,
  landingSubject,
  namedLine,
  plainTitle,
  pullRequestText,
  recordLine,
  remoteBrief,
  reviewBrief,
  short,
} from './words.ts';

// Landing (ADR 0087) takes a finished change to a branch, a pull request, a merge or a deploy
// under a policy the person saved, with no person in between. This service decides every step from
// the controller's own records and from what GitHub answers. A model's words reach it only as a
// count of findings, which can hold a change and can never land one.
//
// One landing runs per thread. Each step reads its record again before it writes, so a stop, a
// pause or a changed policy ends it wherever it is, and `hold` is asked once more right before a
// write leaves this computer. A write that has left cannot be called back, so its landing stays
// until the answer is recorded. What it cannot tell apart from a problem is held for the person.
//
// The checks and the models run as the person, with the controller's token in reach. So a command
// that lets more through waits until none of them runs, and one that lets changes merge has to
// come through the app's window (packages/client/src/controller-window.ts).

/** The most files a hook is told by name. It has the count of all of them. */
const HOOK_FILES = 500;
/** How many pull requests one check of the record reads at a time. */
const PULLS_AT_ONCE = 5;

type Payload<C extends Command['command']> = Extract<Command, { command: C }>['payload'];
export type LandingCommand = Extract<
  Command,
  {
    command:
      | 'ReadLanding'
      | 'ReadAssemblyLine'
      | 'SetLandingPolicy'
      | 'StartLanding'
      | 'StopLanding'
      | 'PauseLanding'
      | 'ResumeLanding'
      | 'OpenNightPass'
      | 'CloseNightPass'
      | 'ReadNightPass';
  }
>;

/** The landing commands that change something. Each checks its own project or thread. */
export const landingMutations: readonly string[] = [
  'SetLandingPolicy',
  'StartLanding',
  'StopLanding',
  'PauseLanding',
  'ResumeLanding',
  'OpenNightPass',
  'CloseNightPass',
];

/** How often a landing that waits on the thread looks again, on top of the endings it hears. */
const THREAD_POLL_MS = 15_000;
/** How often a landing that waits on GitHub reads it. */
const GITHUB_POLL_MS = 30_000;
/** GitHub starts a commit's checks a little after the merge. Before this, none means not yet. */
const SETTLE_MS = 90_000;
/** How long a deploy waits for the first check on the merge before it says there is none. */
const NO_CHECK_MS = 5 * 60_000;
/** How often a landing that only waits for its turn looks again. The one ahead wakes it earlier. */
const LINE_POLL_MS = 5 * 60_000;
/** A timer this late means the computer slept. */
const SLEPT_MS = 60_000;
/** Reads in a row that fail before a landing stops waiting for GitHub to answer. */
const UNREAD_LIMIT = 5;
/** GitHub can say blocked for a moment after its checks turn green. This many in a row is an answer. */
const BLOCKED_LIMIT = 3;
/** How much of what broke the way back repeats in each line, so the rest of the line fits. */
const WHY_MAX = 140;
/** Changes in a row that did not pass before the project stops. */
const STREAK = 3;
/** Times one landing takes a moved base in. Others push that often, since landings take turns. */
const UPDATE_LIMIT = 10;

const blocked = (reason: string, next: string): CommandResult => ({
  outcome: 'blocked',
  reason,
  next,
});
const PAUSED: Record<LandingPause['by'], string> = {
  person: 'Landing is paused.',
  landing: 'Landing is paused after a problem.',
};
/** The steps past the last gate. A change that finishes during one of them is the next landing's. */
const SENT_STEPS: readonly Landing['step'][] = [
  'push',
  'open',
  'checks',
  'merge',
  'after',
  'deploy',
  'back',
];
const noSandbox = (problem: string) =>
  `The checks run in a sandbox, and it does not hold here. ${problem}`;
const STOPPED_HERE = 'Landing is paused in this project until you resume it.';
const WROTE = 'You wrote in the thread. The next finished change starts a new landing.';
const CHANGED_POLICY = 'The landing rules changed while this ran.';
const UNCONFIRMED =
  'Nothing lands here until you save these rules in the CrewKite window, under Settings > Project > Landing. One approval then covers every merge inside them, until CrewKite quits or they change outside the window.';
const PASS_OVER = 'The night pass is over.';
const WINDOW_ONLY = blocked(
  'landing-window-only',
  'Changes may merge here with no person reading them, so this is done in the CrewKite window. A script can send the same command from a terminal. If this is the window, quit CrewKite, open it again and repeat this.',
);

export type LandingServiceDeps = {
  store: Store;
  /** CrewKite's own folder. */
  home: string;
  threads: () => LandingThreads &
    Pick<ChatService, 'showLanding' | 'landingLine' | 'landingHost' | 'landingRoom'> & {
      landingAccept: ChatService['landingAccept'];
      cancelAcceptance: ChatService['cancelAcceptance'];
    };
  effects: () => RemoteEffects;
  identity: () => GitIdentitySource | undefined;
  projectPath: (projectId: string) => string | undefined;
  now: () => string;
  /** The end of a new ID, in time order. */
  id: () => string;
  /** Whether a worker of a run outside the threads is alive. */
  workers: () => boolean;
  /** Holds the checks of every project where changes land. */
  sandbox: Sandbox;
  /** The rules of an organization on this computer, or null. */
  organization: () => OrganizationRead | null;
  /** What posts the record to the organization's log, and the timer it tries again on. */
  log: Pick<LandingLogDeps, 'fetch' | 'schedule'>;
  /** The last time the person was away, which a night pass belongs to. */
  away: Pick<Away, 'record' | 'passOpened'>;
  schedule: Schedule;
  /** True once in so many times, by chance. A test names the outcome. */
  draw?: (oneIn: number) => boolean;
  notice: (event: { kind: WebhookEventKind; taskId: string; line: string }) => void;
};

/** What a running landing keeps in memory. A restart loses it, and the landing is then held. */
type Memory = {
  attempt?: string;
  /** The base tip the last gate saw. */
  tip?: string;
  /** The files the last review repair was asked about. */
  asked?: string;
  /** What the reviewed change does, to know it again on a moved base. */
  reviewed?: string;
  /** Whether the provider that gave that review wrote none of the change. */
  independent?: boolean;
  /** The thread finished other work after this landing's last gate. */
  next?: boolean;
  facts?: { files: number; lines: number; checks: string[]; independent: boolean };
  unread: number;
  blocked: number;
  /** Questions about the packages of the change that got no answer, in a row. */
  silent: number;
  /** Why the organization's log does not have the record so far, where a merge waits for that. */
  unsent: string | null;
  sent: number;
  /** The commit the spot check was drawn for, and whether it was picked. */
  drawn?: { commit: string | null; picked: boolean };
  cancel?: () => void;
  /** A rollback cut off by a controller restart can wait for the app's copy of this pass. */
  restoring?: string;
};

const fresh = (): Memory => ({ unread: 0, blocked: 0, silent: 0, unsent: null, sent: 0 });

/** Why a landing ended. `failed` says the change itself did not pass, with its repairs used up. */
type Hold = Pick<Landing, 'reason'> &
  Partial<Pick<Landing, 'findings' | 'picked'>> & { failed?: boolean };
const UNCOUNTED =
  'The review of these files did not end with a count of findings, or the copy was too large to date it. Read it in the thread.';

export class LandingService {
  readonly records: LandingRecords;
  private readonly deps: LandingServiceDeps;
  private readonly memory = new Map<string, Memory>();
  private readonly working = new Set<string>();
  private readonly again = new Set<string>();
  private readonly undoing = new Set<string>();
  /**
   * The rules the person let merge in the app's window, by project. They are kept in memory alone:
   * the database is a file that any program of this person can write, and an older copy of it can
   * be put back. So rules that only stand there let nothing merge.
   */
  private readonly confirmed = new Map<string, string>();
  /** The night pass, in memory for the same reason. */
  private readonly passes: NightPasses;
  /**
   * The threads whose finished work this controller could not land since it started, because a
   * restart cut their landing off or the yes was missing. A pass that opens or comes back starts
   * them.
   */
  private readonly cutOff = new Set<string>();
  /** The landings whose merge the pass let CrewKite take back. They finish that after its end. */
  private readonly backs = new Set<string>();
  private readonly hooks: LandingHooks;
  private readonly log: LandingLog;
  private closed = false;

  constructor(deps: LandingServiceDeps) {
    this.deps = deps;
    this.hooks = new LandingHooks(deps.home);
    this.records = new LandingRecords(deps.store, () => this.keepReport(), deps.organization);
    this.log = new LandingLog({
      ...deps.log,
      store: deps.store,
      records: this.records,
    });
    this.passes = new NightPasses(
      () => deps.away.record(),
      deps.now,
      () => !this.noNights(),
    );
  }

  /** The sites a project's checks may reach where changes land, or null where none do. */
  sites(projectId: string): readonly string[] | null {
    // Rules of an organization that do not check out stop every landing, and no sandbox.
    const { policy } = this.records.organization()?.problem
      ? this.records.saved(projectId)
      : this.records.policy(projectId);
    return policy.level === 'off' ? null : policy.sites;
  }

  /** Whether what this loop builds merges by itself. */
  private merges(projectId: string, loop: NightPassLoop): boolean {
    const { policy } = this.records.policy(projectId);
    if (!landingReaches(policy.level, 'merge')) return false;
    if (policy.scheduled) return true;
    return !!this.passes.covers(projectId, policy)?.loops.some((entry) => sameLoop(entry, loop));
  }

  /**
   * The changes of a project that merge by themselves and are not over, the earliest first: every
   * loop's run that still works, and every landing. A change held for the person holds no file, or
   * one of them would stop a whole night. A thread the person works in is here once it lands.
   */
  private unfinished(projectId: string): Unfinished[] {
    const { store } = this.deps;
    const title = (taskId: string) =>
      clean(plainTitle(store.get<Task>('task', taskId)?.title ?? 'Another change'), 120);
    const landings = this.records
      .allRunning()
      .filter(
        (entry) => entry.projectId === projectId && landingReaches(entry.policy.level, 'merge'),
      );
    const lands = new Set(landings.map(({ taskId }) => taskId));
    return [
      ...landings.map((entry) => ({
        taskId: entry.taskId,
        title: title(entry.taskId),
        since: this.since(entry),
        files: entry.files,
      })),
      ...store
        .workingRuns(projectId)
        .filter(
          (run) =>
            run.origin === 'schedule' &&
            run.shape !== 'report' &&
            !lands.has(run.taskId) &&
            this.merges(projectId, run),
        )
        .map((run) => ({
          taskId: run.taskId,
          title: title(run.taskId),
          since: run.startedAt,
          files: this.names(run.taskId),
        })),
    ].sort((one, two) => (began(one, two) ? -1 : 1));
  }

  /**
   * The files the plan of a thread names. A run that took its work from a list ticks its item there,
   * so the list is one of them whether the plan says so or not.
   */
  private names(taskId: string): string[] | null {
    const { store } = this.deps;
    const names = this.deps.threads().landingNames(taskId);
    const run = store.recipeRunOf(taskId);
    const work = run && store.recipeVersion(run.recipeId, run.version)?.recipe.work;
    return names && work?.kind === 'checklist' ? [...names, work.path] : names;
  }

  /** When the work of a landing began: with its loop's run, or with the landing itself. */
  private since({ taskId, startedAt }: Pick<Landing, 'taskId' | 'startedAt'>): string {
    const run = this.deps.store.recipeRunOf(taskId);
    return run?.origin === 'schedule' ? run.startedAt : startedAt;
  }

  /** The change that goes first on files a part of a loop's plan would write. */
  filesHeld(taskId: string, files: readonly string[] | null): FileWait | null {
    const run = this.deps.store.recipeRunOf(taskId);
    if (run?.origin !== 'schedule' || !this.merges(run.projectId, run)) return null;
    const mine = { taskId, since: run.startedAt };
    const earlier = this.unfinished(run.projectId).filter((other) => began(other, mine));
    return firstHold(earlier, files);
  }

  /**
   * A change is over, named its files or merges by itself no longer, so what waits for files looks
   * again. A run that just ended has its landing by then, which holds the same files.
   */
  freed() {
    setImmediate(() => {
      if (this.closed) return;
      for (const { id, behind } of this.records.allRunning()) if (behind) this.kick(id);
      this.deps.threads().landingFreed();
    });
  }

  /**
   * Attacks the sandbox before landing is switched on or goes on after a pause, so the person hears
   * then that it does not hold. Every other save goes through, since one may be there to let less
   * through.
   */
  async sandboxRefusal(
    { projectId, policy }: Payload<'SetLandingPolicy'>,
    fromWindow: boolean,
  ): Promise<CommandResult | null> {
    if (policy.level === 'off' || this.sites(projectId)) return null;
    // A request that may not loosen the rules hears that from the save itself.
    if (this.mayLoosen(policy.level, fromWindow)) return null;
    return this.unheld('switch landing on');
  }

  /** The same before a pause ends. The pause stays until the sandbox holds again. */
  async resumeRefusal(
    { projectId }: Payload<'ResumeLanding'>,
    fromWindow: boolean,
  ): Promise<CommandResult | null> {
    const levels = this.resumed(projectId);
    if (levels.every((level) => level === 'off')) return null;
    if (this.mayResume(levels, fromWindow)) return null;
    return this.unheld('resume landing');
  }

  private async unheld(then: string): Promise<CommandResult | null> {
    const problem = await this.deps.sandbox.test();
    return problem
      ? blocked(
          'sandbox-unavailable',
          `Landing runs the project's checks in a sandbox, and it does not hold here. ${problem} Fix that, then ${then}.`,
        )
      : null;
  }

  // What the controller tells it.

  /** A piece of work in the thread ended. A finished one may start a landing. */
  heard(event: { kind: WebhookEventKind; taskId: string }) {
    if (this.closed) return;
    const running = this.records.running(event.taskId);
    if (running) {
      if (event.kind === 'finished' && SENT_STEPS.includes(running.step))
        this.remember(running.id).next = true;
      return this.kick(running.id);
    }
    if (event.kind !== 'finished') return;
    const goesOn = this.cutOff.has(event.taskId) && this.passes.current();
    this.begin(event.taskId, goesOn ? 'pass' : 'thread');
  }

  /**
   * A budget stopped work in this thread and no other provider took it. Nothing else of the project
   * lands until the person has looked, whichever thread it comes from.
   */
  budgetSpent({ taskId, line }: { taskId: string; line: string }) {
    if (this.closed) return;
    const work = () => {
      const task = this.deps.store.get<Task>('task', taskId);
      if (!task || !this.sites(task.projectId)) return;
      if (this.stopProject(task.projectId, `A budget is spent. ${line}`))
        this.deps.threads().landingLine(taskId, STOPPED_HERE);
    };
    if (this.deps.store.inTransaction) work();
    else this.deps.store.transaction(work);
  }

  /**
   * Saves what a landing's own write came to, inside the transaction that records the write. It
   * counts whatever state the landing is in by then: a merge that went out has merged.
   */
  wrote(effectId: string) {
    const effect = this.deps.store.remoteEffect(effectId);
    const by = effect?.confirmation;
    const landing = by?.by === 'landing' && this.records.get(by.landingId);
    const created = effect?.observed?.created;
    if (!effect || !landing || !created) return;
    const { repo } = effect.target;
    const at = this.deps.now();
    const goes = running(landing);
    const { back } = landing;
    let patch: Partial<Landing>;
    let text: string;
    let proof: LandingFact[];
    if (back && effect.kind === 'merge' && created.sha && !back.mergeCommit) {
      const until = later(at, landing.policy.limits.minutes);
      patch = { back: { ...back, mergeCommit: created.sha }, ...(goes ? { until } : {}) };
      text = `GitHub merged pull request #${back.pr?.number}, which takes the change back, as ${short(created.sha)}.`;
      proof = mergeFacts(created.sha, this.yes(landing));
    } else if (back && effect.kind === 'pr-open' && created.pr && !back.pr && landing.undo) {
      const url = `https://${repo.host}/${repo.owner}/${repo.name}/pull/${created.pr}`;
      patch = {
        back: { ...back, pr: { repo, number: created.pr, url } },
        undo: { ...landing.undo, url },
      };
      text = `Opened pull request #${created.pr}, which takes the change back.`;
      proof = pullFacts(url);
    } else if (back && effect.kind === 'dispatch' && created.id && !back.run) {
      const url = `https://${repo.host}/${repo.owner}/${repo.name}/actions/runs/${created.id}`;
      patch = { back: { ...back, run: { id: created.id, url } } };
      text = `Started ${landing.policy.workflow} again as run ${created.id}, without the change.`;
      proof = deployFacts(url);
    } else if (effect.kind === 'merge' && created.sha && !landing.mergeCommit) {
      // A new clock: what follows the merge waits on GitHub alone.
      const until = later(at, landing.policy.limits.minutes);
      patch = { mergeCommit: created.sha, ...(goes ? { step: 'after', until } : {}) };
      text = `GitHub merged pull request #${landing.pr?.number} as ${short(created.sha)}.${goes ? ` The checks on ${landing.policy.base} come next.` : ''}`;
      proof = mergeFacts(created.sha, this.yes(landing));
    } else if (effect.kind === 'pr-open' && created.pr && !landing.pr) {
      const url = `https://${repo.host}/${repo.owner}/${repo.name}/pull/${created.pr}`;
      patch = { pr: { repo, number: created.pr, url } };
      text = `Opened pull request #${created.pr}.`;
      proof = pullFacts(url);
    } else if (effect.kind === 'dispatch' && created.id && !landing.run) {
      const url = `https://${repo.host}/${repo.owner}/${repo.name}/actions/runs/${created.id}`;
      patch = { run: { id: created.id, url } };
      text = `Started ${landing.policy.workflow} as run ${created.id}.`;
      proof = deployFacts(url);
    } else return;
    const next = { ...landing, ...patch, updatedAt: at };
    // A later pull request may finish its first poll sooner. Give this one its place with the
    // receipt, before another write can get a turn.
    const joins = patch.pr && goes && !next.ending && landingReaches(next.policy.level, 'merge');
    const ahead = joins ? this.ahead(next).length : 0;
    if (joins) {
      next.state = 'waiting';
      next.line = { since: at, turn: ahead ? null : at };
    }
    this.records.put(next, clean(text, 600), proof);
    if (ahead) this.records.put(next, waitingLine(ahead));
    if (this.records.ofThread(landing.taskId).at(-1)?.id === landing.id) this.show(next);
  }

  attemptEnded(attempt: AcceptanceAttempt) {
    const running = this.records.running(attempt.taskId);
    if (running && this.memory.get(running.id)?.attempt === attempt.id) this.kick(running.id);
  }

  /** The person deleted the thread. Its record stays with the project. */
  threadGone(taskId: string) {
    this.deps.store.transaction(() => {
      const running = this.records.running(taskId);
      if (running && !this.deps.store.get('task', taskId))
        this.halt(running, 'stopped', 'The thread was deleted.');
    });
  }

  /**
   * After a restart a landing past its last gate goes on, since each of those steps first reads
   * what its own write came to. Any other may have been cut off halfway, so it is held and the
   * person starts it again.
   */
  recover() {
    void this.sendRecord();
    for (const landing of this.records.allRunning()) {
      if (['checks', 'merge', 'after', 'deploy', 'back'].includes(landing.step)) {
        let delay = GITHUB_POLL_MS;
        if (landing.back && !landing.ending) {
          const away = this.deps.away.record();
          const now = this.deps.now();
          if (isAway(away, now) && landing.back.since === away.since) {
            this.remember(landing.id).restoring = away.since;
            const until = Math.min(Date.parse(away.until), Date.parse(landing.until));
            delay = Math.max(0, Math.min(delay, until - Date.parse(now)));
          }
        }
        this.wait(landing.id, delay);
      } else {
        this.cutOff.add(landing.taskId);
        this.end(landing.id, 'held', {
          reason: `CrewKite closed while this was at the ${landing.step} step. Start it again.`,
        });
      }
    }
  }

  /** Sends what an organization's log does not have yet. Null once it has all of it. */
  sendRecord(): Promise<string | null> {
    return this.log.send();
  }

  close() {
    this.closed = true;
    this.hooks.close();
    this.log.close();
    for (const { cancel } of this.memory.values()) cancel?.();
    this.memory.clear();
  }

  // Commands. Each runs inside the command's transaction.

  /** `fromWindow` says the command came through the window of the app that runs this controller. */
  command(command: LandingCommand, fromWindow = false): CommandResult {
    switch (command.command) {
      case 'ReadLanding':
        return this.read(command.payload);
      case 'ReadAssemblyLine': {
        const read = assemblyLine(
          {
            store: this.deps.store,
            records: this.records,
            unconfirmed: (projectId, policy) =>
              this.records.organization()?.problem ?? this.unconfirmed(projectId, policy),
          },
          command.payload.days,
          this.deps.now(),
        );
        return { outcome: 'applied', data: { kind: 'assembly-line', ...read } };
      }
      case 'SetLandingPolicy':
        return this.setPolicy(command.payload, fromWindow);
      case 'StartLanding':
        return this.start(command.payload.taskId, fromWindow);
      case 'StopLanding':
        return this.stop(command.payload.taskId);
      case 'PauseLanding':
        return this.pause(command.payload.projectId);
      case 'ResumeLanding':
        return this.resume(command.payload.projectId, fromWindow);
      case 'OpenNightPass':
        return this.openPass(command.payload, fromWindow);
      case 'CloseNightPass':
        this.passes.close();
        for (const memory of this.memory.values()) delete memory.restoring;
        this.passEnded();
        return this.passAnswer();
      case 'ReadNightPass':
        return this.passAnswer();
    }
  }

  private read({ projectId, taskId, remote }: Payload<'ReadLanding'>): CommandResult {
    if (!this.deps.store.get('project', projectId)) return NO_PROJECT;
    return this.answer(projectId, taskId, remote);
  }

  private answer(projectId: string, taskId?: string, remote?: string): CommandResult {
    const read = this.records.read(projectId, taskId);
    const saved = read.updatedAt !== null;
    const now = this.repositoryOf(projectId, read.policy.remote);
    const shown: LandingRead = {
      ...read,
      policy: saved ? read.policy : { ...read.policy, repository: now },
      repository: remote ? this.repositoryOf(projectId, remote) : now,
      unconfirmed: this.unconfirmed(projectId, read.policy),
      organization: this.records.organization(),
      logWaits: this.log.waits(),
      remoteMoved:
        saved && landingReaches(read.policy.level, 'pull-request')
          ? this.moved(projectId, read.policy)
          : null,
    };
    return { outcome: 'applied', data: { kind: 'landing', ...shown } };
  }

  private repositoryOf(projectId: string, remote: string): GitHubRepository | null {
    const read = this.deps.effects().projectRemote(projectId, remote);
    return read?.kind === 'github' ? read.repo : null;
  }

  /** Why the remote no longer names the repository the rules were saved for, or null. */
  private moved(projectId: string, { remote, repository }: LandingPolicy): string | null {
    const now = this.repositoryOf(projectId, remote);
    if (same(now, repository)) return null;
    return `${remote} names ${named(now)} now, and these rules were saved for ${named(repository)}. Save them again to land there.`;
  }

  /**
   * The commit a loop's next run starts from. Where changes merge on their own that is the newest
   * one of the base, so a run sees what the runs before it merged. Null is the project's own.
   */
  async startsFrom(projectId: string): Promise<string | null> {
    const { policy } = this.records.policy(projectId);
    if (!landingReaches(policy.level, 'merge') || this.records.pause(projectId)) return null;
    if (this.moved(projectId, policy)) return null;
    const { remote, base } = policy;
    return this.deps.threads().landingNewest(projectId, { remote, base });
  }

  /** Whether a landing of the thread runs, and the commit it merged as. Not once it is undone. */
  threadLanding(taskId: string): { running: boolean; merged: string | null } {
    const last = this.records.ofThread(taskId).at(-1);
    const stands = last?.state === 'landed' && !last.back && !last.undo;
    return {
      running: !!this.records.running(taskId),
      merged: stands ? last.mergeCommit : null,
    };
  }

  /** Why these rules let nothing merge although they say so, or null. */
  private unconfirmed(projectId: string, policy: LandingPolicy): string | null {
    if (
      !landingReaches(policy.level, 'merge') ||
      this.confirmed.get(projectId) === policyDigest(policy) ||
      this.passes.covers(projectId, policy)
    )
      return null;
    return this.passes.named(projectId) ? `${PASS_OVER} ${UNCONFIRMED}` : UNCONFIRMED;
  }

  /** What lets the changes of a landing merge now, for its record. */
  private yes({ projectId, policy }: Landing): string | null {
    const confirmed = this.confirmed.get(projectId) === policyDigest(policy);
    const pass = this.passes.covers(projectId, policy) && this.passes.current();
    return yesWords(policy, confirmed, pass ? pass.until : null);
  }

  // The night pass.

  // Two folders can share a name. The pass and report need distinct labels, even after
  // shortening a long name. Local paths stay out of the copied report.
  private projectNames(report?: AwayRecord) {
    const current = this.deps.away.record();
    const record = report ?? (isAway(current, this.deps.now()) ? current : null);
    const projects = projectLabels(this.deps.store.list<Project>('project'), record);
    return new Map(projects.map(({ id, name }) => [id, name]));
  }

  /** What the person can put in a pass: each project whose rules let changes merge. */
  private choices(): NightPassChoice[] {
    const { store } = this.deps;
    return [...this.projectNames()].flatMap(([id, name]) => {
      const { policy } = this.records.policy(id);
      if (!landingReaches(policy.level, 'merge')) return [];
      const paused = this.records.pause(id);
      return [
        {
          projectId: id,
          name,
          level: policy.level,
          into: clean(`${policy.base} of ${named(policy.repository)}`, MAX_PASS_DESTINATION),
          rules: policyDigest(policy),
          held:
            this.noNights() ??
            (paused ? clean(`${PAUSED[paused.by]} ${paused.reason}`, 300) : this.moved(id, policy)),
          loops: store.recipeSchedules(id).schedules.flatMap((schedule) => {
            const { recipeId, versionHash, nextAt: next } = schedule;
            const recipe = store.recipeVersion(recipeId, schedule.version)?.recipe;
            return schedule.state === 'active' && recipe && !policy.scheduled
              ? [{ recipeId, versionHash, name: recipe.name, next }]
              : [];
          }),
        },
      ];
    });
  }

  /** Why the organization of this computer lets no night pass open, or null. */
  private noNights(): string | null {
    const rules = this.records.organization()?.rules;
    return rules?.landing.nightPass === false
      ? `${rules.organization} does not allow night passes.`
      : null;
  }

  private passAnswer(): CommandResult {
    return {
      outcome: 'applied',
      data: { kind: 'night-pass', pass: this.passes.current(), choices: this.choices() },
    };
  }

  /**
   * Opens a pass the person approved in the window, or takes back the one the app kept while this
   * controller started again. A new one names only what can be covered right now. One that comes
   * back may name a project whose rules changed meanwhile, which it then covers no longer.
   */
  private openPass(asked: Payload<'OpenNightPass'>, fromWindow: boolean): CommandResult {
    if (!fromWindow) return WINDOW_ONLY;
    if (asked.again === null) {
      const choices = this.choices();
      for (const project of asked.projects) {
        const choice = choices.find((entry) => entry.projectId === project.projectId);
        if (!choice)
          return blocked(
            'night-pass-project',
            'A project in this pass has no rules that let changes merge. Read the choices again.',
          );
        if (choice.rules !== project.rules)
          return blocked(
            'night-pass-rules-changed',
            `The landing rules of ${choice.name} changed since this page read them. Look at them, then try again.`,
          );
        if (choice.held) return blocked('night-pass-held', `${choice.name}: ${choice.held}`);
        if (!project.loops.every((loop) => choice.loops.some((now) => sameLoop(loop, now))))
          return blocked(
            'night-pass-loop-changed',
            `A loop of ${choice.name} changed since this page read it. Look at it, then try again.`,
          );
      }
    }
    const pass = this.passes.open(asked);
    if (!pass)
      return blocked('night-pass-not-away', 'Leave first. A night pass ends as you return.');
    const names = this.projectNames();
    const approved = new Map<string, string>();
    for (const { projectId } of pass.projects) {
      const name = names.get(projectId);
      if (name !== undefined) approved.set(projectId, name);
    }
    this.deps.away.passOpened(approved);
    // Only the app returning the same pass can finish a rollback interrupted by a restart.
    // A new pass cannot pick up a merge from a previous night.
    for (const landing of this.records.allRunning()) {
      const memory = this.memory.get(landing.id);
      if (!memory?.restoring) continue;
      if (
        asked.again === memory.restoring &&
        this.deps.now() < landing.until &&
        this.passes.covers(landing.projectId, landing.policy)?.takeBack
      )
        this.backs.add(landing.id);
      delete memory.restoring;
      queueMicrotask(() => this.kick(landing.id));
    }
    queueMicrotask(() => this.goOn(pass));
    return this.passAnswer();
  }

  /** Starts the finished work that only waited for this yes, where the pass covers it. */
  private goOn(pass: NightPass) {
    for (const taskId of this.cutOff) {
      const projectId = this.deps.store.get<Task>('task', taskId)?.projectId;
      const covered = pass.projects.some((entry) => entry.projectId === projectId);
      if (covered && !this.closed && !this.records.running(taskId)) this.begin(taskId, 'pass');
    }
  }

  /** The pass or the time away ended, so each landing looks at once whether it may go on. */
  passEnded() {
    for (const { id } of this.records.allRunning()) queueMicrotask(() => this.kick(id));
    this.freed();
  }

  // The last event alone cannot tell whether a rollback was complete or the project was paused.
  // Save both before the first change after return, even if nobody has opened the report yet.
  private keepReport() {
    try {
      const record = this.deps.away.record();
      if (!record) return;
      const active: boolean = isAway(record, this.deps.now());
      if (active) return;
      const { store } = this.deps;
      if (!store.awayChanges(record)) store.setAway(record, this.liveReport(record));
    } catch {
      // Stop and Pause must still work if the report cannot be read or saved.
    }
  }

  /** What landing did in the time away that runs, or in the last one. */
  report(record: AwayRecord | null): AwayChanges {
    if (!record) return NO_AWAY_CHANGES;
    const { store } = this.deps;
    const { changes, moreChanges, stops } = store.awayChanges(record) ?? this.liveReport(record);
    if (!changes.length && !stops.length) return { changes, moreChanges, stops };
    const names = this.projectNames(record);
    const named = <T extends { project: string }>(line: T) => ({
      ...line,
      project: names.get(line.project) ?? 'A project that is gone',
    });
    return { changes: changes.map(named), moreChanges, stops: stops.map(named) };
  }

  private liveReport(record: AwayRecord): AwayChanges {
    const { since } = record;
    const until = record.ended ?? record.until;
    const changes = this.records.between(since, until);
    const stops = this.records
      .stops()
      .filter(
        ({ at }) => Date.parse(at) >= Date.parse(since) && Date.parse(at) <= Date.parse(until),
      );
    return {
      changes: changes.slice(0, MAX_AWAY_LINES).map(({ landing, event }) => ({
        landingId: landing.id,
        taskId: landing.taskId,
        title: landing.title,
        project: landing.projectId,
        at: event.at,
        state: event.state,
        takenBack: !!landing.back?.mergeCommit,
        // The state says this much already.
        line: clean(`${plainLine(event.text)}${scanWords(landing)}`, 600),
        url: landing.pr?.url ?? null,
      })),
      moreChanges: Math.max(0, changes.length - MAX_AWAY_LINES),
      stops: stops
        .slice(0, MAX_AWAY_LINES)
        .map(({ scope, at, reason }) => ({ project: scope, at, reason })),
    };
  }

  private setPolicy(
    { projectId, policy: asked, confirm }: Payload<'SetLandingPolicy'>,
    fromWindow: boolean,
  ): CommandResult {
    const root = this.deps.projectPath(projectId);
    if (!this.deps.store.get('project', projectId) || !root) return NO_PROJECT;
    // The rules hold for the repository the remote names now, whatever the request says.
    const pinned = this.pinned(asked);
    if ('outcome' in pinned) return pinned;
    const typed = { ...pinned, repository: this.repositoryOf(projectId, asked.remote) };
    const organization = this.records.organization();
    const refusal = typed.level === 'off' ? null : overRules(typed, organization);
    if (refusal) return blocked('landing-organization', refusal);
    const rules = organization?.rules;
    const policy = rules ? underOrganization(typed, rules) : typed;
    const { policy: now } = this.records.policy(projectId);
    const merges = landingReaches(policy.level, 'merge');
    const looser = landingLoosens(now, policy);
    if (looser) {
      const refused = this.mayLoosen(policy.level, fromWindow);
      if (refused) return refused;
      const fixed = overFixedRules(policy);
      if (fixed) return blocked('landing-fixed-rules', fixed);
      if (merges && confirm !== 'explicit')
        return blocked(
          'landing-not-confirmed',
          `This lets changes ${policy.level === 'deploy' ? 'merge and deploy' : 'merge'} under these rules. ${policy.limits.spotCheck === 1 ? 'Each change waits for you.' : 'Changes can land without a person reading them.'} Confirm it to save.`,
        );
    }
    // The yes is for the repository the question named. The remote can move while it stands open.
    if (merges && confirm === 'explicit' && !same(policy.repository, asked.repository))
      return blocked(
        'landing-repository-changed',
        `${policy.remote} names ${named(policy.repository)} now, and you were asked about ${named(asked.repository)}. Nothing was saved. Look at the remote, then save again.`,
      );
    // Tighter rules stand on the yes that the ones before them had, wherever they come from.
    const agreed =
      merges &&
      ((fromWindow && confirm === 'explicit') || (!looser && !this.unconfirmed(projectId, now)));
    for (const command of policy.checks) {
      const problem = checkCommandProblem(command, root);
      if (problem) return blocked('landing-check-refused', `${clean(command, 80)}: ${problem}`);
    }
    // What the organization adds is not the person's own, so it goes when the organization drops it.
    const own = typed.hold.filter((path) => !rules?.landing.hold?.includes(path));
    if (own.length > MAX_LANDING_PATHS)
      return blocked('landing-too-many-paths', `Name ${MAX_LANDING_PATHS} paths at most.`);
    this.records.putPolicy(projectId, { ...typed, hold: own }, this.deps.now());
    const digest = policyDigest(policy);
    if (agreed) this.confirmed.set(projectId, digest);
    else this.confirmed.delete(projectId);
    // A landing under the old rules ends now, so none goes on past what the person just saved.
    for (const landing of this.records.allRunning())
      if (landing.projectId === projectId && !underPolicy(landing, policy))
        this.halt(landing, 'held', CHANGED_POLICY);
    this.freed();
    return this.answer(projectId);
  }

  /** The rules with each hook bound to the file it is now, or why one cannot be used. */
  private pinned(asked: LandingPolicy): LandingPolicy | CommandResult {
    // A program that is gone must not keep the person from switching landing off.
    if (asked.level === 'off') return { ...asked, hooks: NO_LANDING_HOOKS, scanner: null };
    const hooks: LandingPolicy['hooks'] = { ...NO_LANDING_HOOKS };
    const roots = this.deps.store
      .list<Project>('project')
      .flatMap(({ id }) => this.deps.projectPath(id) ?? []);
    const pin = (path: string) => pinHook(path, [this.deps.home, ...roots]);
    const refused = (path: string, problem: string) =>
      blocked('landing-hook-refused', `${clean(path, 120)}: ${problem}`);
    for (const gate of LANDING_GATES) {
      const path = asked.hooks[gate]?.path;
      if (!path) continue;
      const made = pin(path);
      if ('problem' in made) return refused(path, made.problem);
      hooks[gate] = made.hook;
    }
    if (!asked.scanner) return { ...asked, hooks };
    const made = pin(asked.scanner.path);
    if ('problem' in made) return refused(asked.scanner.path, made.problem);
    return { ...asked, hooks, scanner: made.hook };
  }

  /**
   * Whether this request may let more through. A model's shell and a project's checks run as the
   * person, so either could send it. Where changes may merge, only the window of the app counts:
   * a process that outlives its check could wait for a quiet moment. Below that, the request waits
   * until none of them runs. Letting less through never waits.
   */
  private mayLoosen(level: LandingPolicy['level'], fromWindow: boolean): CommandResult | null {
    if (fromWindow) return null;
    if (landingReaches(level, 'merge')) return WINDOW_ONLY;
    return this.deps.workers() || this.deps.threads().workRunning()
      ? blocked(
          'work-running',
          'A model turn, a check, a preview or another command of a project is running. Let it finish or stop it, then do this again. The CrewKite window does not have to wait.',
        )
      : null;
  }

  private start(taskId: string, fromWindow: boolean): CommandResult {
    const task = this.deps.store.get<Task>('task', taskId);
    if (!task) return blocked('task-not-found', 'Choose a registered task.');
    if (this.records.running(taskId))
      return blocked('landing-running', 'A landing already runs in this thread.');
    return (
      this.mayLoosen(this.records.policy(task.projectId).policy.level, fromWindow) ??
      this.open(taskId, 'person') ??
      this.answer(task.projectId, taskId)
    );
  }

  private stop(taskId: string): CommandResult {
    const task = this.deps.store.get<Task>('task', taskId);
    if (!task) return blocked('task-not-found', 'Choose a registered task.');
    const running = this.records.running(taskId);
    const reason = 'You stopped it.';
    if (running) this.halt(running, 'stopped', reason);
    else {
      const last = this.records.ofThread(taskId).at(-1);
      this.deps.threads().showLanding(taskId, {
        ...(last
          ? this.shown(last)
          : {
              id: null,
              level: this.records.policy(task.projectId).policy.level,
              commit: null,
              url: null,
            }),
        state: 'stopped',
        at: this.deps.now(),
        reason: 'You keep this thread out of landing.',
      });
    }
    return this.answer(task.projectId, taskId);
  }

  private pause(projectId: string | null): CommandResult {
    if (projectId && !this.deps.store.get('project', projectId)) return NO_PROJECT;
    this.putPause(projectId ?? 'all', 'person', 'You paused landing.');
    for (const landing of this.records.allRunning())
      if (!projectId || landing.projectId === projectId)
        this.halt(landing, 'held', 'You paused landing.');
    return projectId ? this.answer(projectId) : { outcome: 'applied' };
  }

  private resume(projectId: string | null, fromWindow: boolean): CommandResult {
    if (projectId && !this.deps.store.get('project', projectId)) return NO_PROJECT;
    const refused = this.mayResume(this.resumed(projectId), fromWindow);
    if (refused) return refused;
    this.records.clearPause(projectId ?? 'all');
    return projectId ? this.answer(projectId) : { outcome: 'applied' };
  }

  /** How far changes land in the projects a resume lets go on. */
  private resumed(projectId: string | null): LandingPolicy['level'][] {
    return projectId ? [this.records.policy(projectId).policy.level] : this.records.levels();
  }

  /** Every project goes on at once, so the one that goes furthest decides. */
  private mayResume(levels: LandingPolicy['level'][], fromWindow: boolean): CommandResult | null {
    const merges = levels.find((level) => landingReaches(level, 'merge'));
    return this.mayLoosen(merges ?? 'branch', fromWindow);
  }

  /**
   * Pauses a project because of what one of its changes met. A pause that holds already stays, with
   * its reason. Answers whether this one is new. What runs ends at its next look, and nothing more
   * is written to GitHub.
   */
  private stopProject(projectId: string, reason: string): boolean {
    if (this.records.pause(projectId)) return false;
    this.putPause(projectId, 'landing', reason);
    return true;
  }

  /** Holds a landing on something that would stop the project's next change too. */
  private holdProject(landing: Landing, reason: string) {
    if (this.closed) return;
    this.deps.store.transaction(() => {
      const current = this.records.get(landing.id);
      if (!current || !running(current)) return;
      this.stopProject(landing.projectId, reason);
      this.halt(current, 'held', `${reason} ${STOPPED_HERE}`);
    });
  }

  private putPause(scope: LandingPause['scope'], by: LandingPause['by'], reason: string) {
    this.records.putPause({ scope, by, reason: clean(reason, 300), at: this.deps.now() });
  }

  // Starting and ending.

  private begin(taskId: string, by: Landing['startedBy']) {
    try {
      this.deps.store.transaction(() => this.open(taskId, by));
    } catch (error) {
      process.stderr.write(`A landing did not start: ${String(error)}\n`);
    }
  }

  /** Starts a landing, or answers why not. A thread that just finished gets no answer. */
  private open(taskId: string, by: Landing['startedBy']): CommandResult | null {
    const task = this.deps.store.get<Task>('task', taskId);
    if (!task) return blocked('task-not-found', 'Choose a registered task.');
    const problem = this.records.organization()?.problem;
    if (problem) return blocked('landing-organization', problem);
    const { policy } = this.records.policy(task.projectId);
    if (policy.level === 'off')
      return blocked('landing-off', 'Choose how far changes may land in the project settings.');
    const paused = this.records.pause(task.projectId);
    if (paused)
      return blocked('landing-paused', `${PAUSED[paused.by]} ${paused.reason} Resume it first.`);
    const facts = this.deps.threads().landingFacts(taskId);
    if (!facts) return blocked('task-not-found', 'Choose a registered task.');
    const { thread } = facts;
    if (thread.flightMode === 'manual')
      return blocked(
        'landing-manual',
        'Manual runs nothing on its own. Switch the thread to Balanced or Glide.',
      );
    const run = this.deps.store.recipeRunOf(taskId);
    const itself = by !== 'person';
    if (itself && (thread.landing?.state === 'stopped' || facts.busy))
      return blocked('landing-kept-out', 'You keep this thread out of landing.');
    // Work that brings CrewKite down each time it lands would do so all night.
    const again = this.records
      .ofThread(taskId)
      .filter((entry) => entry.startedBy === 'pass' && entry.startedAt > this.passes.since());
    if (by === 'pass' && again.length >= MAX_CARRY_ONS)
      return blocked('landing-cut-off', 'It was cut off three times. Start it again yourself.');
    const pass = this.passes.covers(task.projectId, policy);
    if (
      itself &&
      run?.origin === 'schedule' &&
      !policy.scheduled &&
      !pass?.loops.some((loop) => sameLoop(loop, run))
    )
      return blocked('landing-scheduled', 'Scheduled runs do not land in this project.');
    if (facts.busy) return blocked('thread-busy', 'Wait for the thread to finish.');
    if (!facts.copy)
      return blocked('no-changes', 'The thread has no copy that reads whole. Ask for a change.');
    const before = this.records.ofThread(taskId);
    // A repair ends like any other work, and it belongs to the landing that asked for it. Were it
    // to start the next one, each would come with a new clock and new repairs.
    if (
      by === 'thread' &&
      facts.repair &&
      (this.deps.threads().landingWrote(taskId) ?? '') <= (before.at(-1)?.startedAt ?? '')
    )
      return blocked('landing-own-work', 'This work belongs to the last landing.');
    const last = before.findLast((entry) => entry.branch !== null);
    const goesOn =
      last && !last.mergeCommit && last.commit && last.commit === thread.base ? last : null;
    if (!facts.copy.files && !thread.pendingMerge) {
      if (by === 'thread' || !goesOn || !sameGates(goesOn.policy, policy))
        return blocked('no-changes', 'Nothing in this thread waits to land.');
    }
    const at = this.deps.now();
    const unconfirmed = this.unconfirmed(task.projectId, policy);
    if (unconfirmed) {
      if (itself) {
        this.cutOff.add(taskId);
        this.deps.threads().showLanding(taskId, {
          id: null,
          state: 'held',
          level: policy.level,
          at,
          reason: unconfirmed,
          commit: null,
          url: null,
        });
        this.deps.notice({ kind: 'held', taskId, line: unconfirmed });
      }
      return blocked('landing-unconfirmed', unconfirmed);
    }
    const resumed = !facts.copy.files && !thread.pendingMerge;
    // Work that lands by itself keeps the count of its fixes. The thread knows each one that
    // finished, and a landing also counts one it asked for that did not. A fix that a landing asked
    // for is in both, so the largest number is the count. It holds until the person asks for new
    // work, whatever they ask or start in between.
    const asked = this.deps.threads().landingFixes(taskId);
    const counted = before.flatMap((entry) => (entry.startedAt > asked.since ? [entry.fixes] : []));
    const fixes = itself ? Math.max(asked.fixes, ...counted) : 0;
    const landing: Landing = {
      id: `lnd_${this.deps.id()}`,
      taskId,
      projectId: task.projectId,
      title: plainTitle(task.title),
      policy,
      policyDigest: policyDigest(policy),
      startedBy: by,
      state: resumed ? 'publishing' : 'checking',
      step: resumed ? 'push' : 'gate',
      startedAt: at,
      updatedAt: at,
      until: later(at, policy.limits.minutes),
      repairs: 0,
      fixes,
      updates: 0,
      line: null,
      branch: goesOn?.branch ?? null,
      onto: resumed ? (goesOn?.onto ?? null) : null,
      commit: resumed ? (goesOn?.commit ?? null) : null,
      pr: goesOn?.pr ?? null,
      mergeCommit: null,
      run: null,
      reason: null,
      ending: null,
      findings: [],
      undo: null,
      back: null,
      streak: null,
      files: facts.copy.files ? facts.copy.paths : (goesOn?.files ?? null),
      behind: null,
      scan: null,
      picked: false,
    };
    this.records.put(
      landing,
      `${STARTED[by]}. It may go as far as ${LEVEL_WORDS[policy.level]}.`,
      startFacts(
        landing,
        this.deps.threads().landingAsked(taskId),
        run,
        this.yes(landing),
        this.records.organization(),
      ),
    );
    this.show(landing);
    this.cutOff.delete(taskId);
    this.memory.set(landing.id, fresh());
    queueMicrotask(() => this.kick(landing.id));
    return null;
  }

  private shown(landing: Landing): ChatLanding {
    return {
      id: landing.id,
      state: landing.state,
      level: landing.policy.level,
      at: landing.updatedAt,
      reason:
        landing.ending && running(landing)
          ? clean(`${landing.ending.reason} ${this.stays(landing)}`, 300)
          : landing.back && running(landing)
            ? clean(`${landing.back.why} CrewKite takes the change back.`, 300)
            : ((running(landing) ? landing.behind : null) ?? landing.reason),
      commit: landing.mergeCommit ?? landing.commit,
      url: landing.back?.pr?.url ?? landing.run?.url ?? landing.pr?.url ?? null,
      ...(landing.line && !landing.line.turn && running(landing) && { inLine: true }),
    };
  }

  private show(landing: Landing) {
    this.deps.threads().showLanding(landing.taskId, this.shown(landing));
  }

  /** Saves a step of a landing that still runs. Null means it ended meanwhile. */
  private move(
    id: string,
    patch: Partial<Landing>,
    text?: string,
    proof?: LandingFact[],
  ): Landing | null {
    return this.deps.store.transaction(() => {
      const current = this.records.get(id);
      if (this.closed || !current || !running(current)) return null;
      const next = { ...current, ...patch, updatedAt: this.deps.now() };
      this.records.put(next, text && clean(text, 600), proof);
      this.show(next);
      return next;
    });
  }

  private end(id: string, state: Extract<LandingState, 'landed' | 'held' | 'stopped'>, why: Hold) {
    if (this.closed) return;
    this.deps.store.transaction(() => {
      const current = this.records.get(id);
      if (!current || !running(current)) return;
      const { ending, mergeCommit, pr, policy, back } = current;
      if (!ending) return this.finish(current, state, why);
      const merged = back?.mergeCommit
        ? takenBack(back)
        : `Pull request #${pr?.number} had merged into ${policy.base} already, at ${short(mergeCommit)}.`;
      this.finish(current, ending.state, {
        ...why,
        reason: [ending.reason, mergeCommit && merged, why.reason].filter(Boolean).join(' '),
      });
    });
  }

  /**
   * Ends a landing from outside its own steps, inside the caller's transaction. What went to
   * GitHub cannot be called back. The landing then starts nothing more, and it ends once the
   * answer is recorded and a merge has had its checks read.
   */
  private halt(landing: Landing, state: 'held' | 'stopped', reason: string) {
    if (!this.out(landing)) {
      if (landing.back?.mergeCommit) reason += ` ${takenBack(landing.back)}`;
      return this.finish(landing, state, { reason });
    }
    if (landing.ending && (state === 'held' || landing.ending.state === 'stopped')) return;
    const next = {
      ...landing,
      ending: { state, reason: clean(reason, 300) },
      updatedAt: this.deps.now(),
    };
    this.records.put(next, clean(`${reason} ${this.stays(next)}`, 600));
    this.show(next);
    const memory = this.memory.get(landing.id);
    if (memory?.restoring) {
      delete memory.restoring;
      queueMicrotask(() => this.kick(landing.id));
    }
  }

  /** Whether the landing sent GitHub something whose end is not on record yet. */
  private out(landing: Landing): boolean {
    if (landing.mergeCommit && !landing.back && (landing.step === 'after' || landing.run))
      return true;
    return !!this.unanswered(landing);
  }

  private unanswered(landing: Landing) {
    return this.deps
      .effects()
      .list(landing.taskId)
      .find((effect) => unsettled(effect) && ownWrite(landing, effect));
  }

  private readonly stays = ({ mergeCommit, pr, run, policy, back }: Landing) =>
    mergeCommit && !back
      ? `Pull request #${pr?.number} had merged already, so this still reads ${run ? `how ${policy.workflow} ends` : `the checks on ${policy.base}`}.`
      : 'A write was on its way to GitHub already, so this waits for the answer.';

  /** Ends a landing inside the caller's transaction, with one line in the thread. */
  private finish(
    landing: Landing,
    state: Extract<LandingState, 'landed' | 'held' | 'stopped'>,
    why: Hold,
  ) {
    const memory = this.memory.get(landing.id);
    memory?.cancel?.();
    this.memory.delete(landing.id);
    this.backs.delete(landing.id);
    // A person who starts one by hand is there to see it fail.
    const failed = state === 'held' && !!why.failed && landing.startedBy !== 'person';
    const stop = failed && this.records.failedInRow(landing.projectId) + 1 >= STREAK;
    const ended: Landing = {
      ...landing,
      state,
      ending: null,
      behind: null,
      updatedAt: this.deps.now(),
      reason: why.reason && clean(why.reason, 300),
      findings: why.findings ?? [],
      streak: stop ? 'stop' : failed ? 'failed' : null,
      picked: why.picked ?? false,
    };
    const stops = `${STREAK} changes in a row did not pass, so landing is paused in this project.`;
    const line =
      state === 'landed'
        ? landedLine(ended, this.byHand(ended) && this.spotted(ended))
        : `Landing ${state === 'held' ? 'is held for you' : 'stopped'}. ${ended.reason ?? ''}${stop ? ` ${stops}` : ''}`.trim();
    this.records.put(ended, clean(line, 600));
    if (stop) this.putPause(landing.projectId, 'landing', `${stops} The last: ${why.reason ?? ''}`);
    const threads = this.deps.threads();
    // A failed base check holds the project. Resume must still leave this thread stopped.
    this.show(landing.ending?.state === 'stopped' ? { ...ended, state: 'stopped' } : ended);
    threads.landingLine(
      landing.taskId,
      [line, ...ended.findings.map(({ path, detail }) => `- ${path ? `${path}: ` : ''}${detail}`)]
        .slice(0, 12)
        .join('\n'),
    );
    if (memory?.attempt && landing.step === 'accept')
      threads.cancelAcceptance({ attemptId: memory.attempt });
    if (state !== 'stopped')
      this.deps.notice({
        kind: state === 'landed' ? 'landed' : 'held',
        taskId: landing.taskId,
        line,
      });
    this.freed();
    // Whoever is next in line looks at once.
    for (const { id, projectId, line } of this.records.allRunning())
      if (projectId === landing.projectId && line && !line.turn)
        queueMicrotask(() => this.kick(id));
    // Work that finished while this one waited on GitHub had nothing to start it.
    if (state === 'landed' && memory?.next)
      queueMicrotask(() => !this.closed && this.begin(landing.taskId, 'thread'));
  }

  // The steps. `kick` runs one landing's next step at a time.

  private kick(id: string) {
    if (this.closed) return;
    if (this.working.has(id)) {
      this.again.add(id);
      return;
    }
    this.working.add(id);
    this.remember(id).cancel?.();
    void this.advance(id)
      .catch((error) =>
        this.end(id, 'held', {
          reason: `Landing stopped on an error. ${error instanceof Error ? error.message : String(error)}`,
        }),
      )
      .catch(() => {})
      .finally(() => {
        this.working.delete(id);
        if (this.again.delete(id)) return this.kick(id);
        const landing = this.closed ? undefined : this.records.get(id);
        if (!landing || !running(landing)) this.memory.delete(id);
      });
  }

  private remember(id: string): Memory {
    const known = this.memory.get(id);
    if (known) return known;
    const memory = fresh();
    this.memory.set(id, memory);
    return memory;
  }

  private wait(id: string, milliseconds: number) {
    if (this.closed) return;
    const memory = this.remember(id);
    memory.cancel?.();
    const due = Date.parse(this.deps.now()) + milliseconds;
    memory.cancel = this.deps.schedule(() => {
      this.slept(id, Date.parse(this.deps.now()) - due);
      this.kick(id);
    }, milliseconds);
  }

  /** A wait that ends this late slept with the computer, so that time is not the landing's. */
  private slept(id: string, late: number) {
    if (this.closed || late < SLEPT_MS) return;
    this.deps.store.transaction(() => {
      const landing = this.records.get(id);
      if (!landing || !running(landing)) return;
      const until = new Date(Date.parse(landing.until) + late).toISOString();
      this.records.put({ ...landing, until });
    });
  }

  private async advance(id: string): Promise<void> {
    const landing = this.records.get(id);
    if (!landing || !running(landing)) return;
    const restoring = this.memory.get(id)?.restoring;
    if (this.overdue(landing))
      return this.end(id, 'held', {
        reason: restoring && landing.back ? `${landing.back.why} ${PASS_OVER}` : this.late(landing),
      });
    const stop = landing.ending ? null : this.why(landing);
    if (stop === PASS_OVER && restoring) {
      const away = this.deps.away.record();
      const now = this.deps.now();
      if (isAway(away, now) && away.since === restoring && now < landing.until) {
        // A sent write still needs its receipt. Nothing new goes out until the app returns the pass.
        const until = Math.min(Date.parse(landing.until), Date.parse(away.until));
        const out = this.unanswered(landing);
        if (!out) return this.wait(id, until - Date.parse(now));
        await this.deps.effects().reconcile({ effectId: out.id });
        if (!this.closed && this.memory.get(id)?.restoring)
          this.wait(id, Math.max(0, Math.min(GITHUB_POLL_MS, until - Date.parse(this.deps.now()))));
        return;
      }
    }
    // Right after a restart the app may not have given the night pass back yet.
    if (stop && !landing.back && this.unconfirmed(landing.projectId, landing.policy))
      this.cutOff.add(landing.taskId);
    if (stop)
      this.deps.store.transaction(() => {
        const current = this.records.get(id);
        if (!current || !running(current)) return;
        this.halt(current, 'held', current.back ? `${current.back.why} ${stop}` : stop);
      });
    const current = stop ? this.records.get(id) : landing;
    if (current && running(current)) return this.step(current);
  }

  private async step(landing: Landing): Promise<void> {
    if (landing.ending && !this.out(landing))
      return this.end(landing.id, landing.ending.state, { reason: null });
    switch (landing.step) {
      case 'gate':
        return this.gate(landing);
      case 'accept':
        return this.accepted(landing);
      case 'push':
        return this.push(landing);
      case 'open':
        return this.openPull(landing);
      case 'checks':
        return this.checks(landing);
      case 'merge':
        return this.merging(landing);
      case 'after':
        return this.after(landing);
      case 'deploy':
        return this.deploy(landing);
      case 'back':
        return this.wayBack(landing);
    }
  }

  /** What ends a landing whatever its step: the policy, a pause, the remote or the person. */
  private why(landing: Landing): string | null {
    const problem = this.records.organization()?.problem;
    if (problem) return problem;
    const { policy } = this.records.policy(landing.projectId);
    // The steps read the copy of the rules in the landing's own record, so it has to match too.
    if (![policy, landing.policy].every((rules) => underPolicy(landing, rules)))
      return CHANGED_POLICY;
    const paused = this.records.pause(landing.projectId);
    // The break itself paused the project. The way back goes on through that pause and no other.
    if (paused && !(landing.back && paused.by === 'landing'))
      return paused.by === 'person' ? PAUSED.person : `${PAUSED.landing} ${paused.reason}`;
    if (landing.back) {
      if (!this.backs.has(landing.id)) return PASS_OVER;
      return landing.back.mergeCommit ? null : this.moved(landing.projectId, policy);
    }
    const unconfirmed = this.unconfirmed(landing.projectId, policy);
    if (unconfirmed) return unconfirmed;
    if (landing.mergeCommit) return null;
    if (landingReaches(policy.level, 'pull-request')) {
      const moved = this.moved(landing.projectId, policy);
      if (moved) return moved;
    }
    const wrote = this.deps.threads().landingWrote(landing.taskId);
    if (wrote === null) return 'The thread was deleted.';
    return wrote > landing.startedAt ? WROTE : null;
  }

  /**
   * The landings of the project that merge before this one. A change gets in line once its pull
   * request is open, and it keeps its place through every repair. One that merged stays ahead until
   * the base is known to be well, so the next never goes on top of a break.
   */
  private ahead({ id, projectId, line, pr }: Landing): Landing[] {
    return this.records.allRunning().filter((entry) => {
      if (entry.id === id || entry.projectId !== projectId) return false;
      if (!entry.line) return ['merge', 'after', 'deploy', 'back'].includes(entry.step);
      if (entry.line.turn || !line) return true;
      if (entry.line.since !== line.since) return entry.line.since < line.since;
      // The thread that started first can open its pull request last.
      if (entry.pr && pr && entry.pr.number !== pr.number) return entry.pr.number < pr.number;
      return entry.id < id;
    });
  }

  /** Gives a landing its place in line, and its turn with a new clock once nobody is ahead. */
  private inLine(landing: Landing): Landing | null {
    const { id, line, policy } = landing;
    if (line?.turn) return landing;
    const now = this.deps.now();
    const place = line ?? { since: now, turn: null };
    const ahead = this.ahead({ ...landing, line: place }).length;
    if (!ahead)
      return this.move(
        id,
        {
          line: { ...place, turn: now },
          ...(line && { until: later(now, policy.limits.minutes) }),
        },
        line ? 'It is the turn of this change to merge.' : undefined,
      );
    if (line) return landing;
    return this.move(id, { line: place }, waitingLine(ahead));
  }

  /**
   * Whether another change goes first on a file this one changed, or holds a file its plan never
   * named. A landing asks before its gates and until it is in line, where changes merge one at a
   * time anyway. What follows takes the base in, so the checks run on top of the change it waited
   * for. False means the gates may start, with a new clock after a wait.
   */
  private behind(landing: Landing, paths: readonly string[]): boolean {
    const { id, taskId, projectId, policy } = landing;
    if (!landingReaches(policy.level, 'merge') || landing.line) return false;
    const files = [...new Set([...(landing.files ?? []), ...paths])];
    const mine = { taskId, since: this.since(landing) };
    const others = this.unfinished(projectId).filter((other) => other.taskId !== taskId);
    const earlier = others.filter((other) => began(other, mine));
    const first = firstHold(earlier, files);
    if (first) {
      const line = clean(`Waiting. ${waitLine(first)}`, 300);
      if (landing.behind === line) return true;
      if (this.move(id, { files, behind: line }, line))
        this.deps.store.transaction(() => this.deps.threads().landingLine(taskId, line));
      return true;
    }
    const names = this.names(taskId);
    const unnamed =
      names && this.deps.store.recipeRunOf(taskId)?.origin === 'schedule'
        ? files.filter((file) => !sharedFile([file], names))
        : [];
    const other = firstHold(
      others.filter((entry) => entry.files !== null),
      unnamed,
    );
    if (other) {
      this.end(id, 'held', {
        reason: `It changed ${other.path}, which its plan did not name, and “${other.title}” works on that file.`,
      });
      return true;
    }
    if (landing.behind)
      this.move(
        id,
        { files, behind: null, until: later(this.deps.now(), policy.limits.minutes) },
        'Nothing goes first anymore. The gates start on the current base.',
      );
    else if (files.length !== landing.files?.length) this.move(id, { files });
    return false;
  }

  /** Whether a landing's time is up. It stands still while others go first. */
  private overdue(landing: Landing): boolean {
    const waits = landing.behind || (landing.line && !landing.line.turn);
    return !waits && this.deps.now() > landing.until;
  }

  /** What is left open when a landing's time is up. */
  private late(landing: Landing): string {
    const { minutes } = landing.policy.limits;
    if (landing.back)
      return `${landing.back.why} Taking the change back did not finish in ${minutes} minutes.${landing.back.pr ? ` Look at pull request #${landing.back.pr.number}.` : ''}`;
    if (landing.mergeCommit)
      return `The merge is done, and ${landing.step === 'deploy' ? 'the deploy' : 'the checks after it'} did not finish in ${minutes} minutes.`;
    if (landing.step === 'merge' && this.out(landing))
      return `GitHub did not say in ${minutes} minutes whether it merged pull request #${landing.pr?.number}. Look at it there.`;
    const unsent = this.memory.get(landing.id)?.unsent;
    return `It took longer than ${minutes} minutes.${unsent ? ` ${unsent}` : ''}`;
  }

  /** The landing's name on a write, with everything that may stop it read again at the last moment. */
  private confirmer(landing: Landing): LandingConfirmer {
    return {
      landingId: landing.id,
      onto: landing.back ? landing.back.onto : landing.onto,
      hold: () => {
        const current = this.records.get(landing.id);
        if (this.closed || !current || !running(current)) return 'The landing was stopped.';
        if (current.commit !== landing.commit) return 'The landing moved to another commit.';
        if (current.ending) return current.ending.reason;
        return this.overdue(current) ? this.late(current) : this.why(current);
      },
    };
  }

  private async gate(landing: Landing): Promise<void> {
    const { id, policy } = landing;
    const threads = this.deps.threads();
    const facts = threads.landingFacts(landing.taskId);
    if (!facts?.root) return this.end(id, 'held', { reason: 'The project folder is gone.' });
    if (facts.busy) return this.wait(id, THREAD_POLL_MS);
    if (facts.newest && facts.newest.state !== 'done')
      return this.end(id, 'held', {
        reason: 'The last turn in the thread did not finish, so nothing lands from it.',
      });
    // The parts of a plan each have fixes of their own, so together they can pass the limit.
    if (landingReaches(policy.level, 'merge') && landing.fixes > MERGING_REPAIRS)
      return this.end(id, 'held', {
        reason: `This change took ${landing.fixes} fixes, and one that merges by itself gets ${MERGING_REPAIRS} at most.`,
        failed: true,
      });
    if (!facts.copy)
      return this.end(id, 'held', { reason: "The thread's copy could not be read." });
    if (this.behind(landing, facts.copy.paths)) return this.wait(id, LINE_POLL_MS);
    const remote = landingReaches(policy.level, 'pull-request');
    if (remote) {
      if (!policy.repository)
        return this.end(id, 'held', {
          reason: `${policy.remote} is not a GitHub repository, so only landing on a branch works here.`,
        });
      if (!this.deps.effects().hasGh())
        return this.end(id, 'held', { reason: 'Install the GitHub CLI and sign in to it first.' });
    }
    const fault = await sandboxFault(this.deps.sandbox);
    if (fault) return this.holdProject(landing, noSandbox(fault));
    const own = new Set(
      this.deps.store
        .acceptanceAttempts(landing.taskId)
        .flatMap((attempt) => (attempt.state === 'published' ? [attempt.commit as string] : [])),
    );
    const from = await this.base(landing, facts, own);
    if ('refused' in from) return this.end(id, 'held', { reason: from.refused });
    if (from.moved) return this.advance(id);
    if (!facts.copy.files)
      return this.end(id, 'held', { reason: `Everything here is on ${policy.base} already.` });
    // The thread may have started something while the base was fetched.
    const now = threads.landingFacts(landing.taskId);
    if (!now?.copy || now.busy || now.copy.stamp.tree !== facts.copy.stamp.tree)
      return this.wait(id, 1000);

    const checks = this.landingChecks(policy, facts.checks);
    if (!checks.length && !facts.checks.length)
      return this.end(id, 'held', {
        reason:
          'No check runs on this change. Name one in the landing rules or turn one on in the thread.',
      });
    const writers = this.writers(landing, facts);
    const memory = this.remember(id);
    const { review } = facts;
    const waiting = facts.thread.pendingMerge;
    const joins = waiting !== undefined && waiting !== null && waiting.target === landing.branch;
    const carried = joins && !waiting.paths.length ? memory.reviewed : undefined;
    // A review of these files that left no usable answer would leave none a second time.
    if (!review && !carried && memory.asked === facts.copy.stamp.tree)
      return this.end(id, 'held', { reason: UNCOUNTED });
    if (
      review &&
      !review.findings &&
      policy.reviewer === 'other-family' &&
      writers.has(review.family)
    )
      return this.end(id, 'held', {
        reason: `${familyName[review.family]} reviewed this and also wrote part of it. The rules want a reviewer from another provider.`,
      });

    const branch = landing.branch ?? landingBranch(landing.title, id);
    let findings: Landing['findings'] = [];
    let measured = { files: 0, lines: 0, digest: '' };
    let first: (LandingStep & { why: string }) | undefined;
    const accepted = threads.landingAccept(landing.taskId, this.deps.identity(), {
      branch,
      ...(joins
        ? {}
        : {
            message: landingSubject(
              landing.title,
              repositoryPolicy(this.deps.store, landing.projectId).subjectMax,
            ),
          }),
      tree: facts.copy.stamp.tree,
      checks,
      extend: landing.branch && own.has(facts.copy.stamp.base) ? facts.copy.stamp.base : null,
      judge: ({ repository, commit }) => {
        const change = readChange(repository, from.commit, commit);
        const digest = changeDigest(change);
        measured = { files: change.files.length, lines: change.lines, digest };
        const judged = judgePush({
          repository,
          from: from.commit,
          commit,
          change,
          policy,
          commands: [...facts.checks, ...checks].flatMap((item) => [
            item.command,
            describeCheck(item, facts.scratch).resolved,
          ]),
          lists: this.lists(landing.projectId),
        });
        // What the rules keep for the person costs no turn, so they come before the review.
        if (judged.findings.length) {
          findings = judged.findings;
          return { held: heldLine(judged.findings, judged.more) };
        }
        if (review?.findings)
          first = {
            kind: 'fix',
            brief: reviewBrief(review.text),
            why: `The review left ${review.findings} open ${review.findings === 1 ? 'finding' : 'findings'}`,
          };
        else if (!review && digest !== carried)
          first = {
            kind: 'review',
            why: carried
              ? 'Taking the base in changed what the review read'
              : 'No review covers these exact files',
          };
        return first ? { first: first.why } : null;
      },
    });
    if ('refused' in accepted) {
      if (first) return this.repair(landing, facts, writers, first);
      return this.end(id, 'held', { reason: accepted.refused, findings });
    }
    memory.attempt = accepted.attempt.id;
    memory.tip = from.tip;
    memory.reviewed = measured.digest;
    // On a moved base an unchanged review carries over, and so does who gave it.
    if (review) memory.independent = !writers.has(review.family);
    memory.facts = {
      files: measured.files,
      lines: measured.lines,
      checks: accepted.attempt.requiredChecks.map(({ label }) => label),
      independent: memory.independent === true,
    };
    this.move(
      id,
      { state: 'checking', step: 'accept', branch, onto: from.commit },
      `Read ${count(measured.files, 'file')} and ${count(measured.lines, 'line')}. The rules let the change through, and the checks run on its exact commit.`,
      gateFacts(from.commit, this.authors(landing, facts), review),
    );
    // An attempt can end before its landing knows it. The next look reads the store.
    this.wait(id, THREAD_POLL_MS);
  }

  /**
   * The commit the change is read against: the newest one the base and the thread share, with
   * nothing but this thread's own commits on top. A thread whose last change merged starts from
   * that merge first.
   */
  private async base(
    landing: Landing,
    facts: LandingFacts,
    own: ReadonlySet<string>,
  ): Promise<{ commit: string; tip: string; moved?: boolean } | { refused: string }> {
    const { policy, taskId } = landing;
    const root = facts.root as string;
    const start = facts.copy?.stamp.base as string;
    const parent = (commit: string) =>
      git(root, ['rev-parse', '--verify', `${commit}^1`])
        .toString()
        .trim();
    if (!landingReaches(policy.level, 'pull-request')) {
      let commit = start;
      while (own.has(commit)) commit = parent(commit);
      return { commit, tip: commit };
    }
    const threads = this.deps.threads();
    const merged = this.records
      .ofThread(taskId)
      .findLast((entry) => entry.mergeCommit && entry.commit === start);
    const fetched = await threads.landingFetch(
      taskId,
      { remote: policy.remote, base: policy.base },
      (folder, tip) => {
        if (merged?.mergeCommit) {
          const line = git(folder, ['merge-base', merged.mergeCommit, tip]).toString().trim();
          return { tip, commit: '', others: 0, landed: line === merged.mergeCommit };
        }
        const commit = git(folder, ['merge-base', tip, start]).toString().trim();
        const mine = git(folder, ['rev-list', '--max-count=200', `${commit}..${start}`])
          .toString()
          .split('\n')
          .filter(Boolean);
        return { tip, commit, others: mine.filter((entry) => !own.has(entry)).length };
      },
    );
    if ('refused' in fetched) return { refused: fetched.refused };
    const { tip, commit, others, landed } = fetched.value as {
      tip: string;
      commit: string;
      others: number;
      landed?: boolean;
    };
    if (merged?.mergeCommit) {
      if (landed && threads.landingMoveBase(taskId, start, merged.mergeCommit)) {
        this.move(landing.id, { branch: null, commit: null, pr: null });
        return { commit: merged.mergeCommit, tip, moved: true };
      }
      return {
        refused: `This thread's last change merged, and ${policy.base} holds other files since. Start a new thread for the next one.`,
      };
    }
    if (others)
      return {
        refused: `The thread starts from ${others === 1 ? 'a commit' : `${others} commits`} that ${policy.remote}/${policy.base} does not have. Push or drop ${others === 1 ? 'it' : 'them'} first.`,
      };
    return { commit, tip };
  }

  /** The policy's checks as the thread's Accept runs them, less the ones the thread already runs. */
  private landingChecks(policy: LandingPolicy, own: readonly ChatCheck[]): ChatCheck[] {
    const known = new Set(own.map(({ command }) => command));
    return policy.checks.flatMap((entry, index) => {
      const command = commandWords(entry)?.join(' ') ?? entry;
      if (known.has(command)) return [];
      return [
        {
          id: `landing:${index + 1}`,
          label: clean(command, 80),
          kind: 'custom' as const,
          source: 'custom' as const,
          command,
          resolved: command,
          enabled: true,
          pin: null,
        },
      ];
    });
  }

  /**
   * One turn's worth of repair: a review, or a fix with its review. It counts against the policy
   * before it starts, and a provider without the room the policy keeps is never asked.
   */
  private repair(
    landing: Landing,
    facts: LandingFacts,
    writers: ReadonlySet<ChatFamily>,
    step: LandingStep & { why: string },
  ) {
    const { id, policy, taskId } = landing;
    const { why, ...wanted } = step;
    const hold = (reason: string, failed = false) =>
      this.end(id, 'held', { reason: `${why}. ${reason}`, failed });
    if (landing.repairs >= policy.limits.repairs)
      return hold(
        policy.limits.repairs
          ? `It used its ${policy.limits.repairs} ${policy.limits.repairs === 1 ? 'repair' : 'repairs'}.`
          : 'The rules allow no repair.',
        true,
      );
    if (wanted.kind === 'fix' && !fixesLeft(landing))
      return hold(`This change already had ${MERGING_REPAIRS} fixes.`, true);
    const independent = policy.reviewer === 'other-family';
    const { reviewer, fixer } = facts;
    if (independent && !reviewer)
      return hold('The crew has no reviewer, and the rules want one from another provider.');
    const reads = (reviewer ?? facts.thread.selection) as ChatModelSelection | null;
    const turns: ['reviewer' | 'fixer', ChatModelSelection | null][] = [['reviewer', reads]];
    if (wanted.kind === 'fix') turns.unshift(['fixer', reviewer ? fixer : reads]);
    const writes = new Set([...writers, ...(wanted.kind === 'fix' && fixer ? [fixer.family] : [])]);
    if (independent && reviewer && writes.has(reviewer.family))
      return hold(
        `${familyName[reviewer.family]} is the reviewer and also writes in this thread. The rules want a reviewer from another provider.`,
      );
    const floor = policy.limits.usageLeft;
    for (const [role, selection] of floor ? turns : []) {
      const left = selection && this.deps.threads().landingRoom(taskId, role, selection);
      const name = selection ? familyName[selection.family] : 'The provider';
      if (left === null)
        return hold(`${name} shows no usage reading, so there is no telling what a repair leaves.`);
      if (left < floor)
        return this.holdProject(
          landing,
          `${why}. ${name} has ${Math.floor(left)}% left, and the rules keep ${floor}%.`,
        );
    }
    const moved = this.move(
      id,
      {
        state: 'repairing',
        step: 'gate',
        repairs: landing.repairs + 1,
        fixes: landing.fixes + (wanted.kind === 'fix' ? 1 : 0),
        reason: null,
      },
      `${why}. Repair ${landing.repairs + 1} of ${policy.limits.repairs}: ${wanted.kind === 'fix' ? 'a fix, then a review' : 'a review'}.`,
    );
    if (!moved) return;
    this.remember(id).asked = wanted.kind === 'review' ? facts.copy?.stamp.tree : undefined;
    const refused = this.deps.threads().landingRepair(taskId, wanted);
    if (refused) return hold(`The repair did not start. ${refused}`);
    this.wait(id, THREAD_POLL_MS);
  }

  /** The Accept attempt ended, or still runs. */
  private async accepted(landing: Landing): Promise<void> {
    const { id } = landing;
    const memory = this.remember(id);
    const attempt = memory.attempt && this.deps.store.acceptanceAttempt(memory.attempt);
    if (!attempt) return this.end(id, 'held', { reason: 'The checks have no record.' });
    if (['reserved', 'checking', 'publishing'].includes(attempt.state))
      return this.wait(id, THREAD_POLL_MS);
    if (attempt.state === 'published' && attempt.commit) {
      const last = !landingReaches(landing.policy.level, 'pull-request');
      const moved = this.move(
        id,
        { state: last ? 'checking' : 'publishing', step: 'push', commit: attempt.commit },
        `The checks passed on ${short(attempt.commit)}, and it is on ${attempt.branch}.`,
        checkedFacts(attempt, landing.policy),
      );
      if (!moved) return;
      if (last) return this.end(id, 'landed', { reason: null });
      if (
        landingReaches(landing.policy.level, 'merge') &&
        memory.tip !== moved.onto &&
        !this.ahead(moved).length
      )
        return this.takeBase(moved);
      return this.step(moved);
    }
    const facts = this.deps.threads().landingFacts(landing.taskId);
    const failed = facts ? attemptRuns(facts.thread, attempt) : [];
    // A check the sandbox no longer holds did not run, and no fix of the code changes that.
    const fault = attempt.refusal === 'check-failed' && (await sandboxFault(this.deps.sandbox));
    if (fault) return this.holdProject(landing, noSandbox(fault));
    if (attempt.refusal === 'check-failed' && facts && failed.length)
      return this.repair(landing, facts, this.writers(landing, facts), {
        kind: 'fix',
        brief: checksBrief(failed),
        why: `${failed.map(({ label }) => label).join(', ')} failed`,
      });
    const words: Partial<Record<NonNullable<AcceptanceAttempt['refusal']>, string>> = {
      'check-failed': 'A check did not pass, and no output of it was kept.',
      'check-mutated': 'A check changed files, so what it passed on is not what would land.',
      'preparation-stale': 'The dependencies changed. Prepare them again.',
      'preparation-unsupported': 'The dependencies could not be copied for the checks.',
      'choice-changed': 'The checks or their permissions changed while they ran.',
      'publish-conflict': `${attempt.branch} was created or moved meanwhile.`,
      'process-unknown': "A check's process may still run.",
      'candidate-unsupported':
        'The project holds links or submodules, so no exact copy can be checked.',
    };
    this.end(id, 'held', {
      reason: (attempt.refusal && words[attempt.refusal]) ?? 'Accept did not finish.',
    });
  }

  /** Who wrote the change. Turns from before the thread's last merge wrote an earlier one. */
  private authors(landing: Landing, facts: LandingFacts): LandingFacts['writers'] {
    const since = this.records
      .ofThread(landing.taskId)
      .findLast((entry) => entry.mergeCommit)?.startedAt;
    return facts.writers.filter(({ startedAt }) => !since || startedAt > since);
  }

  private writers(landing: Landing, facts: LandingFacts): Set<ChatFamily> {
    return new Set(this.authors(landing, facts).map(({ family }) => family));
  }

  /**
   * Asks the person's own program at a gate, right before what it guards. Null lets it go on. The
   * landing can end meanwhile, which every step looks at again before it writes.
   */
  private async hook(
    landing: Landing,
    gate: LandingGate,
    onto: string,
    commit: string,
    merged = commit,
  ): Promise<string | null> {
    const { policy, projectId } = landing;
    const rules = this.records.organization()?.rules;
    const own = policy.hooks[gate];
    const theirs = rules?.landing.hooks?.[gate];
    const hooks = [
      ...(theirs
        ? [
            {
              hook: theirs,
              its: `The ${gate} hook of ${rules.organization}`,
              changed: `is not the file its rules name. Ask the people who look after ${theirs.path}.`,
            },
          ]
        : []),
      ...(own
        ? [
            {
              hook: own,
              its: `Your ${gate} hook`,
              changed: `is not the file you saved these rules with. Look at ${own.path}, then save the rules again.`,
            },
          ]
        : []),
    ];
    if (!hooks.length) return null;
    const path = this.deps.projectPath(projectId) as string;
    const { files } = readChange(path, onto, commit);
    const question = {
      landing: landing.id,
      title: landing.title,
      project: { name: this.deps.store.get<Project>('project', projectId)?.name ?? '', path },
      repository: policy.repository,
      base: policy.base,
      branch: landing.back ? landing.undo?.branch : landing.branch,
      onto,
      commit: merged,
      files: files.slice(0, HOOK_FILES).map((file) => file.path),
      fileCount: files.length,
      pullRequest: (landing.back ? landing.back.pr : landing.pr)?.url ?? null,
      workflow: gate === 'deploy' ? policy.workflow : null,
      takesBack: landing.back !== null,
      nightPass: !!this.passes.covers(projectId, policy),
      record: this.records.newest(projectId),
    };
    for (const { hook, its, changed } of hooks) {
      const stop = await this.hooks.ask(gate, hook, { its, changed }, question);
      if (stop) return stop;
      this.move(landing.id, {}, `${its} let it go on.`, hookFacts(hook));
    }
    return null;
  }

  /**
   * Has the scanner read the exact files of a commit. Null once it passed on that commit, or why
   * the change waits. Nothing else in the project stops. An answer holds for its own commit, so a
   * change that moved on to another base or was repaired is read again.
   */
  private async scanned(landing: Landing, onto: string, commit: string): Promise<string | null> {
    const { id, policy, projectId, scan } = landing;
    if (!policy.scanner) return null;
    if (scan?.commit === commit && scan.result === 'passed') return null;
    const path = this.deps.projectPath(projectId) as string;
    const { files } = readChange(path, onto, commit);
    const { stop, answered } = await this.hooks.scan(policy.scanner, path, commit, {
      landing: id,
      title: landing.title,
      project: { name: this.deps.store.get<Project>('project', projectId)?.name ?? '', path },
      onto,
      commit,
      files: files.slice(0, HOOK_FILES).map((file) => file.path),
      fileCount: files.length,
      takesBack: landing.back !== null,
    });
    const read: NonNullable<Landing['scan']> = {
      commit,
      tree: git(path, ['rev-parse', '--verify', `${commit}^{tree}`])
        .toString()
        .trim(),
      result: stop === null ? 'passed' : answered ? 'failed' : 'not-run',
    };
    this.move(
      id,
      { scan: read },
      `The scanner ${{ passed: 'passed', failed: 'did not pass', 'not-run': 'did not run' }[read.result]} on ${short(commit)}.`,
      scanFacts(policy.scanner, read),
    );
    return stop;
  }

  private async push(landing: Landing): Promise<void> {
    const { id, taskId, policy } = landing;
    const unread = await this.scanned(landing, landing.onto as string, landing.commit as string);
    if (unread) return this.end(id, 'held', { reason: unread });
    const stop = await this.hook(landing, 'push', landing.onto as string, landing.commit as string);
    if (stop) return this.end(id, 'held', { reason: stop });
    const result = await pushChatBranch(this.deps.threads().landingHost(this.confirmer(landing)), {
      taskId,
      branch: landing.branch as string,
      commit: landing.commit as string,
      remote: policy.remote,
      confirmed: true,
    });
    if (result.outcome !== 'applied' && result.outcome !== 'already-applied')
      return this.end(id, 'held', { reason: `The push did not go through. ${result.next ?? ''}` });
    const moved = this.move(
      id,
      { step: 'open' },
      `Pushed ${short(landing.commit)} to ${landing.branch} on ${policy.remote}.`,
    );
    if (moved) return this.step(moved);
  }

  private async openPull(landing: Landing): Promise<void> {
    const { id, taskId, policy } = landing;
    const opened = (next: Landing) => {
      if (next.ending || !landingReaches(policy.level, 'merge'))
        return this.end(id, 'landed', { reason: null });
      // A resumed landing already has its pull request. No new receipt will put it in line.
      if (!next.line && !this.inLine(next)) return;
      this.wait(next.id, GITHUB_POLL_MS);
    };
    if (landing.pr) {
      const moved = this.move(id, { state: 'waiting', step: 'checks' });
      if (moved) opened(moved);
      return;
    }
    const repo = policy.repository;
    if (!repo)
      return this.end(id, 'held', { reason: `${policy.remote} is not a GitHub repository.` });
    const facts = this.remember(id).facts ?? this.measured(landing);
    const title = landingSubject(
      landing.title,
      repositoryPolicy(this.deps.store, landing.projectId).subjectMax,
    );
    const body = pullRequestText(
      landing,
      facts,
      this.records.newest(landing.projectId),
      this.deps.store.recipeRunOf(landing.taskId)?.issue,
    );
    const effect = await this.write(landing, {
      target: {
        repo,
        branch: landing.branch,
        pr: null,
        headSha: landing.commit,
        baseRef: policy.base,
      },
      request: { kind: 'pr-open', title, body, draft: false },
    });
    if ('refused' in effect)
      return this.end(id, 'held', {
        reason: `The pull request did not open. ${effect.refused}`,
      });
    if (!this.records.get(id)?.pr)
      return this.end(id, 'held', { reason: 'GitHub did not say which pull request it opened.' });
    // The Changes tab reads the pull request from the thread's own push record.
    await openChatPullRequest(this.deps.threads().landingHost(), {
      taskId,
      branch: landing.branch as string,
      title,
      body,
    }).catch(() => null);
    const moved = this.move(id, { state: 'waiting', step: 'checks' });
    if (moved) opened(moved);
  }

  /** The size and checks of a commit this service accepted before a restart. */
  private measured(landing: Landing) {
    const root = this.deps.projectPath(landing.projectId) as string;
    const change = readChange(root, landing.onto as string, landing.commit as string);
    const attempt = this.deps.store
      .acceptanceAttempts(landing.taskId)
      .findLast((entry) => entry.commit === landing.commit);
    return {
      files: change.files.length,
      lines: change.lines,
      checks: attempt?.requiredChecks.map(({ label }) => label) ?? [],
      independent: landing.policy.reviewer === 'other-family',
    };
  }

  /** One confirmed write, and the record of it once it applied. */
  private async write(
    landing: Landing,
    write: { target: RemoteEffect['target']; request: RemoteEffectRequest },
  ): Promise<{ applied: RemoteEffect } | { refused: string; unknown: boolean }> {
    const result = await this.deps
      .effects()
      .submit({ taskId: landing.taskId, ...write }, this.confirmer(landing));
    const effect = result.data?.kind === 'remote-effect' ? result.data.effect : null;
    if (effect?.state === 'applied') return { applied: effect };
    return {
      refused:
        effect?.reason ??
        result.next ??
        'The write has no clear result. Check it under Changes, then start this again.',
      unknown: !!effect && unsettled(effect) && ownWrite(landing, effect),
    };
  }

  /** The landing's own newest write of a kind, read again on GitHub while its result is unknown. */
  private async sent(landing: Landing, kind: RemoteEffect['kind']): Promise<RemoteEffect | null> {
    const effects = this.deps.effects();
    const last = effects
      .list(landing.taskId)
      .findLast((effect) => effect.kind === kind && ownWrite(landing, effect));
    if (!last || !unsettled(last)) return null;
    await effects.reconcile({ effectId: last.id });
    return this.deps.store.remoteEffect(last.id) ?? null;
  }

  private target(landing: Landing): RemoteEffect['target'] {
    const pr = landing.pr as NonNullable<Landing['pr']>;
    return {
      repo: pr.repo,
      branch: landing.branch,
      pr: pr.number,
      headSha: landing.commit,
      baseRef: landing.policy.base,
    };
  }

  /** Reads what GitHub says of the pull request and does the one thing that follows. */
  private async checks(entered: Landing): Promise<void> {
    const landing = this.inLine(entered);
    if (!landing) return;
    const { id, policy } = landing;
    const turn = !!landing.line?.turn;
    const memory = this.remember(id);
    const target = this.target(landing);
    const again = () => this.wait(id, GITHUB_POLL_MS);
    const seen = await this.look(landing, target, turn);
    if ('held' in seen) return this.end(id, 'held', { reason: seen.held });
    if ('failed' in seen) return this.repairRemote(landing, seen.failed);
    if (seen.is === 'moved') return this.takeBase(landing);
    if (seen.is === 'in-line') return this.wait(id, LINE_POLL_MS);
    if (seen.is === 'again') return again();
    const merged = this.records.mergedOn(landing.projectId, this.deps.now());
    if (merged >= policy.limits.perDay)
      return this.end(id, 'held', {
        reason: `${merged} ${merged === 1 ? 'landing' : 'landings'} merged today, which is the limit.`,
      });
    const packages = await this.packages(landing);
    if ('reason' in packages) {
      if (++memory.silent < UNREAD_LIMIT) return again();
      return this.end(id, 'held', { reason: packages.reason });
    }
    const { findings, said } = packages;
    if (findings.length) {
      const listed = findings.slice(0, MAX_LANDING_FINDINGS);
      const reason = heldLine(listed, findings.length - listed.length);
      return this.end(id, 'held', { reason, findings: listed });
    }
    // A landing that goes on from an open pull request has no answer of the scanner of its own.
    const unread = policy.scanner
      ? await this.scanned(landing, landing.onto as string, landing.commit as string)
      : 'No scanner read this change, so its pull request waits for you.';
    if (unread) return this.end(id, 'held', { reason: unread });
    const unsent = this.log.required() ? await this.log.send() : null;
    memory.unsent = unsent;
    if (unsent) return again();
    const stop = await this.hook(
      landing,
      'merge',
      landing.onto as string,
      landing.commit as string,
    );
    if (stop) return this.end(id, 'held', { reason: stop });
    if (this.picked(landing))
      return this.end(id, 'held', {
        reason: `Every gate let it through, and it was picked for a spot check. Read pull request #${landing.pr?.number}, then press Try again to merge it.`,
        picked: true,
      });
    const moved = this.move(id, { step: 'merge' }, said);
    if (!moved) return;
    const effect = await this.write(moved, {
      target,
      request: {
        kind: 'merge',
        method: repositoryPolicy(this.deps.store, landing.projectId).mergeMethod,
        expectedHead: landing.commit as string,
      },
    });
    const now = this.records.get(id);
    if (!now || !running(now)) return;
    if (now.mergeCommit) return this.wait(id, GITHUB_POLL_MS);
    if ('applied' in effect)
      return this.end(id, 'held', { reason: 'GitHub did not name the commit it merged.' });
    if (effect.unknown) {
      this.move(
        id,
        {},
        `The merge went out and its answer did not come back. ${effect.refused} Nothing is sent again. The pull request says what happened.`,
      );
      return this.wait(id, GITHUB_POLL_MS);
    }
    // GitHub or the last look changed its mind. One more round reads why.
    if (!now.ending && ++memory.sent < 2) {
      this.move(id, { step: 'checks' }, `The merge did not go out. ${effect.refused}`);
      return again();
    }
    this.end(id, 'held', { reason: `The merge did not go through. ${effect.refused}` });
  }

  /**
   * Whether a person reads this change first, although every gate let it through. It is drawn last,
   * so nobody can know before that, and again for each new commit. A change that was picked stays
   * picked until the person starts it. What a repair wrote after that start they have not read.
   */
  private picked(landing: Landing): boolean {
    const { id, commit, policy } = landing;
    const { spotCheck } = policy.limits;
    if (!spotCheck || this.byHand(landing)) return false;
    const memory = this.remember(id);
    if (memory.drawn?.commit !== commit) {
      const draw = this.deps.draw ?? ((oneIn) => randomInt(oneIn) === 0);
      memory.drawn = { commit, picked: this.spotted(landing) || draw(spotCheck) };
    }
    return memory.drawn.picked;
  }

  /** The person started it, and no repair wrote to it since. */
  private readonly byHand = ({ startedBy, repairs }: Landing) => startedBy === 'person' && !repairs;

  /** Whether an earlier landing of the same change was picked for a spot check. */
  private spotted({ id, taskId }: Landing): boolean {
    const before = this.records.ofThread(taskId).filter((entry) => entry.id !== id);
    return before
      .slice(before.findLastIndex(({ mergeCommit }) => mergeCommit) + 1)
      .some(({ picked }) => picked);
  }

  /** The files that loops of the project take their work from, whatever state each loop is in. */
  private lists(projectId: string): Set<string> {
    const { store } = this.deps;
    return new Set(
      store.recipeSchedules(projectId).schedules.flatMap(({ recipeId, version }) => {
        const work = store.recipeVersion(recipeId, version)?.recipe.work;
        return work?.kind === 'checklist' ? [work.path] : [];
      }),
    );
  }

  /**
   * Asks GitHub's advisories about the packages of the exact commit that is to merge, where the
   * rules let new ones land on that answer. `said` is what the record keeps of it.
   */
  private async packages(
    landing: Landing,
  ): Promise<{ findings: LandingFinding[]; said?: string } | { reason: string }> {
    if (landing.policy.dependencies !== 'known') return { findings: [] };
    const root = this.deps.projectPath(landing.projectId) as string;
    const [onto, commit] = [landing.onto as string, landing.commit as string];
    const files = packageFiles(readChange(root, onto, commit), (oid) => sideText(root, oid));
    if (!files.length) return { findings: [] };
    const read = await this.deps.effects().packageChanges(this.target(landing).repo, onto, commit);
    if ('reason' in read) return read;
    const added = read.changes.filter((change) => change.added).length;
    return {
      findings: packageFindings(files, read.changes),
      said: `GitHub knows no hole in the ${count(added, 'package')} this adds.`,
    };
  }

  /**
   * What GitHub says of a pull request that is to merge: ready, or the one thing that keeps it. One
   * in line reads no further than its own checks, since the base moves with each merge ahead.
   */
  private async look(
    landing: Landing,
    target: RemoteEffect['target'],
    turn: boolean,
  ): Promise<
    { held: string } | { failed: string[] } | { is: 'ready' | 'again' | 'moved' | 'in-line' }
  > {
    const { base } = landing.policy;
    const memory = this.remember(landing.id);
    const effects = this.deps.effects();
    const unread = (reason: string) =>
      ++memory.unread < UNREAD_LIMIT ? ({ is: 'again' } as const) : { held: reason };
    const ready = await effects.mergeReadiness(target);
    if (ready.stop === 'computing') return { is: 'again' };
    if (ready.stop === 'unread' || !ready.tip)
      return unread(ready.reason ?? `GitHub does not say where ${base} is.`);
    memory.unread = 0;
    if (ready.stop === 'moved' || ready.stop === 'draft') return { held: ready.reason as string };
    // What merges is what was checked, so a base that moved goes into the change first.
    const onto = landing.back ? landing.back.onto : landing.onto;
    if (turn && (ready.stop === 'behind' || ready.stop === 'dirty' || ready.tip !== onto))
      return { is: 'moved' };
    const reviews = await effects.changesRequested(target);
    if ('reason' in reviews) return unread(reviews.reason);
    if (reviews.accounts.length)
      return { held: `${reviews.accounts.join(', ')} asked for changes on the pull request.` };
    const all = await effects.checksOn(target.repo, target.headSha as string);
    if ('reason' in all) return unread(all.reason);
    if (all.failed.length) return { failed: all.failed };
    if (!turn) return { is: all.pending ? 'again' : 'in-line' };
    if (ready.stop === 'checks' || all.pending) return { is: 'again' };
    if (ready.stop === 'blocked')
      return ++memory.blocked < BLOCKED_LIMIT
        ? { is: 'again' }
        : {
            held: `GitHub's rules on ${base} want something this landing cannot give, such as a person's review.`,
          };
    memory.blocked = 0;
    const waits = landingMerge(ready);
    return waits ? { held: waits } : { is: 'ready' };
  }

  /** Reads what a merge with no recorded answer came to. It is never sent again on a guess. */
  private async merging(landing: Landing): Promise<void> {
    const { id } = landing;
    const effect = await this.sent(landing, 'merge');
    if (!effect) {
      // Nothing went out before CrewKite closed, so every look starts over.
      const moved = this.move(id, { step: 'checks' });
      return moved ? this.step(moved) : undefined;
    }
    if (this.records.get(id)?.mergeCommit || unsettled(effect))
      return this.wait(id, GITHUB_POLL_MS);
    this.end(id, 'held', { reason: `The merge did not go through. ${effect.reason ?? ''}` });
  }

  private async repairRemote(landing: Landing, failed: readonly string[]): Promise<void> {
    const { repo, headSha } = this.target(landing);
    const logs = await this.deps.effects().failedLogs(repo, headSha as string, failed);
    const facts = this.deps.threads().landingFacts(landing.taskId);
    if (!facts || facts.busy) return this.wait(landing.id, THREAD_POLL_MS);
    return this.repair(landing, facts, this.writers(landing, facts), {
      kind: 'fix',
      brief: remoteBrief(logs),
      why: `${failed.slice(0, 4).join(', ')} failed on GitHub`,
    });
  }

  /** Merges the moved base into the thread's copy, which then goes through every gate again. */
  private async takeBase(landing: Landing): Promise<void> {
    const { id, policy, taskId } = landing;
    if (landing.updates >= UPDATE_LIMIT)
      return this.end(id, 'held', {
        reason: `${policy.base} moved ${UPDATE_LIMIT} times while this waited.`,
      });
    const facts = this.deps.threads().landingFacts(taskId);
    if (!facts || facts.busy) return this.wait(id, THREAD_POLL_MS);
    const result = await this.deps.threads().landingTakeBase(taskId, {
      remote: policy.remote,
      base: policy.base,
      fix: landing.repairs < policy.limits.repairs && fixesLeft(landing),
    });
    if (result.outcome !== 'applied' && result.reason === 'merge-conflicts')
      return this.end(id, 'held', {
        reason: `${policy.base} moved and conflicts with this change. It used its repairs.`,
        failed: true,
      });
    if (result.outcome !== 'applied')
      return this.end(id, 'held', {
        reason: `${policy.base} moved and could not go in. ${result.next ?? ''}`,
      });
    const conflicts = result.reason === 'merge-conflicts';
    const moved = this.move(
      id,
      {
        state: conflicts ? 'repairing' : 'checking',
        step: 'gate',
        updates: landing.updates + 1,
        ...(conflicts ? { repairs: landing.repairs + 1, fixes: landing.fixes + 1 } : {}),
      },
      conflicts
        ? `${policy.base} moved and conflicts with this change. A fix resolves it, then every gate runs again.`
        : `${policy.base} moved and went into the change. Every gate runs again.`,
    );
    if (moved) this.wait(id, conflicts ? THREAD_POLL_MS : 0);
  }

  /** Watches the checks of the merge itself. A red one stops the project's landings. */
  private async after(landing: Landing): Promise<void> {
    const { id, policy, taskId } = landing;
    const memory = this.remember(id);
    const mergeCommit = landing.mergeCommit as string;
    const { repo } = this.target(landing);
    const read = await this.deps.effects().checksOn(repo, mergeCommit);
    if ('reason' in read) {
      memory.unread++;
      return memory.unread >= UNREAD_LIMIT
        ? this.end(id, 'held', { reason: `The merge is done. ${read.reason}` })
        : this.wait(id, GITHUB_POLL_MS);
    }
    memory.unread = 0;
    if (read.failed.length)
      return this.broke(
        landing,
        `${read.failed.slice(0, 4).join(', ')} failed on ${policy.base} after the merge at ${short(mergeCommit)}.`,
      );
    const age = Date.parse(this.deps.now()) - Date.parse(landing.updatedAt);
    const deploys = policy.level === 'deploy' && !landing.ending;
    // A deploy goes out on a green base only, so it gives the first check more time to show up.
    const settles = deploys && !read.passed ? NO_CHECK_MS : SETTLE_MS;
    if (read.pending || age < settles) return this.wait(id, GITHUB_POLL_MS);
    // The thread's next change starts from the merge, so its files are never offered twice.
    if (!this.moved(landing.projectId, policy))
      await this.deps
        .threads()
        .landingFetch(taskId, { remote: policy.remote, base: policy.base }, () => true)
        .catch(() => null);
    try {
      this.deps.threads().landingMoveBase(taskId, landing.commit as string, mergeCommit);
    } catch {
      // The next landing of the thread tries again, and says so when it cannot.
    }
    if (!deploys) return this.end(id, 'landed', { reason: null });
    if (!read.passed)
      return this.end(id, 'held', {
        reason: `The merge is done and ${policy.workflow} did not start. No check passed on ${policy.base} after the merge, so nothing says it works. Start it yourself on GitHub.`,
      });
    const moved = this.move(
      id,
      { step: 'deploy' },
      `The checks passed on ${policy.base} after the merge.`,
    );
    if (moved) return this.step(moved);
  }

  private async deploy(landing: Landing): Promise<void> {
    const { id, policy } = landing;
    const memory = this.remember(id);
    const { repo } = this.target(landing);
    if (!landing.run) {
      const before = await this.sent(landing, 'dispatch');
      const stop =
        !before &&
        (await this.hook(
          landing,
          'deploy',
          landing.onto as string,
          landing.commit as string,
          landing.mergeCommit as string,
        ));
      if (stop)
        return this.end(id, 'held', {
          reason: `The merge is done and the deploy did not start. ${stop}`,
        });
      const effect = before
        ? { refused: before.reason ?? '', unknown: unsettled(before) }
        : await this.write(landing, {
            target: {
              repo,
              branch: null,
              pr: null,
              headSha: landing.mergeCommit,
              baseRef: policy.base,
            },
            request: { kind: 'dispatch', workflow: policy.workflow as string },
          });
      if (this.records.get(id)?.run || ('unknown' in effect && effect.unknown))
        return this.wait(id, GITHUB_POLL_MS);
      return this.end(id, 'held', {
        reason:
          'refused' in effect
            ? `The merge is done and the deploy did not start. ${effect.refused}`
            : 'GitHub did not say which run the deploy started.',
      });
    }
    const read = await this.deps.effects().workflowRun(repo, landing.run.id);
    if ('reason' in read) {
      memory.unread++;
      return memory.unread >= UNREAD_LIMIT
        ? this.end(id, 'held', { reason: `The deploy could not be read. ${read.reason}` })
        : this.wait(id, GITHUB_POLL_MS);
    }
    memory.unread = 0;
    if (read.status !== 'completed') return this.wait(id, GITHUB_POLL_MS);
    if (read.conclusion === 'success') return this.end(id, 'landed', { reason: null });
    this.broke(landing, `${policy.workflow} ended with ${read.conclusion ?? 'no result'}.`);
  }

  /** Something landed and broke. Nothing else of the project lands until the person looks. */
  private broke(landing: Landing, reason: string) {
    if (this.closed) return;
    const { id, policy } = landing;
    this.deps.store.transaction(() => {
      const current = this.records.get(id);
      if (!current || !running(current)) return;
      this.putPause(landing.projectId, 'landing', reason);
      const pass = this.passes.covers(landing.projectId, policy)?.takeBack && this.passes.current();
      if (!current.ending && pass) {
        this.backs.add(id);
        Object.assign(this.remember(id), { unread: 0, blocked: 0, sent: 0 });
        const now = this.deps.now();
        const next: Landing = {
          ...current,
          state: 'waiting',
          step: 'back',
          updatedAt: now,
          until: later(now, policy.limits.minutes),
          back: {
            since: pass.since,
            why: clean(reason, WHY_MAX),
            onto: null,
            commit: null,
            pr: null,
            mergeCommit: null,
            run: null,
          },
        };
        this.records.put(
          next,
          clean(
            `${reason} Landing is paused in this project. The night pass lets CrewKite take the change back.`,
            600,
          ),
        );
        this.show(next);
        queueMicrotask(() => this.kick(id));
        return;
      }
      this.finish(current, 'held', {
        reason: `${reason} Landing is paused in this project. Undo opens a pull request that takes the change back.`,
      });
    });
  }

  // The way back, for a night whose pass allows it.

  /**
   * Takes the landing's own merge back: a commit without the change, a pull request that passes
   * GitHub's checks, its merge, and the checks on the base after it. It does one part at a time and
   * reads each on GitHub before the next. Whatever it cannot do is left for the person, with the
   * project paused.
   */
  private async wayBack(landing: Landing): Promise<void> {
    const { id, taskId, policy, back } = landing;
    if (!back) return;
    const { base } = policy;
    const { repo } = this.target(landing);
    const effects = this.deps.effects();
    const memory = this.remember(id);
    const branch = landing.undo?.branch ?? landingBranch(landing.title, id, 'revert');
    const again = () => this.wait(id, GITHUB_POLL_MS);
    const left = (reason: string) =>
      this.end(id, 'held', {
        reason: `${back.why} CrewKite could not take the change back. ${reason}`,
      });
    const unread = (reason: string) => (++memory.unread < UNREAD_LIMIT ? again() : left(reason));

    if (!back.commit) {
      // A base that was broken before the merge stays broken without the change.
      const before = await effects.checksOn(repo, landing.onto as string);
      const now = await effects.checksOn(repo, landing.mergeCommit as string);
      if ('reason' in before) return unread(before.reason);
      if ('reason' in now) return unread(now.reason);
      memory.unread = 0;
      if (now.failed.length && now.failed.every((name) => before.failed.includes(name)))
        return left(`${now.failed.slice(0, 4).join(', ')} failed on ${base} before the merge too.`);
      const made = await this.deps
        .threads()
        .landingFetch(taskId, { remote: policy.remote, base }, (root, tip) => ({
          onto: tip,
          commit: this.revertCommit(landing, root, tip, branch).commit,
        }));
      if ('refused' in made) return left(made.refused);
      const moved = this.move(
        id,
        { back: { ...back, ...made.value }, undo: { branch, url: null } },
        `${branch} takes ${short(landing.mergeCommit)} back.`,
      );
      return moved ? this.step(moved) : undefined;
    }

    const head = { repo, branch, pr: null, headSha: back.commit };
    if (!back.pr) {
      const pushed = await this.once(landing, {
        target: { ...head, baseRef: null },
        request: {
          kind: 'push',
          remote: policy.remote,
          commit: back.commit,
          expectedRemote: null,
        },
      });
      if (pushed === 'open') return again();
      if (pushed !== 'done') return left(pushed.refused);
      const opened = await this.once(landing, {
        target: { ...head, baseRef: base },
        request: {
          kind: 'pr-open',
          title: revertSubject(landing, repositoryPolicy(this.deps.store, landing.projectId)),
          body: `${back.why}\n\nThis takes back pull request #${landing.pr?.number}, merged as ${landing.mergeCommit}. CrewKite opened it by itself, as the night pass allows, and merges it once the required checks pass.\n\n${recordLine(this.records.newest(landing.projectId))}`,
          draft: false,
        },
      });
      return opened === 'done' || opened === 'open' ? again() : left(opened.refused);
    }

    const { number } = back.pr;
    if (!back.mergeCommit) {
      const target = { ...head, pr: number, baseRef: base };
      // A merge whose answer got lost is read first. The pull request would only say it is closed.
      const out = this.newest(landing, 'merge', back.commit);
      if (out && unsettled(out)) {
        await effects.reconcile({ effectId: out.id });
        return again();
      }
      const seen = await this.look(landing, target, true);
      if ('held' in seen) return left(`Look at pull request #${number}. ${seen.held}`);
      if ('failed' in seen)
        return left(`${seen.failed.slice(0, 4).join(', ')} failed on pull request #${number}.`);
      if (seen.is === 'moved')
        return left(`${base} moved meanwhile. Merge pull request #${number} yourself.`);
      if (seen.is !== 'ready') return again();
      const merged = await this.once(landing, {
        target,
        request: {
          kind: 'merge',
          method: repositoryPolicy(this.deps.store, landing.projectId).mergeMethod,
          expectedHead: back.commit,
        },
      });
      // GitHub or the last look changed its mind. One more round reads why.
      return typeof merged === 'string' || (!merged.hook && ++memory.sent < 2)
        ? again()
        : left(`Pull request #${number} did not merge. ${merged.refused}`);
    }

    const done = `${back.why} Pull request #${number} took the change back`;
    const read = await effects.checksOn(repo, back.mergeCommit);
    if ('reason' in read)
      return ++memory.unread < UNREAD_LIMIT
        ? again()
        : this.end(id, 'held', { reason: `${done}. ${read.reason}` });
    memory.unread = 0;
    if (read.failed.length)
      return this.end(id, 'held', {
        reason: `${done}, and ${read.failed.slice(0, 4).join(', ')} still failed on ${base}.`,
      });
    const age = Date.parse(this.deps.now()) - Date.parse(landing.updatedAt);
    const settles = landing.run && !read.passed ? NO_CHECK_MS : SETTLE_MS;
    if (!back.run && (read.pending || age < settles)) return again();
    // A deploy that failed is made good by a deploy of the base as it was.
    if (landing.run && read.passed) {
      if (!back.run) {
        const started = await this.once(landing, {
          target: { repo, branch: null, pr: null, headSha: back.mergeCommit, baseRef: base },
          request: { kind: 'dispatch', workflow: policy.workflow as string },
        });
        return typeof started === 'string'
          ? again()
          : this.end(id, 'held', {
              reason: `${done}. ${policy.workflow} did not start again. ${started.refused}`,
            });
      }
      const run = await effects.workflowRun(repo, back.run.id);
      if ('reason' in run)
        return ++memory.unread < UNREAD_LIMIT
          ? again()
          : this.end(id, 'held', { reason: `${done}. ${run.reason}` });
      if (run.status !== 'completed') return again();
      if (run.conclusion !== 'success')
        return this.end(id, 'held', {
          reason: `${done}, and ${policy.workflow} ended with ${run.conclusion ?? 'no result'} again.`,
        });
    }
    this.end(id, 'held', {
      reason: `${done}. ${read.passed ? `The checks on ${base} pass again` : `No check ran on ${base} after it`}${back.run ? `, and ${policy.workflow} deployed it` : ''}. Landing stays paused in this project until you look.`,
    });
  }

  /**
   * Makes one write of the way back, once. One that went out with no clear answer is read, and it
   * is never sent again on a guess.
   */
  private async once(
    landing: Landing,
    write: { target: RemoteEffect['target']; request: RemoteEffectRequest },
  ): Promise<'done' | 'open' | { refused: string; hook?: true }> {
    const effects = this.deps.effects();
    const last = this.newest(landing, write.request.kind, write.target.headSha);
    if (last?.state === 'applied') return 'done';
    // The answer can arrive before the pass comes back. Only a merge has a second try.
    if (last?.state === 'refused' && write.request.kind !== 'merge')
      return { refused: last.reason ?? '' };
    if (last && unsettled(last)) {
      await effects.reconcile({ effectId: last.id });
      const now = this.deps.store.remoteEffect(last.id);
      if (!now || unsettled(now)) return 'open';
      return now.state === 'applied' ? 'done' : { refused: now.reason ?? '' };
    }
    const gate = ({ push: 'push', merge: 'merge', dispatch: 'deploy' } as const)[
      write.request.kind as 'push' | 'merge' | 'dispatch'
    ];
    const back = landing.back as NonNullable<Landing['back']>;
    const unread =
      (gate === 'push' || gate === 'merge') &&
      (await this.scanned(
        this.records.get(landing.id) ?? landing,
        back.onto as string,
        back.commit as string,
      ));
    if (unread) return { refused: unread, hook: true };
    const stop =
      gate &&
      (await this.hook(
        landing,
        gate,
        back.onto as string,
        back.commit as string,
        write.target.headSha as string,
      ));
    if (stop) return { refused: stop, hook: true };
    const made = await this.write(landing, write);
    if ('applied' in made) return 'done';
    return made.unknown ? 'open' : { refused: made.refused };
  }

  private newest(
    landing: Landing,
    kind: RemoteEffect['kind'],
    headSha: string | null,
  ): RemoteEffect | undefined {
    return this.deps
      .effects()
      .list(landing.taskId)
      .findLast(
        (effect) =>
          effect.kind === kind && effect.target.headSha === headSha && ownWrite(landing, effect),
      );
  }

  // The record.

  /**
   * Reads the project's record again and compares it with what its pull requests say. The database
   * is a file that any program of the person can write, and GitHub keeps its copy of the newest
   * fingerprint out of that program's easy reach.
   */
  async checkRecord({ projectId }: Payload<'ReadLandingRecord'>): Promise<CommandResult> {
    if (!this.deps.store.get('project', projectId)) return NO_PROJECT;
    const { wrote, ...check } = this.records.check(projectId);
    const pulls: LandingRecordCheck['pulls'] = [];
    const opened = check.broken ? [] : this.records.opened(projectId, MAX_RECORD_PULLS);
    while (opened.length)
      pulls.push(
        ...(await Promise.all(
          opened.splice(0, PULLS_AT_ONCE).map(async ({ id: landingId, pr }) => {
            const { repo, number, url } = pr as NonNullable<Landing['pr']>;
            const read = await this.deps.effects().pullText(repo, number);
            const named = 'text' in read ? namedLine(read.text) : null;
            const says: LandingRecordCheck['pulls'][number]['says'] =
              'reason' in read
                ? 'unread'
                : !named
                  ? 'none'
                  : wrote.get(named) === landingId
                    ? 'same'
                    : 'other';
            return { landingId, number, url, says };
          }),
        )),
      );
    return { outcome: 'applied', data: { kind: 'landing-record', ...check, pulls } };
  }

  // Undo.

  /**
   * Opens a pull request that takes a merged landing back. The person's click confirms the push
   * and the pull request, and a person merges it.
   */
  async undo({ landingId }: Payload<'UndoLanding'>): Promise<CommandResult> {
    const landing = this.records.get(landingId);
    if (!landing) return blocked('landing-not-found', 'Read the landings again.');
    if (!landing.mergeCommit || !landing.onto || !landing.pr)
      return blocked('landing-not-merged', 'Nothing merged. Close its pull request on GitHub.');
    if (landing.back && running(landing))
      return blocked('landing-undo-running', 'CrewKite takes this change back already.');
    if (landing.undo?.url)
      return blocked('landing-undone', `The undo is already open at ${landing.undo.url}.`);
    if (!this.deps.store.get('task', landing.taskId))
      return blocked('task-not-found', 'The thread is deleted. Revert the merge on GitHub.');
    if (this.undoing.has(landingId))
      return blocked('landing-undo-running', 'The undo is on its way.');
    this.undoing.add(landingId);
    try {
      return await this.takeBack(landing);
    } finally {
      this.undoing.delete(landingId);
    }
  }

  private async takeBack(landing: Landing): Promise<CommandResult> {
    const { taskId, policy } = landing;
    const { repo } = this.target(landing);
    const branch = landing.undo?.branch ?? landingBranch(landing.title, landing.id, 'revert');
    const threads = this.deps.threads();
    const made = await threads.landingFetch(
      taskId,
      { remote: policy.remote, base: policy.base },
      (root, tip) => this.revertCommit(landing, root, tip, branch),
    );
    if ('refused' in made) return blocked('landing-undo-refused', made.refused);
    const { commit, subject } = made.value;
    this.deps.store.transaction(() => {
      const current = this.records.get(landing.id) as Landing;
      this.records.put(
        { ...current, undo: { branch, url: null } },
        `You asked for an undo. ${branch} takes ${short(landing.mergeCommit)} back.`,
      );
    });
    const effects = this.deps.effects();
    const write = async (
      target: RemoteEffect['target'],
      request: RemoteEffectRequest,
    ): Promise<RemoteEffect | CommandResult> => {
      const result = await effects.submit({ taskId, target, request });
      const effect = result.data?.kind === 'remote-effect' ? result.data.effect : null;
      return effect?.state === 'applied' ? effect : result;
    };
    const pushed = await write(
      { repo, branch, pr: null, headSha: commit, baseRef: null },
      { kind: 'push', remote: policy.remote, commit, expectedRemote: null },
    );
    if (!('state' in pushed)) return pushed;
    const opened = await write(
      { repo, branch, pr: null, headSha: commit, baseRef: policy.base },
      {
        kind: 'pr-open',
        title: subject,
        body: `Takes back pull request #${landing.pr?.number}, merged as ${landing.mergeCommit}. It merges nothing by itself.`,
        draft: false,
      },
    );
    if (!('state' in opened)) return opened;
    const url = `https://${repo.host}/${repo.owner}/${repo.name}/pull/${opened.observed?.created?.pr}`;
    this.deps.store.transaction(() => {
      const current = this.records.get(landing.id) as Landing;
      this.records.put({ ...current, undo: { branch, url } }, `Opened the undo at ${url}.`);
      threads.landingLine(taskId, `Opened a pull request that takes this change back: ${url}`);
    });
    return this.answer(landing.projectId, taskId);
  }

  /**
   * The commit whose files the merge changed by this landing alone. It is the merge's parent, or
   * the base the gates read when GitHub rebased several commits. Someone's push can slip in right
   * before the merge, and an undo must leave that push in.
   */
  private beforeMerge(landing: Landing, root: string, parent: string): string {
    const onto = landing.onto as string;
    try {
      const own = changeDigest(readChange(root, onto, landing.commit as string));
      for (const commit of new Set([parent, onto]))
        if (changeDigest(readChange(root, commit, landing.mergeCommit as string)) === own)
          return commit;
    } catch {
      // The landed commit is gone with its branch, or a side does not read.
    }
    throw new Error('The merge cannot be matched to what this landing changed. Revert it by hand.');
  }

  /** The commit on the base's tip with the landing's change taken out, on a new local branch. */
  private revertCommit(landing: Landing, root: string, tip: string, branch: string) {
    const merge = landing.mergeCommit as string;
    const say = (args: string[], input?: string, identity?: Parameters<typeof git>[3]) =>
      git(root, args, input, identity).toString().trim();
    if (say(['merge-base', merge, tip]) !== merge)
      throw new Error(`${landing.policy.base} does not hold the merge any more.`);
    const before = this.beforeMerge(landing, root, say(['rev-parse', `${merge}^1`]));
    let tree: string;
    try {
      tree = say([
        'merge-tree',
        '--write-tree',
        '--no-messages',
        `--merge-base=${merge}`,
        tip,
        before,
      ]);
    } catch {
      throw new Error('Later changes touch the same lines. Revert it by hand.');
    }
    if (tree === say(['rev-parse', `${tip}^{tree}`]))
      throw new Error('The change is already taken back.');
    const policy = repositoryPolicy(this.deps.store, landing.projectId);
    const subject = revertSubject(landing, policy);
    try {
      const checked = checkCommit(policy, {
        message: `${subject}\n\nThis reverts commit ${merge}.\n`,
        destinationRef: `refs/heads/${branch}`,
        identity: commitIdentity(policy, root, this.deps.identity()),
      });
      const commit = say(['commit-tree', tree, '-p', tip], checked.message, {
        ...checked.identity,
        at: this.deps.now(),
      });
      say(['update-ref', '--no-deref', `refs/heads/${branch}`, commit]);
      return { commit, subject };
    } catch (error) {
      if (error instanceof PolicyRefused) throw new Error(error.violation.message);
      throw error;
    }
  }
}

const NO_PROJECT = blocked('project-not-found', 'Add the project, then try again.');
/** What the morning's report says of the scanner. A change that did not come that far says nothing. */
function scanWords({ policy, scan, pr }: Landing): string {
  if (scan)
    return {
      passed: ' Scanner: passed.',
      failed: ' Scanner: failed.',
      'not-run': ' Scanner: did not run.',
    }[scan.result];
  return pr && !policy.scanner ? ' Scanner: none set up.' : '';
}

const LEVEL_WORDS: Record<LandingPolicy['level'], string> = {
  off: 'nowhere',
  branch: 'a local branch',
  'pull-request': 'a pull request',
  merge: 'a merge',
  deploy: 'a deploy',
};
const STARTED: Record<Landing['startedBy'], string> = {
  thread: 'The thread finished',
  person: 'You started it',
  pass: 'The night pass covers this finished work',
};
const sameLoop = (one: NightPassLoop, two: NightPassLoop) =>
  one.recipeId === two.recipeId && one.versionHash === two.versionHash;
const waitingLine = (ahead: number) => `In line to merge, behind ${count(ahead, 'other change')}.`;
const takenBack = (back: NonNullable<Landing['back']>) =>
  `Pull request #${back.pr?.number} had taken the change back already.`;
const running = (landing: Landing) => RUNNING_LANDING.includes(landing.state);
const revertSubject = ({ title }: Landing, { subjectMax }: { subjectMax: number }) =>
  clean(`revert: ${plainTitle(title)}`, subjectMax);
const named = (repository: GitHubRepository | null) =>
  repository
    ? `${repository.host === 'github.com' ? '' : `${repository.host}/`}${repository.owner}/${repository.name}`
    : 'no GitHub repository';
const same = (left: GitHubRepository | null, right: GitHubRepository | null) =>
  left && right ? sameRepository(left, right) : left === right;
/** A write that went out and has no result on record. */
const unsettled = ({ state }: RemoteEffect) => state === 'sent' || state === 'unknown';
const ownWrite = (landing: Landing, { confirmation }: RemoteEffect) =>
  confirmation?.by === 'landing' && confirmation.landingId === landing.id;
const later = (at: string, minutes: number) =>
  new Date(Date.parse(at) + minutes * 60_000).toISOString();

/** Whether the change may have one more fix. The rules below a merge count repairs alone. */
const fixesLeft = ({ policy, fixes }: Landing) =>
  !landingReaches(policy.level, 'merge') || fixes < MERGING_REPAIRS;

/** Why the organization of this computer does not let these rules be saved, or null. */
function overRules(policy: LandingPolicy, organization: OrganizationRead | null): string | null {
  if (!organization?.rules) return organization?.problem ?? null;
  const over = overOrganization(policy, organization.rules);
  return over.length
    ? `${organization.rules.organization} sets rules on this computer that these are looser than. ${over.map(({ label, says }) => `${label}: ${says}`).join('. ')}.`
    : null;
}

/** Whether a commit the first policy let through met the second one's gates too. */
function sameGates(first: LandingPolicy, second: LandingPolicy): boolean {
  const gates = ({ level: _l, workflow: _w, scheduled: _s, limits, ...rest }: LandingPolicy) =>
    policyDigest({
      ...rest,
      level: 'branch',
      workflow: null,
      scheduled: false,
      hooks: NO_LANDING_HOOKS,
      limits: { ...limits, repairs: 0, minutes: 5, perDay: 1, usageLeft: 0, spotCheck: 0 },
    });
  return gates(first) === gates(second);
}
