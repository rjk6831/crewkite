import { z } from 'zod';
import { SandboxedRunSchema } from './sandbox.ts';

// Project checks in the chat loop. The controller detects them from the scratch copy, the person
// switches each one, and the crew chain runs the enabled ones. Nothing here carries a command
// line a client could run: a check is shown as text and the controller resolves it again at run.

const timestamp = z.iso.datetime();
const hash = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * The files a copy held at one moment: the thread's base commit and a digest of every file by
 * path, mode and blob oid (ADR 0068). Two stamps with the same tree saw the same files.
 */
export const CopyStampSchema = z.strictObject({
  base: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  tree: hash,
});
export type CopyStamp = z.infer<typeof CopyStampSchema>;

export const ChatCheckKindSchema = z.enum(['test', 'lint', 'typecheck', 'custom']);
export const ChatCheckSourceSchema = z.enum([
  'package.json',
  'pyproject.toml',
  'pytest.ini',
  'Makefile',
  'Cargo.toml',
  'go.mod',
  'custom',
]);

/** One check the thread knows. `command` is display text; the controller derives the argv. */
export const ChatCheckSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/),
  label: z.string().min(1).max(80),
  kind: ChatCheckKindSchema,
  source: ChatCheckSourceSchema,
  command: z.string().min(1).max(500),
  /** What the command runs, such as the script text and any pre and post scripts. */
  resolved: z.string().min(1).max(500),
  enabled: z.boolean(),
  /**
   * A digest of the command and the files behind it, taken when the person turned it on. A run
   * that finds another digest asks again. Null while the check is off.
   */
  pin: hash.nullable(),
});
export type ChatCheck = z.infer<typeof ChatCheckSchema>;

