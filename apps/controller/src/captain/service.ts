import type { DatabaseSync } from 'node:sqlite';
import {
  CAPTAIN_OFF,
  CAPTAIN_TURNS_KEPT,
  type CaptainRead,
  type CaptainSettings,
  CaptainSettingsSchema,
  type CaptainSuggestion,
  type CaptainTurn,
  CaptainTurnSchema,
  type ChatCatalogEntry,
  type ChatFamily,
  type ChatModelSelection,
  type Command,
  type CommandResult,
  familyName,
  MeteredFamilySchema,
} from '@crewkite/contracts';
import type { ChatTurnResult } from '../chat/adapter.ts';
import { tightestWindow } from '../recipes/start-rule.ts';
import type { Store } from '../store/index.ts';
import { readCaptainAnswer } from './answer.ts';
import { captainBoard, captainProjects } from './board.ts';
import { captainBrief, captainInstruction, threadQuotes } from './brief.ts';

// CrewKite Captain (ADR 0088): one conversation over every project, off until the person turns it
// on. A question runs one read-only turn that belongs to no thread. Nothing runs without a
// question, nothing Captain writes takes effect without a click, and a click goes through the same
// path a message typed in the thread takes, so the thread's own policy and account still decide.

type Effects = (() => void)[];
type Payload<C extends Command['command']> = Extract<Command, { command: C }>['payload'];

export type CaptainDeps = {
  store: Store;
  now: () => string;
  id: () => string;
  timeZone: string;
  families: () => ChatCatalogEntry[];
  /** The selection as the catalog takes it, or null when the provider cannot run it. */
  select: (
    selection: ChatModelSelection,
    families: readonly ChatCatalogEntry[],
  ) => ChatModelSelection | null;
  /** The context Local reported for a model. Null when it reported none. */
  localContext: (model: string) => number | null;
  /** One read-only turn on the provider's own sign-in, with no tools and no credit spending. */
  turn: (input: {
    selection: ChatModelSelection;
    systemContext: string;
    prompt: string;
    deadlineMs: number;
    signal: AbortSignal;
  }) => Promise<ChatTurnResult>;
  /** Sends a message to a thread the way its composer does. */
  send: (taskId: string, text: string, effects: Effects) => CommandResult;
  changed: (turnId: string | null) => void;
  /** A turn on the provider ended, so its usage is due a read. */
  settled: (family: ChatFamily) => void;
};

/** The person waits on the answer with the page open. */
const DEADLINE_MS = 5 * 60_000;
/** What the turns of one read may take, so the answer fits its frame with the board beside it. */
const READ_BYTES = 640 * 1024;

/**
 * A past turn can name anything its brief held, so a later question sends it only while Captain
 * still reads every project it covered.
 */
const sendable = (turn: CaptainTurn, readable: ReadonlySet<string>) =>
  turn.projects.every((projectId) => readable.has(projectId));

const blocked = (reason: string, next: string): CommandResult => ({
  outcome: 'blocked',
  reason,
  next,
});
const changed = (turnId: string | null): CommandResult => ({
  outcome: 'applied',
  data: { kind: 'captain-changed', turnId },
});

export class Captain {
  private readonly deps: CaptainDeps;
  private readonly db: DatabaseSync;
  /** The question being answered. One at a time. */
  private live: { turnId: string; abort: AbortController; done: Promise<void> } | null = null;
  private closed = false;

  constructor(deps: CaptainDeps) {
    this.deps = deps;
    this.db = deps.store.db;
  }

  settings(): CaptainSettings {
    const row = this.db.prepare('SELECT body FROM captain_settings WHERE id=1').get();
    return row ? CaptainSettingsSchema.parse(JSON.parse(row.body as string)) : CAPTAIN_OFF;
  }

  /** The projects Captain reads now. */
  private readable(): Set<string> {
    const hidden = new Set(this.settings().hidden);
    return new Set(captainProjects(this.deps.store, hidden).map(({ projectId }) => projectId));
  }

  read(): CaptainRead {
    const settings = this.settings();
    const readable = this.readable();
    let left = READ_BYTES;
    const turns: CaptainTurn[] = [];
    for (const turn of this.turns().reverse()) {
      left -= Buffer.byteLength(JSON.stringify(turn));
      if (left < 0) break;
      turns.unshift(turn);
    }
    return {
      settings,
      board: settings.on
        ? captainBoard(this.deps.store, new Set(settings.hidden), this.deps.now())
        : null,
      turns,
      unsent: turns.filter((turn) => !sendable(turn, readable)).map(({ id }) => id),
      hold: settings.on ? this.hold(settings) : null,
    };
  }

