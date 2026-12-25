import {
  type AcceptanceAttempt,
  type ChatCheck,
  type ChatFamily,
  type ChatLanding,
  type ChatModelSelection,
  type Command,
  type CommandResult,
  commandWords,
  familyName,
  type Landing,
  type LandingPause,
  type LandingPolicy,
  type LandingRead,
  type LandingState,
  landingLoosens,
  landingReaches,
  type RemoteEffect,
  type RemoteEffectRequest,
  RUNNING_LANDING,
  type Task,
  type WebhookEventKind,
} from '@crewkite/contracts';
import { describe as describeCheck } from '../chat/checks.ts';
import { openChatPullRequest, pushChatBranch } from '../chat/git.ts';
import {
  attemptRuns,
  type LandingFacts,
  type LandingStep,
  type LandingThreads,
} from '../chat/landing-port.ts';
import type { ChatService } from '../chat/service.ts';
import { type LandingConfirmer, landingMerge, type RemoteEffects } from '../github/effects.ts';
import { checkCommit, PolicyRefused, repositoryPolicy } from '../github/policy.ts';
import { commitIdentity, type GitIdentitySource } from '../host/publication.ts';
import { git } from '../host/source.ts';
import type { Schedule } from '../host/worker.ts';
import { checkCommandProblem } from '../recipes/checks.ts';
import type { Store } from '../store/index.ts';
import { changeDigest, readChange, sideText } from './change.ts';
import { clean, heldLine, judgeChange, namedFiles } from './gate.ts';
import { LandingRecords, policyDigest } from './records.ts';
import {
  checksBrief,
  count,
  landedLine,
  landingBranch,
  landingSubject,
  plainTitle,
  pullRequestText,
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
// write leaves this computer. What it cannot tell apart from a problem is held for the person.

type Payload<C extends Command['command']> = Extract<Command, { command: C }>['payload'];
export type LandingCommand = Extract<
  Command,
  {
    command:
      | 'ReadLanding'
      | 'SetLandingPolicy'
      | 'StartLanding'
      | 'StopLanding'
      | 'PauseLanding'
      | 'ResumeLanding';
  }
>;

/** The landing commands that change something. Each checks its own project or thread. */
export const landingMutations: readonly string[] = [
  'SetLandingPolicy',
  'StartLanding',
  'StopLanding',
  'PauseLanding',
  'ResumeLanding',
];

/** How often a landing that waits on the thread looks again, on top of the endings it hears. */
const THREAD_POLL_MS = 15_000;
/** How often a landing that waits on GitHub reads it. */
const GITHUB_POLL_MS = 30_000;
/** GitHub starts a commit's checks a little after the merge. Before this, none means not yet. */
const SETTLE_MS = 90_000;
/** Reads in a row that fail before a landing stops waiting for GitHub to answer. */
const UNREAD_LIMIT = 5;
/** GitHub can say blocked for a moment after its checks turn green. This many in a row is an answer. */
const BLOCKED_LIMIT = 3;
/** Times one landing takes a moved base in. A base that moves more often than that needs a queue. */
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
const WROTE = 'You wrote in the thread. The next finished change starts a new landing.';
const CHANGED_POLICY = 'The landing rules changed while this ran.';

export type LandingServiceDeps = {
  store: Store;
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
  schedule: Schedule;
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
  facts?: { files: number; lines: number; checks: string[]; independent: boolean };
  unread: number;
  blocked: number;
  sent: number;
  cancel?: () => void;
};

type Hold = Pick<Landing, 'reason'> & Partial<Pick<Landing, 'findings'>>;
const UNCOUNTED =
  'The review of these files did not end with a count of findings, or the copy was too large to date it. Read it in the thread.';

export class LandingService {
  readonly records: LandingRecords;
  private readonly deps: LandingServiceDeps;
  private readonly memory = new Map<string, Memory>();
  private readonly working = new Set<string>();
  private readonly again = new Set<string>();
  private readonly undoing = new Set<string>();
  private closed = false;

  constructor(deps: LandingServiceDeps) {
    this.deps = deps;
    this.records = new LandingRecords(deps.store);
  }

  // What the controller tells it.

  /** A piece of work in the thread ended. A finished one may start a landing. */
  heard(event: { kind: WebhookEventKind; taskId: string }) {
    if (this.closed) return;
    const running = this.records.running(event.taskId);
    if (running) return this.kick(running.id);
    if (event.kind === 'finished') this.begin(event.taskId, 'thread');
  }

  attemptEnded(attempt: AcceptanceAttempt) {
    const running = this.records.running(attempt.taskId);
    if (running && this.memory.get(running.id)?.attempt === attempt.id) this.kick(running.id);
  }

  /** The person deleted the thread. Its record stays with the project. */
  threadGone(taskId: string) {
    const running = this.records.running(taskId);
    if (running && !this.deps.store.get('task', taskId))
      this.end(running.id, 'stopped', { reason: 'The thread was deleted.' });
  }

  /**
   * After a restart only a landing that just reads GitHub goes on. Anything else may have been
   * cut off halfway, so it is held and the person starts it again.
   */
  recover() {
    for (const landing of this.records.allRunning()) {
      const reads =
        landing.step === 'checks' ||
        landing.step === 'after' ||
        (landing.step === 'deploy' && landing.run !== null);
      if (reads) this.wait(landing.id, GITHUB_POLL_MS);
      else
        this.end(landing.id, 'held', {
          reason: `CrewKite closed while this was at the ${landing.step} step. Start it again.`,
        });
    }
  }

  close() {
    this.closed = true;
    for (const { cancel } of this.memory.values()) cancel?.();
    this.memory.clear();
  }

  // Commands. Each runs inside the command's transaction.

  command(command: LandingCommand): CommandResult {
    switch (command.command) {
      case 'ReadLanding':
        return this.read(command.payload);
      case 'SetLandingPolicy':
        return this.setPolicy(command.payload);
      case 'StartLanding':
        return this.start(command.payload.taskId);
      case 'StopLanding':
        return this.stop(command.payload.taskId);
      case 'PauseLanding':
        return this.pause(command.payload.projectId);
      case 'ResumeLanding':
        return this.resume(command.payload.projectId);
    }
  }

  private read({ projectId, taskId }: Payload<'ReadLanding'>): CommandResult {
    if (!this.deps.store.get('project', projectId)) return NO_PROJECT;
    return this.answer(this.records.read(projectId, taskId));
  }

  private answer(read: LandingRead): CommandResult {
    return { outcome: 'applied', data: { kind: 'landing', ...read } };
  }

  private setPolicy({ projectId, policy, confirm }: Payload<'SetLandingPolicy'>): CommandResult {
    const root = this.deps.projectPath(projectId);
    if (!this.deps.store.get('project', projectId) || !root) return NO_PROJECT;
    const { policy: now } = this.records.policy(projectId);
    if (landingLoosens(now, policy)) {
      const refused = this.whileTurnsRun();
      if (refused) return refused;
      if (landingReaches(policy.level, 'merge') && confirm !== 'explicit')
        return blocked(
          'landing-not-confirmed',
          `This lets changes ${policy.level === 'deploy' ? 'merge and deploy' : 'merge'} with no person reading them. Confirm it to save.`,
        );
    }
    for (const command of policy.checks) {
      const problem = checkCommandProblem(command, root);
      if (problem) return blocked('landing-check-refused', `${clean(command, 80)}: ${problem}`);
    }
    this.records.putPolicy(projectId, policy, this.deps.now());
    // A landing under the old rules ends now, so none goes on past what the person just saved.
    const digest = policyDigest(policy);
    for (const landing of this.records.allRunning())
      if (landing.projectId === projectId && landing.policyDigest !== digest)
        this.finish(landing, 'held', { reason: CHANGED_POLICY });
    return this.answer(this.records.read(projectId));
  }

  /**
   * A model with a shell runs as the person, so it could reach the same command. Letting more
   * through waits until no turn runs. Letting less through never does.
   */
  private whileTurnsRun(): CommandResult | null {
    return this.deps.threads().turnsRunning()
      ? blocked(
          'turns-running',
          'A model turn is running. Let it finish or stop it, then do this again.',
        )
      : null;
  }

  private start(taskId: string): CommandResult {
    const task = this.deps.store.get<Task>('task', taskId);
    if (!task) return blocked('task-not-found', 'Choose a registered task.');
    if (this.records.running(taskId))
      return blocked('landing-running', 'A landing already runs in this thread.');
    return (
      this.whileTurnsRun() ??
      this.open(taskId, 'person') ??
      this.answer(this.records.read(task.projectId, taskId))
    );
  }

  private stop(taskId: string): CommandResult {
    const task = this.deps.store.get<Task>('task', taskId);
    if (!task) return blocked('task-not-found', 'Choose a registered task.');
    const running = this.records.running(taskId);
    const reason = 'You stopped it.';
    if (running) this.finish(running, 'stopped', { reason });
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
    return this.answer(this.records.read(task.projectId, taskId));
  }

  private pause(projectId: string | null): CommandResult {
    if (projectId && !this.deps.store.get('project', projectId)) return NO_PROJECT;
    this.putPause(projectId ?? 'all', 'person', 'You paused landing.');
    for (const landing of this.records.allRunning())
      if (!projectId || landing.projectId === projectId)
        this.finish(landing, 'held', { reason: 'You paused landing.' });
    return projectId ? this.answer(this.records.read(projectId)) : { outcome: 'applied' };
  }

  private resume(projectId: string | null): CommandResult {
    if (projectId && !this.deps.store.get('project', projectId)) return NO_PROJECT;
    const refused = this.whileTurnsRun();
    if (refused) return refused;
    this.records.clearPause(projectId ?? 'all');
    return projectId ? this.answer(this.records.read(projectId)) : { outcome: 'applied' };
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
    if (by === 'thread' && (thread.landing?.state === 'stopped' || facts.busy))
      return blocked('landing-kept-out', 'You keep this thread out of landing.');
    if (by === 'thread' && run?.origin === 'schedule' && !policy.scheduled)
      return blocked('landing-scheduled', 'Scheduled runs do not land in this project.');
    if (facts.busy) return blocked('thread-busy', 'Wait for the thread to finish.');
    if (!facts.copy)
      return blocked('no-changes', 'The thread has no copy that reads whole. Ask for a change.');
    const last = this.records.ofThread(taskId).findLast((entry) => entry.branch !== null);
    const goesOn =
      last && !last.mergeCommit && last.commit && last.commit === thread.base ? last : null;
    if (!facts.copy.files && !thread.pendingMerge) {
      if (by === 'thread' || !goesOn || !sameGates(goesOn.policy, policy))
        return blocked('no-changes', 'Nothing in this thread waits to land.');
    }
    const at = this.deps.now();
    const resumed = !facts.copy.files && !thread.pendingMerge;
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
      updates: 0,
      branch: goesOn?.branch ?? null,
      onto: resumed ? (goesOn?.onto ?? null) : null,
      commit: resumed ? (goesOn?.commit ?? null) : null,
      pr: goesOn?.pr ?? null,
      mergeCommit: null,
      run: null,
      reason: null,
      findings: [],
      undo: null,
    };
    this.records.put(
      landing,
      `${by === 'person' ? 'You started it' : 'The thread finished'}. It may go as far as ${LEVEL_WORDS[policy.level]}.`,
    );
    this.show(landing);
    this.memory.set(landing.id, { unread: 0, blocked: 0, sent: 0 });
    queueMicrotask(() => this.kick(landing.id));
    return null;
  }

  private shown(landing: Landing): ChatLanding {
    return {
      id: landing.id,
      state: landing.state,
      level: landing.policy.level,
      at: landing.updatedAt,
      reason: landing.reason,
      commit: landing.mergeCommit ?? landing.commit,
      url: landing.run?.url ?? landing.pr?.url ?? null,
    };
  }

  private show(landing: Landing) {
    this.deps.threads().showLanding(landing.taskId, this.shown(landing));
  }

  /** Saves a step of a landing that still runs. Null means it ended meanwhile. */
  private move(id: string, patch: Partial<Landing>, text?: string): Landing | null {
    return this.deps.store.transaction(() => {
      const current = this.records.get(id);
      if (this.closed || !current || !running(current)) return null;
      const next = { ...current, ...patch, updatedAt: this.deps.now() };
      this.records.put(next, text && clean(text, 600));
      this.show(next);
      return next;
    });
  }

  private end(id: string, state: Extract<LandingState, 'landed' | 'held' | 'stopped'>, why: Hold) {
    if (this.closed) return;
    this.deps.store.transaction(() => {
      const current = this.records.get(id);
      if (current && running(current)) this.finish(current, state, why);
    });
  }

  /** Ends a landing inside the caller's transaction, with one line in the thread. */
  private finish(
    landing: Landing,
    state: Extract<LandingState, 'landed' | 'held' | 'stopped'>,
    why: Hold,
  ) {
    const memory = this.memory.get(landing.id);
    memory?.cancel?.();
    this.memory.delete(landing.id);
    const ended: Landing = {
      ...landing,
      state,
      updatedAt: this.deps.now(),
      reason: why.reason && clean(why.reason, 300),
      findings: why.findings ?? [],
    };
    const line =
      state === 'landed'
        ? landedLine(ended)
        : `Landing ${state === 'held' ? 'is held for you' : 'stopped'}. ${ended.reason ?? ''}`.trim();
    this.records.put(ended, clean(line, 600));
    const threads = this.deps.threads();
    this.show(ended);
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
    const fresh = { unread: 0, blocked: 0, sent: 0 };
    this.memory.set(id, fresh);
    return fresh;
  }

  private wait(id: string, milliseconds: number) {
    if (this.closed) return;
    const memory = this.remember(id);
    memory.cancel?.();
    memory.cancel = this.deps.schedule(() => this.kick(id), milliseconds);
  }

  private async advance(id: string): Promise<void> {
    const landing = this.records.get(id);
    if (!landing || !running(landing)) return;
    const stop = this.why(landing);
    if (stop) return this.end(id, 'held', { reason: stop });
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
      case 'merge':
        return this.checks(landing);
      case 'after':
        return this.after(landing);
      case 'deploy':
        return this.deploy(landing);
    }
  }

  /** What ends a landing whatever its step: the policy, a pause, its time or the person. */
  private why(landing: Landing): string | null {
    const { policy } = this.records.policy(landing.projectId);
    if (policyDigest(policy) !== landing.policyDigest) return CHANGED_POLICY;
    const paused = this.records.pause(landing.projectId);
    if (paused) return PAUSED[paused.by];
    if (this.deps.now() > landing.until)
      return landing.mergeCommit
        ? `The merge is done, and ${landing.step === 'deploy' ? 'the deploy' : 'the checks after it'} did not finish in ${landing.policy.limits.minutes} minutes.`
        : `It took longer than ${landing.policy.limits.minutes} minutes.`;
    if (landing.mergeCommit) return null;
    const facts = this.deps.threads().landingWrote(landing.taskId);
    if (facts === null) return 'The thread was deleted.';
    return facts > landing.startedAt ? WROTE : null;
  }

  /** The landing's name on a write, with everything that may stop it read again at the last moment. */
  private confirmer(landing: Landing): LandingConfirmer {
    return {
      landingId: landing.id,
      onto: landing.onto,
      hold: () => {
        const current = this.records.get(landing.id);
        if (this.closed || !current || !running(current)) return 'The landing was stopped.';
        if (current.commit !== landing.commit) return 'The landing moved to another commit.';
        return this.why(current);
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
    if (!facts.copy)
      return this.end(id, 'held', { reason: "The thread's copy could not be read." });
    const remote = landingReaches(policy.level, 'pull-request');
    if (remote) {
      const read = this.deps.effects().remote(landing.taskId, policy.remote);
      if (read?.kind !== 'github')
        return this.end(id, 'held', {
          reason: `${policy.remote} is not a GitHub repository, so only landing on a branch works here.`,
        });
      if (!this.deps.effects().hasGh())
        return this.end(id, 'held', { reason: 'Install the GitHub CLI and sign in to it first.' });
    }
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
        const items = [...facts.checks, ...checks];
        const judged = judgeChange({
          change,
          policy,
          checkFiles: namedFiles(
            items.flatMap((item) => [item.command, describeCheck(item, facts.scratch).resolved]),
            change.files.map(({ path }) => path),
          ),
          side: (oid) => sideText(repository, oid),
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
    memory.facts = {
      files: measured.files,
      lines: measured.lines,
      checks: accepted.attempt.requiredChecks.map(({ label }) => label),
      independent: !review || !writers.has(review.family),
    };
    this.move(
      id,
      { state: 'checking', step: 'accept', branch, onto: from.commit },
      `Read ${count(measured.files, 'file')} and ${count(measured.lines, 'line')}. The rules let the change through, and the checks run on its exact commit.`,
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
    const hold = (reason: string) => this.end(id, 'held', { reason: `${why}. ${reason}` });
    if (landing.repairs >= policy.limits.repairs)
      return hold(
        policy.limits.repairs
          ? `It used its ${policy.limits.repairs} ${policy.limits.repairs === 1 ? 'repair' : 'repairs'}.`
          : 'The rules allow no repair.',
      );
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
        return hold(`${name} has ${Math.floor(left)}% left, and the rules keep ${floor}%.`);
    }
    const moved = this.move(
      id,
      { state: 'repairing', step: 'gate', repairs: landing.repairs + 1, reason: null },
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
      );
      if (!moved) return;
      if (last) return this.end(id, 'landed', { reason: null });
      if (landingReaches(landing.policy.level, 'merge') && memory.tip !== moved.onto)
        return this.takeBase(moved);
      return this.push(moved);
    }
    const facts = this.deps.threads().landingFacts(landing.taskId);
    const failed = facts ? attemptRuns(facts.thread, attempt) : [];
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
  private writers(landing: Landing, facts: LandingFacts): Set<ChatFamily> {
    const since = this.records
      .ofThread(landing.taskId)
      .findLast((entry) => entry.mergeCommit)?.startedAt;
    return new Set(
      facts.writers.flatMap(({ family, startedAt }) =>
        !since || startedAt > since ? [family] : [],
      ),
    );
  }

  private async push(landing: Landing): Promise<void> {
    const { id, taskId, policy } = landing;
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
    if (moved) return this.openPull(moved);
  }

  private async openPull(landing: Landing): Promise<void> {
    const { id, taskId, policy } = landing;
    const opened = (next: Landing) => {
      if (!landingReaches(policy.level, 'merge')) return this.end(id, 'landed', { reason: null });
      this.wait(next.id, GITHUB_POLL_MS);
    };
    if (landing.pr) {
      const moved = this.move(id, { state: 'waiting', step: 'checks' });
      if (moved) opened(moved);
      return;
    }
    const repo = this.deps.effects().remote(taskId, policy.remote);
    if (repo?.kind !== 'github')
      return this.end(id, 'held', { reason: `${policy.remote} is no GitHub repository now.` });
    const facts = this.remember(id).facts ?? this.measured(landing);
    const title = landingSubject(
      landing.title,
      repositoryPolicy(this.deps.store, landing.projectId).subjectMax,
    );
    const body = pullRequestText(landing, facts);
    const effect = await this.write(landing, {
      target: {
        repo: repo.repo,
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
    const number = effect.applied.observed?.created?.pr;
    if (!number)
      return this.end(id, 'held', { reason: 'GitHub did not say which pull request it opened.' });
    // The Changes tab reads the pull request from the thread's own push record.
    await openChatPullRequest(this.deps.threads().landingHost(), {
      taskId,
      branch: landing.branch as string,
      title,
      body,
    }).catch(() => null);
    const url = `https://${repo.repo.host}/${repo.repo.owner}/${repo.repo.name}/pull/${number}`;
    const moved = this.move(
      id,
      { state: 'waiting', step: 'checks', pr: { repo: repo.repo, number, url } },
      `Opened pull request #${number}.`,
    );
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
      unknown: effect?.state === 'unknown',
    };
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
  private async checks(landing: Landing): Promise<void> {
    const { id, policy } = landing;
    const memory = this.remember(id);
    const effects = this.deps.effects();
    const target = this.target(landing);
    const ready = await effects.mergeReadiness(target);
    const again = () => this.wait(id, GITHUB_POLL_MS);
    if (ready.stop === 'computing') return again();
    if (ready.stop === 'unread' || !ready.tip) {
      if (++memory.unread < UNREAD_LIMIT) return again();
      return this.end(id, 'held', {
        reason: ready.reason ?? `GitHub does not say where ${policy.base} is.`,
      });
    }
    memory.unread = 0;
    if (ready.stop === 'moved' || ready.stop === 'draft')
      return this.end(id, 'held', { reason: ready.reason });
    // What merges is what was checked, so a base that moved goes into the change first.
    if (ready.stop === 'behind' || ready.stop === 'dirty' || ready.tip !== landing.onto)
      return this.takeBase(landing);
    const reviews = await effects.changesRequested(target);
    if ('reason' in reviews) {
      memory.unread++;
      return memory.unread >= UNREAD_LIMIT
        ? this.end(id, 'held', { reason: reviews.reason })
        : again();
    }
    if (reviews.accounts.length)
      return this.end(id, 'held', {
        reason: `${reviews.accounts.join(', ')} asked for changes on the pull request.`,
      });
    const all = await effects.checksOn(target.repo, target.headSha as string);
    if ('reason' in all) {
      memory.unread++;
      return memory.unread >= UNREAD_LIMIT ? this.end(id, 'held', { reason: all.reason }) : again();
    }
    if (all.failed.length) return this.repairRemote(landing, all.failed);
    if (ready.stop === 'checks' || all.pending) return again();
    if (ready.stop === 'blocked') {
      if (++memory.blocked < BLOCKED_LIMIT) return again();
      return this.end(id, 'held', {
        reason: `GitHub's rules on ${policy.base} want something this landing cannot give, such as a person's review.`,
      });
    }
    memory.blocked = 0;
    const waits = landingMerge(ready);
    if (waits) return this.end(id, 'held', { reason: waits });
    // Another merge of the project settles first, so two never go out on the same base.
    const ahead = this.records
      .allRunning()
      .some(
        (entry) =>
          entry.id !== id &&
          entry.projectId === landing.projectId &&
          ['merge', 'after', 'deploy'].includes(entry.step),
      );
    if (ahead) return again();
    const merged = this.records.mergedOn(landing.projectId, this.deps.now());
    if (merged >= policy.limits.perDay)
      return this.end(id, 'held', {
        reason: `${merged} ${merged === 1 ? 'landing' : 'landings'} merged today, which is the limit.`,
      });
    const moved = this.move(id, { step: 'merge' });
    if (!moved) return;
    const effect = await this.write(moved, {
      target,
      request: {
        kind: 'merge',
        method: repositoryPolicy(this.deps.store, landing.projectId).mergeMethod,
        expectedHead: landing.commit as string,
      },
    });
    if ('refused' in effect) {
      // GitHub or the last look changed its mind. One more round reads why.
      if (!effect.unknown && ++memory.sent < 2) {
        this.move(id, { step: 'checks' }, `The merge did not go out. ${effect.refused}`);
        return again();
      }
      return this.end(id, 'held', { reason: `The merge did not go through. ${effect.refused}` });
    }
    const mergeCommit = effect.applied.observed?.created?.sha ?? null;
    if (!mergeCommit)
      return this.end(id, 'held', { reason: 'GitHub did not name the commit it merged.' });
    const at = this.deps.now();
    // A new clock: what follows the merge waits on GitHub alone.
    this.move(
      id,
      { step: 'after', mergeCommit, until: later(at, policy.limits.minutes) },
      `GitHub merged pull request #${landing.pr?.number} as ${short(mergeCommit)}. The checks on ${policy.base} come next.`,
    );
    this.wait(id, GITHUB_POLL_MS);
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
    const result = await this.deps
      .threads()
      .landingTakeBase(taskId, { remote: policy.remote, base: policy.base });
    if (result.outcome !== 'applied')
      return this.end(id, 'held', {
        reason: `${policy.base} moved and could not go in. ${result.next ?? ''}`,
      });
    const conflicts = result.reason === 'merge-conflicts';
    if (conflicts && landing.repairs >= policy.limits.repairs)
      return this.end(id, 'held', {
        reason: `${policy.base} moved and conflicts with this change. It used its repairs.`,
      });
    const moved = this.move(
      id,
      {
        state: conflicts ? 'repairing' : 'checking',
        step: 'gate',
        updates: landing.updates + 1,
        ...(conflicts ? { repairs: landing.repairs + 1 } : {}),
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
    const young = Date.parse(this.deps.now()) - Date.parse(landing.updatedAt) < SETTLE_MS;
    if (read.pending || young) return this.wait(id, GITHUB_POLL_MS);
    // The thread's next change starts from the merge, so its files are never offered twice.
    await this.deps
      .threads()
      .landingFetch(taskId, { remote: policy.remote, base: policy.base }, () => true)
      .catch(() => null);
    try {
      this.deps.threads().landingMoveBase(taskId, landing.commit as string, mergeCommit);
    } catch {
      // The next landing of the thread tries again, and says so when it cannot.
    }
    if (policy.level !== 'deploy') return this.end(id, 'landed', { reason: null });
    const moved = this.move(
      id,
      { step: 'deploy' },
      `${read.total ? 'The checks passed' : 'No check runs'} on ${policy.base} after the merge.`,
    );
    if (moved) return this.deploy(moved);
  }

  private async deploy(landing: Landing): Promise<void> {
    const { id, policy } = landing;
    const memory = this.remember(id);
    const { repo } = this.target(landing);
    if (!landing.run) {
      const effect = await this.write(landing, {
        target: {
          repo,
          branch: null,
          pr: null,
          headSha: landing.mergeCommit,
          baseRef: policy.base,
        },
        request: { kind: 'dispatch', workflow: policy.workflow as string },
      });
      if ('refused' in effect)
        return this.end(id, 'held', {
          reason: `The merge is done and the deploy did not start. ${effect.refused}`,
        });
      const run = effect.applied.observed?.created?.id;
      if (!run)
        return this.end(id, 'held', { reason: 'GitHub did not say which run the deploy started.' });
      const url = `https://${repo.host}/${repo.owner}/${repo.name}/actions/runs/${run}`;
      this.move(id, { run: { id: run, url } }, `Started ${policy.workflow} as run ${run}.`);
      return this.wait(id, GITHUB_POLL_MS);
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
    this.deps.store.transaction(() => {
      const current = this.records.get(landing.id);
      if (!current || !running(current)) return;
      this.putPause(landing.projectId, 'landing', reason);
      this.finish(current, 'held', {
        reason: `${reason} Landing is paused in this project. Undo opens a pull request that takes the change back.`,
      });
    });
  }

  // Undo.

  /**
   * Opens a pull request that takes a merged landing back. The person's click confirms the push
   * and the pull request, and a person merges it. A landing never undoes itself.
   */
  async undo({ landingId }: Payload<'UndoLanding'>): Promise<CommandResult> {
    const landing = this.records.get(landingId);
    if (!landing) return blocked('landing-not-found', 'Read the landings again.');
    if (!landing.mergeCommit || !landing.onto || !landing.pr)
      return blocked('landing-not-merged', 'Nothing merged. Close its pull request on GitHub.');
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
    return this.answer(this.records.read(landing.projectId, taskId));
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
    const subject = clean(`revert: ${plainTitle(landing.title)}`, policy.subjectMax);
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
const LEVEL_WORDS: Record<LandingPolicy['level'], string> = {
  off: 'nowhere',
  branch: 'a local branch',
  'pull-request': 'a pull request',
  merge: 'a merge',
  deploy: 'a deploy',
};
const running = (landing: Landing) => RUNNING_LANDING.includes(landing.state);
const later = (at: string, minutes: number) =>
  new Date(Date.parse(at) + minutes * 60_000).toISOString();

/** Whether a commit the first policy let through met the second one's gates too. */
function sameGates(first: LandingPolicy, second: LandingPolicy): boolean {
  const gates = ({ level: _l, workflow: _w, scheduled: _s, limits, ...rest }: LandingPolicy) =>
    policyDigest({
      ...rest,
      level: 'branch',
      workflow: null,
      scheduled: false,
      limits: { ...limits, repairs: 0, minutes: 5, perDay: 1, usageLeft: 0 },
    });
  return gates(first) === gates(second);
}