/** Output kept whole in the artifact store. The run only names it. */
export const ChatCheckOutputSchema = z.strictObject({
  id: z.string().regex(/^art_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  hash,
  bytes: z.number().int().nonnegative(),
});

/**
 * What started a run: a fix turn, the last slice of a plan, a merged copy, the person's Run tests,
 * the required checks of an Accept, or the gate after a writing turn.
 */
export const ChatCheckTriggerSchema = z.enum([
  'fix',
  'plan',
  'combined',
  'manual',
  'accept',
  'after-write',
]);
export type ChatCheckTrigger = z.infer<typeof ChatCheckTriggerSchema>;

export const CHECK_TAIL_CHARACTERS = 1000;
export const CHECK_RUNS_KEPT = 9;

export const ChatCheckRunSchema = z.strictObject({
  id: z.string().regex(/^chk_[0-9a-f]{32}$/),
  checkId: ChatCheckSchema.shape.id,
  label: ChatCheckSchema.shape.label,
  command: ChatCheckSchema.shape.command,
  trigger: ChatCheckTriggerSchema,
  /**
   * The plan slice the run checked: the slice's own copy for after-write, the thread's copy just
   * after that slice merged for combined. A plan has at most 8 slices. Missing outside a plan.
   */
  slice: z.number().int().min(1).max(8).optional(),
  // unknown: CrewKite could not prove the check's processes ended. Nothing may edit the copy.
  status: z.enum(['running', 'passed', 'failed', 'stopped', 'unknown']),
  /**
   * Files the check itself changed in the copy, the first 50 by path, and how many changed in all.
   * A run that changed files cannot pass.
   */
  changedPaths: z.array(z.string().min(1).max(1024)).max(50).optional(),
  changedCount: z.number().int().positive().optional(),
  /** Why a run failed or stopped, in words for the person. */
  reason: z.string().min(1).max(300).nullable(),
  startedAt: timestamp,
  durationMs: z.number().int().nonnegative().nullable(),
  exitCode: z.number().int().nullable(),
  /** The newest output, redacted. The whole output is in the artifacts. */
  tail: z.string().max(CHECK_TAIL_CHARACTERS),
  stdout: ChatCheckOutputSchema.nullable(),
  stderr: ChatCheckOutputSchema.nullable(),
  /** The copy the run checked, taken as it started. Absent on runs from before 1.0.0. */
  copy: CopyStampSchema.optional(),
  /** Set when the check ran in the sandbox. Absent when it ran with the person's own access. */
  sandbox: SandboxedRunSchema.optional(),
});
export type ChatCheckRun = z.infer<typeof ChatCheckRunSchema>;

/** The question the person answers before checks run: the exact commands, and what changed. */
export const ChatChecksAskSchema = z.strictObject({
  requestId: z.string().regex(/^chkask_[0-9a-f]{32}$/),
  trigger: ChatCheckTriggerSchema,
  commands: z
    .array(z.strictObject({ label: z.string().max(80), resolved: z.string().max(500) }))
    .max(16),
  /** Labels of checks whose command or script changed since the person turned them on. */
  changed: z.array(z.string().max(80)).max(16),
});
export type ChatChecksAsk = z.infer<typeof ChatChecksAskSchema>;

export const ChatChecksStateSchema = z.strictObject({
  items: z.array(ChatCheckSchema).max(16),
  ask: ChatChecksAskSchema.nullable().default(null),
  /** The command set the person allowed for this thread, as a digest. A change asks again. */
  approved: hash.nullable().default(null),
  /** The newest runs, oldest first. */
  runs: z.array(ChatCheckRunSchema).max(CHECK_RUNS_KEPT),
  detectedAt: timestamp.nullable(),
});
export type ChatChecksState = z.infer<typeof ChatChecksStateSchema>;

/** One edit to a thread's checks, sent with ConfigureChatThread. */
export const ChatChecksEditSchema = z.strictObject({
  /** Read the scratch copy again. Detected checks keep their switch; custom ones stay. */
  refresh: z.literal(true).optional(),
  switch: z.strictObject({ id: ChatCheckSchema.shape.id, enabled: z.boolean() }).optional(),
  /** A command to add, as plain words with no shell syntax. */
  add: z.string().min(1).max(500).optional(),
  remove: ChatCheckSchema.shape.id.optional(),
});
export type ChatChecksEdit = z.infer<typeof ChatChecksEditSchema>;

/**
 * Releases a thread held by a check that journaled its start and never recorded a process group,
 * on the person's word. The controller proves nothing and signals nothing. A check whose recorded
 * group is still present keeps holding the thread.
 */
export const ReleaseChatCheckPayloadSchema = z.strictObject({
  taskId: z.string().regex(/^tsk_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  confirm: z.literal('explicit'),
  /** What the person checked before releasing. It stays with the check's record. */
  note: z
    .string()
    .min(1)
    .max(300)
    .refine(
      (value) => value.isWellFormed() && new TextEncoder().encode(value).byteLength <= 300,
      'Text exceeds 300 bytes.',
    )
    .regex(/\S/),
});

const PLAIN_WORD = /^[A-Za-z0-9._/=:,+@%-]+$/;
const SHELLS = new Set(['bash', 'cmd', 'dash', 'fish', 'ksh', 'powershell', 'pwsh', 'sh', 'zsh']);
// A word's last path part, the way a POSIX basename reads it. A plain word holds no backslash.
// Windows would read `C:sh` as the shell `sh`. CrewKite ships for macOS, so POSIX is the rule.
const lastPart = (word: string) => word.replace(/\/+$/, '').split('/').at(-1) ?? '';

/** The words of a command, or null when it needs a shell to mean what it says. */
export function commandWords(command: string): string[] | null {
  const words = command.trim().split(/\s+/);
  if (
    !words[0] ||
    words.length > 32 ||
    words.some((word) => !PLAIN_WORD.test(word) || word.length > 200) ||
    SHELLS.has(lastPart(words[0]).toLowerCase())
  )
    return null;
  return words;
}

/**
 * One stage of a recipe's plan: the slice gate, the merge or Accept. `commands` are the recipe's
 * checks the stage runs, or null for all of them. `own` are every check the recipe holds.
 */
export type CheckStage = { commands: readonly string[] | null; own: readonly string[] };

/** Declared checks run even when the recipe's stage list leaves them out (ADR 0066). */
export function withDeclaredChecks(stage: CheckStage, declared: readonly string[]): CheckStage {
  return stage.commands === null || !declared.length
    ? stage
    : { ...stage, commands: [...new Set([...stage.commands, ...declared])] };
}

/**
 * The enabled checks one stage runs. A stage list narrows only the recipe's own checks, compared
 * by command the way the thread holds them. A check the person switched on in the thread is no
 * recipe check, so it runs at every stage, Accept included. The controller runs a stage by this
 * rule and the plan's flow chart draws its gates by it.
 */
export function stageChecks(items: readonly ChatCheck[], stage: CheckStage): ChatCheck[] {
  const enabled = items.filter((item) => item.enabled);
  if (stage.commands === null) return enabled;
  const normal = (command: string) => commandWords(command)?.join(' ') ?? command;
  const named = new Set(stage.commands.map(normal));
  const own = new Set(stage.own.map(normal));
  return enabled.filter((item) => named.has(item.command) || !own.has(item.command));
}