  set(payload: Payload<'SetCaptain'>, effects: Effects): CommandResult {
    const before = this.settings();
    const { project, selection, ...rest } = payload;
    const picked = selection === undefined ? before.selection : selection;
    const usable = selection ? this.deps.select(selection, this.deps.families()) : picked;
    if (selection && !usable)
      return blocked('captain-model-unavailable', 'Pick a model the provider lists.');
    const known = new Set(
      captainProjects(this.deps.store, new Set()).map(({ projectId }) => projectId),
    );
    if (project && !known.has(project.projectId))
      return blocked('project-not-found', 'Choose a registered project.');
    // A removed project leaves the list here, so it never grows past the projects there are.
    const hidden = new Set(before.hidden.filter((projectId) => known.has(projectId)));
    if (project?.hidden) hidden.add(project.projectId);
    else if (project) hidden.delete(project.projectId);
    const next = CaptainSettingsSchema.parse({
      on: rest.on ?? before.on,
      keep: rest.keep ?? before.keep,
      selection: usable,
      hidden: [...hidden],
    });
    if (next.on && !next.selection)
      return blocked('captain-needs-model', 'Pick a provider and a model for Captain first.');
    this.db
      .prepare(
        'INSERT INTO captain_settings(id, body) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      )
      .run(JSON.stringify(next));
    if (!next.on) effects.push(() => this.live?.abort.abort());
    this.deps.changed(null);
    return changed(null);
  }

  ask(payload: Payload<'AskCaptain'>, effects: Effects): CommandResult {
    const settings = this.settings();
    if (!settings.on || !settings.selection)
      return blocked('captain-off', 'Turn Captain on in Settings first.');
    if (this.live)
      return blocked(
        'captain-busy',
        'Captain is still answering. Stop it, or wait for the answer.',
      );
    const hold = this.hold(settings);
    if (hold) return blocked('captain-held', hold);
    const turn: CaptainTurn = {
      id: this.deps.id(),
      question: payload.text,
      selection: settings.selection,
      projects: [...this.readable()],
      state: 'running',
      startedAt: this.deps.now(),
      endedAt: null,
      answer: '',
      note: null,
      resetsAt: null,
      suggestions: [],
      sent: null,
    };
    this.put(turn);
    this.db
      .prepare(
        'DELETE FROM captain_turns WHERE sequence NOT IN (SELECT sequence FROM captain_turns ORDER BY sequence DESC LIMIT ?)',
      )
      .run(CAPTAIN_TURNS_KEPT);
    this.deps.changed(turn.id);
    effects.push(() => {
      const abort = new AbortController();
      const done = this.answer(turn, abort.signal).finally(() => {
        this.live = null;
      });
      this.live = { turnId: turn.id, abort, done };
    });
    return changed(turn.id);
  }

  stop(payload: Payload<'StopCaptain'>, effects: Effects): CommandResult {
    const { live } = this;
    if (live?.turnId !== payload.turnId)
      return blocked('captain-not-running', 'That answer has already ended.');
    // The turn reads stopped once the provider's process is gone.
    effects.push(() => live.abort.abort());
    return changed(payload.turnId);
  }

  /** Carries out one click on a suggestion. Each suggestion is taken or put away once. */
  answerSuggestion(payload: Payload<'AnswerCaptainSuggestion'>, effects: Effects): CommandResult {
    const turn = this.turns().find(({ id }) => id === payload.turnId);
    const one = turn?.suggestions[payload.index];
    if (!turn || !one)
      return blocked('captain-suggestion-missing', 'That suggestion is no longer there.');
    if (one.state !== 'open')
      return blocked('captain-suggestion-closed', 'That suggestion was already answered.');
    const settle = (next: CaptainSuggestion) => {
      this.put({
        ...turn,
        suggestions: turn.suggestions.map((value, at) => (at === payload.index ? next : value)),
      });
      this.deps.changed(turn.id);
    };
    const { answer } = payload;
    if (answer.kind === 'dismiss') {
      settle({ ...one, state: 'dismissed' });
      return changed(turn.id);
    }
    if ((answer.kind === 'send') !== (one.kind === 'message'))
      return blocked('captain-suggestion-kind', 'Send is for a message to a thread.');
    // The client opens the thread or the project once this applies, so a removed one is said here.
    if (one.kind === 'start') {
      if (!this.deps.store.get('project', one.projectId))
        return blocked('project-not-found', 'That project was removed.');
    } else if (!this.deps.store.get('task', one.taskId))
      return blocked('task-not-found', 'That thread was deleted.');
    if (answer.kind === 'used' || one.kind !== 'message') {
      settle({ ...one, state: 'used' });
      return changed(turn.id);
    }
    if (!answer.anyway && threadQuotes(this.deps.store, one.taskId).seen !== one.seen)
      return blocked(
        'captain-thread-moved',
        'This thread has a newer message than Captain read. Open it first, or send anyway.',
      );
    const sent = this.deps.send(one.taskId, answer.text, effects);
    if (sent.outcome !== 'applied') return sent;
    settle({ ...one, text: answer.text, state: 'used' });
    return { ...changed(turn.id), ...(sent.next ? { next: sent.next } : {}) };
  }

  clear(): CommandResult {
    if (this.live)
      return blocked('captain-busy', 'Captain is still answering. Stop it, then clear.');
    this.db.prepare('DELETE FROM captain_turns').run();
    this.deps.changed(null);
    return changed(null);
  }

  /** A question left open by an earlier controller has no turn behind it. */
  recover() {
    for (const turn of this.turns())
      if (turn.state === 'running')
        this.put({
          ...turn,
          state: 'stopped',
          endedAt: this.deps.now(),
          note: 'CrewKite closed before Captain answered. Ask again.',
        });
  }

  /** The chat service stops the turn itself. This waits for the last write to be given up. */
  close(): Promise<void> | undefined {
    this.closed = true;
    return this.live?.done;
  }

  /** Why a question cannot start now, or null. An unknown reading never holds one back. */
  private hold({ selection, keep }: CaptainSettings): string | null {
    if (!selection) return 'Pick a provider and a model for Captain in Settings.';
    const families = this.deps.families();
    const entry = families.find(({ family }) => family === selection.family);
    const name = familyName[selection.family];
    if (!entry?.connected)
      return `${name} is not connected. Connect it in Settings, or pick another model for Captain.`;
    if (!this.deps.select(selection, families))
      return `${name} does not offer ${selection.model} now. Pick another model for Captain.`;
    if (selection.family === 'local' && this.deps.localContext(selection.model) === null)
      return "Local has not reported its model's context. Read the models in Local setup, then ask.";
    if (!keep || !MeteredFamilySchema.safeParse(selection.family).success) return null;
    const window = tightestWindow(entry, selection.model);
    if (window?.percent == null) return null;
    // A reading from before its window reset says nothing about the window that runs now.
    if (window.resetsAt && Date.parse(window.resetsAt) <= Date.parse(this.deps.now())) return null;
    const left = Math.floor(window.percent);
    return left > keep
      ? null
      : `${name} is at ${left}% left and Captain leaves the last ${keep}% to your threads. Wait for the reset, or pick another model.`;
  }

  private async answer(asked: CaptainTurn, signal: AbortSignal) {
    const { selection } = asked;
    // The command that asked answers first, so the page shows the question before its turn starts.
    await new Promise((resolve) => setImmediate(resolve));
    if (this.closed) return;
    // Read again, because a project can be turned off between the question and its brief.
    const readable = this.readable();
    const turn = { ...asked, projects: [...readable] };
    const failed = (note: string): CaptainTurn => ({ ...turn, state: 'failed', note });
    let next: CaptainTurn;
    let ran = false;
    try {
      const { store } = this.deps;
      const now = this.deps.now();
      const systemContext = captainInstruction(this.deps.timeZone);
      const brief = captainBrief({
        now,
        question: turn.question,
        board: captainBoard(store, new Set(this.settings().hidden), now),
        quotes: (taskId) => threadQuotes(store, taskId),
        families: this.deps.families(),
        earlier: this.turns().filter((one) => one.id !== turn.id && sendable(one, readable)),
        family: selection.family,
        window: selection.family === 'local' ? this.deps.localContext(selection.model) : null,
        systemBytes: Buffer.byteLength(systemContext),
      });
      if (brief.kind === 'too-large')
        next = failed(
          "This model's context is too small for the brief. Pick a model with a larger one.",
        );
      else {
        const sent = {
          threads: brief.threads,
          bytes: Buffer.byteLength(systemContext) + Buffer.byteLength(brief.prompt),
        };
        ran = true;
        const result = await this.deps.turn({
          selection,
          systemContext,
          prompt: brief.prompt,
          deadlineMs: DEADLINE_MS,
          signal,
        });
        next = { ...this.settle(turn, result, signal, brief.refs), sent };
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 400) : 'Unknown error.';
      next = failed(`Captain could not answer. ${reason}`);
    }
    // A closing controller leaves the row open, and the next one marks it stopped.
    if (this.closed) return;
    this.deps.store.transaction(() => {
      this.put({ ...next, endedAt: this.deps.now() });
      this.deps.changed(turn.id);
    });
    if (ran) this.deps.settled(selection.family);
  }

  /** The turn as its result leaves it. Suggestions come from an answer that finished. */
  private settle(
    turn: CaptainTurn,
    result: ChatTurnResult,
    signal: AbortSignal,
    refs: Parameters<typeof readCaptainAnswer>[1],
  ): CaptainTurn {
    const name = familyName[turn.selection.family];
    const read = readCaptainAnswer(result.assistantText, refs);
    if (result.stopReason === 'done')
      return read.text || read.suggestions.length
        ? {
            ...turn,
            state: 'done',
            answer: read.text,
            suggestions: read.suggestions,
            note: read.note,
          }
        : { ...turn, state: 'failed', note: `${name} gave no answer. Ask again.` };
    if (result.stopReason === 'limit')
      return {
        ...turn,
        state: 'limit',
        answer: read.text,
        note: `${name} reached its usage limit. Captain stays on the model you picked and spends no credits.`,
        resetsAt: result.failure?.resetsAt ?? null,
      };
    if (result.stopReason === 'stopped' || signal.aborted)
      return { ...turn, state: 'stopped', answer: read.text, note: 'You stopped this answer.' };
    const said = result.failure?.message ?? 'The turn ended without a reason.';
    return {
      ...turn,
      state: 'failed',
      answer: read.text,
      note: `Captain could not answer. ${said}`.slice(0, 600).toWellFormed(),
    };
  }

  /** Oldest first. */
  private turns(): CaptainTurn[] {
    return this.db
      .prepare('SELECT body FROM captain_turns ORDER BY sequence')
      .all()
      .map((row) => CaptainTurnSchema.parse(JSON.parse(row.body as string)));
  }

  private put(turn: CaptainTurn) {
    const value = CaptainTurnSchema.parse(turn);
    this.db
      .prepare(
        'INSERT INTO captain_turns(id, body) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      )
      .run(value.id, JSON.stringify(value));
  }
}

export type CaptainCommand = Extract<
  Command,
  {
    command:
      | 'ReadCaptainSettings'
      | 'ReadCaptain'
      | 'SetCaptain'
      | 'AskCaptain'
      | 'StopCaptain'
      | 'AnswerCaptainSuggestion'
      | 'ClearCaptain';
  }
>;

/** The commands that change Captain. It belongs to no task, so the controller races no revision. */
export const captainMutations = [
  'SetCaptain',
  'AskCaptain',
  'StopCaptain',
  'AnswerCaptainSuggestion',
  'ClearCaptain',
];

export function captainCommand(
  captain: Captain,
  command: CaptainCommand,
  effects: Effects,
): CommandResult {
  switch (command.command) {
    case 'ReadCaptainSettings':
      return {
        outcome: 'applied',
        data: { kind: 'captain-settings', settings: captain.settings() },
      };
    case 'ReadCaptain':
      return { outcome: 'applied', data: { kind: 'captain', ...captain.read() } };
    case 'SetCaptain':
      return captain.set(command.payload, effects);
    case 'AskCaptain':
      return captain.ask(command.payload, effects);
    case 'StopCaptain':
      return captain.stop(command.payload, effects);
    case 'AnswerCaptainSuggestion':
      return captain.answerSuggestion(command.payload, effects);
    case 'ClearCaptain':
      return captain.clear();
  }
}
