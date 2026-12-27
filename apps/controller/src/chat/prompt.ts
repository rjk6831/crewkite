import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  type ChatAttachment,
  type ChatCheck,
  type ChatCheckRun,
  type ChatFamily,
  type ChatPlan,
  type ChatPlanFileRange,
  type ChatPlanSlice,
  type ChatPlanState,
  type ChatRole,
  familyName,
  MAX_PLAN_SLICES,
  PROJECT_NOTES_BYTES,
  PROJECT_NOTES_MAX,
  planOrder,
  projectNotesBytes,
  renderProjectNotes,
  WRITING_RULES,
  WRITING_RULES_CATALOGUE_VERSION,
  type WritingRuleSet,
  type WritingRulesRead,
} from '@crewkite/contracts';
import { writingRuleDigest } from '@crewkite/contracts/hash';
import { anthropicInstructionFile } from '../providers/anthropic/instructions.ts';
import { googleInstructionFile } from '../providers/google/instructions.ts';

export { familyName };

const copyLocation = (family: ChatFamily, directory: string) =>
  family === 'local'
    ? 'Its files are in a scratch copy.'
    : `Its files are in a scratch copy at ${directory}.`;

// rerun: Retry or Regenerate on the family that already answered the message, in a new session.
// model: the person picked another model of the same family, which starts a new native session.
// session: the turns since the family last ran do not fit its session, so a new one starts.
// ask: a read-only side question to one family, which reads the thread from the packet.
// schedule: a step of a scheduled run that the loop's limit for `from` held back, so `from`
// never received it and no usage limit was reached there.
// stop: the usage stop for `from` held a step back before `from` received it (ADR 0069).
// compact: the person dropped the thread's sessions with /i-compact.
// away: CrewKite held `from` back while the person is away, so it never received the step.
// chosen-set: in an older build, the person moved the thread to the other account set at a limit.
export type HandoffReason =
  | 'manual'
  | 'limit'
  | 'schedule'
  | 'stop'
  | 'steer'
  | 'rerun'
  | 'model'
  | 'session'
  | 'compact'
  | 'away'
  | 'chosen-set'
  | 'ask'
  | 'plan';

/**
 * The reason a handoff gives, in the thread's line and in the packet. `from` is where it moved
 * from. `left` is the line of the stop that moved it, in percent left.
 */
export function handoffReason(reason: HandoffReason, from: ChatFamily, left?: number): string {
  if (reason === 'schedule') return `the loop's limit for ${familyName[from]}`;
  if (reason === 'stop')
    return left === undefined
      ? `the usage stop for ${familyName[from]}`
      : `the stop for ${familyName[from]} at ${left}% left`;
  if (reason === 'away') return `CrewKite held ${familyName[from]} back while the person is away`;
  if (reason === 'rerun') return 'the person asked for the reply again';
  if (reason === 'steer') return 'the person sent a new message during the reply';
  if (reason === 'model') return 'model changed in the composer';
  if (reason === 'session') return 'the thread moved past what the old session could carry';
  if (reason === 'ask') return 'the person asked a side question';
  if (reason === 'plan') return 'the orchestrator reads the thread before it plans';
  if (reason === 'compact') return 'the person compacted the thread';
  if (reason === 'chosen-set')
    return 'the person moved the thread to the other account set after a limit';
  return reason === 'limit' ? 'usage limit reached' : 'switched in the composer';
}

/**
 * The framing for an assistant or fixer turn. The Anthropic client launches with no setting
 * sources and Local has no instruction loader, so those two get the project's instruction files
 * here. The OpenAI and Google clients read their own files from the working folder. Every family
 * gets the project's notes. The notes and the instruction files share 64 KiB: the notes come first
 * with at most 16 KiB, and the instruction files keep the rest. The writing rules, with the project's
 * design system after them when it is delivered, come between the framing and the notes, and their
 * bytes come out of the same 64 KiB.
 */
export function systemContext(
  projectName: string,
  directory: string,
  family: ChatFamily,
  notes: readonly string[] = [],
  rules = '',
): string {
  const framing = [
    `You are working on the project ${projectName}. ${copyLocation(family, directory)}`,
    ...(family === 'local'
      ? [
          'Stay inside the copy. The person reviews changes. Git metadata and dependencies may be absent.',
        ]
      : [
          'Read and edit files only inside that copy. The person reviews every change in Changes before it reaches their repository.',
          'When you change files, say which files you changed and why.',
          'The scratch copy has no `.git` folder and no installed dependencies, so git commands and tests may fail there.',
        ]),
  ].join('\n');
  const section = notesSection(notes);
  const instructions =
    family === 'anthropic' || family === 'local'
      ? projectInstructions(
          directory,
          INSTRUCTION_BYTES - Buffer.byteLength(section) - Buffer.byteLength(rules),
        )
      : [];
  return [framing, ...(rules ? [rules] : []), ...(section ? [section] : []), ...instructions].join(
    '\n\n',
  );
}

/**
 * Obligations no switch removes. They ride with every writing turn, so turning the ladder off
 * never drops them. Rules only add guidance. None of them grants a permission.
 */
export const MANDATORY_OBLIGATIONS =
  'Whatever else applies, validate input at trust boundaries, handle errors so no data is lost, keep security and accessibility intact, stay inside the permissions this turn was given, and follow the architecture decisions the project records.';

const RULES_HEAD = 'Writing rules for this work:';
const LOCAL_OBLIGATIONS =
  'Validate inputs, prevent data loss, preserve security and accessibility, and follow permissions and architecture decisions.';
const LOCAL_WRITING_RULES: Readonly<Record<string, string>> = {
  ladder: 'Reuse existing code, libraries and platform features before adding code.',
  'search-first': 'Search first. Read the lines and surrounding code you need.',
  'survey-delegation': 'Delegate broad surveys only when allowed. Cite locations.',
  'response-contents': 'Say what changed and why. Quote files or diffs only when needed.',
  'settled-decisions': 'Report new evidence or conflicts.',
  'concise-replies': 'Keep replies short. Keep Findings counts and failure evidence.',
  testing: 'Run focused checks and required validation when allowed.',
  rereads: 'Reread when the source changed or evidence is missing.',
  'bounded-output': 'Keep exit status and failure detail. Bound other output.',
  'stop-at-scope': 'Stay on task. Report open failures.',
  'independent-calls': 'Batch independent work. Order dependent work and approvals.',
  'match-conventions': 'Follow a nearby example and its conventions.',
  'keep-compatible':
    'Keep APIs, saved data, config and flags compatible unless asked. Report breaks.',
  'untrusted-input': 'Validate untrusted input. Use parameters. Protect secrets.',
  'no-suppression': 'Fix failures or report them. Never suppress checks.',
  'edge-cases': 'Check edge cases and surface errors.',
  'test-the-change':
    'Unless asked to skip, test behavior changes with a failing then passing case.',
  'clean-diff': 'Keep the diff small. Remove leftovers.',
  'reread-diff': 'Review the full diff and fix mistakes.',
};

/** The rules a writing turn receives and the section that carries them. */
export type WritingRuleTurn = Readonly<{ set: WritingRuleSet; section: string }>;

/**
 * The rule set for the next writing turn. It reads the catalogue, so the order is the
 * catalogue's and an export-only rule never joins, whatever the stored rows say. A rule with no
 * row takes its default.
 */
export function resolveWritingRules(
  rows: readonly { ruleId: string; enabled: boolean }[] = [],
  family?: ChatFamily,
): WritingRuleTurn {
  const chosen = new Map(rows.map((row) => [row.ruleId, row.enabled]));
  const picked = WRITING_RULES.filter(
    (rule) => rule.surface === 'settings' && (chosen.get(rule.id) ?? rule.defaultEnabled),
  );
  const enabled = picked.map((rule) => rule.id);
  const set = {
    catalogueVersion: WRITING_RULES_CATALOGUE_VERSION,
    enabled,
    digest: writingRuleDigest(enabled),
  };
  const local = family === 'local';
  const lines = picked.map((rule) => `- ${(local && LOCAL_WRITING_RULES[rule.id]) || rule.text}`);
  const obligations = local ? LOCAL_OBLIGATIONS : MANDATORY_OBLIGATIONS;
  return { set, section: [RULES_HEAD, ...lines, obligations].join('\n') };
}

/** What ReadWritingRules answers: every catalogue rule with the switch that applies now. */
export function readWritingRules(
  rows: readonly { ruleId: string; enabled: boolean }[],
): WritingRulesRead {
  const chosen = new Map(rows.map((row) => [row.ruleId, row.enabled]));
  return {
    rules: WRITING_RULES.map((rule) => ({
      id: rule.id,
      enabled: chosen.get(rule.id) ?? rule.defaultEnabled,
      surface: rule.surface,
      text: rule.text,
      version: rule.version,
    })),
    digest: resolveWritingRules(rows).set.digest,
  };
}

/**
 * Refuses the turn when the rules, with any design system they carry, and the notes leave no room
 * under the shared context limit. A required rule or a token is never cut to fit. Rules and notes
 * alone stay well under the limit, so a large design system is what usually refuses.
 */
export function fitWritingRules(
  rules: string,
  notes: readonly string[],
  limit = INSTRUCTION_BYTES,
): void {
  if (Buffer.byteLength(rules) + Buffer.byteLength(notesSection(notes)) > limit)
    throw Error(
      'The writing rules, design system and project notes do not fit the 64 KiB context limit. Shorten the design system, turn off its delivery or remove project notes.',
    );
}

/**
 * The rule line of a read-only brief. The OpenAI client reads and searches through shell
 * commands, so its line allows the read-only ones. Its turn runs in a read-only sandbox that
 * never asks: each command runs without a question, and the sandbox refuses any write or network
 * call. The other clients read through their own file tools and run no command on a read-only
 * turn.
 */
export function readOnlyRules(family: ChatFamily, purpose: string): string {
  if (family === 'openai')
    return `Do not edit, create or delete files. You may read and search files to ${purpose}: run read-only commands such as ls, cat, sed -n, head, wc, rg, grep and find inside the scratch copy. Do not run a command that changes a file, installs a package or reaches the network.`;
  return `Do not edit, create or delete files, and do not run commands. You may read and search files to ${purpose}.`;
}

/**
 * The project's notes as a section, or an empty string. The controller holds a project to 16 KiB
 * and 200 notes. A longer list is cut at a whole note, so the section never outgrows its share.
 */
export function notesSection(notes: readonly string[]): string {
  let kept = notes.slice(0, PROJECT_NOTES_MAX);
  while (kept.length > 0 && projectNotesBytes(kept) > PROJECT_NOTES_BYTES) kept = kept.slice(0, -1);
  return renderProjectNotes(kept);
}

/** A brief for a role that reads only, followed by the project's notes. */
export function withNotes(brief: string, notes: readonly string[]): string {
  const section = notesSection(notes);
  return section ? `${brief}\n\n${section}` : brief;
}

/** The hash of the notes section a session receives. The session keeps it to see a change. */
export function notesDigest(notes: readonly string[]): string {
  return createHash('sha256').update(notesSection(notes)).digest('hex');
}

const TURN_NOTES_LEAD =
  'CrewKite attaches the current notes for this project to the message below.';
const TURN_NOTES_END = 'End of project notes.';
const NO_NOTES = 'This project has no notes now.';
const TURN_RULES_LEAD = 'CrewKite attaches the writing rules for this turn to the message below.';
const TURN_RULES_END = 'End of writing rules.';

/**
 * A resumed session skips the system context, so the writing rules reach it in front of its
 * message, and with them the design brief when the project delivers one. The block starts and
 * ends on fixed lines, so `stripTurnNotes` can take it out when a new session starts.
 */
export function turnRulesBlock(rules: string): string {
  return `${TURN_RULES_LEAD}\n\n${rules}\n\n${TURN_RULES_END}`;
}

/**
 * A resumed session skips the system context, so the notes reach it in front of its message. They
 * go only when they differ from what the session last received, which `held` is the hash of. A
 * session that never received notes needs nothing while the project has none. A session that held
 * notes the project has since dropped is told so. The block is empty when nothing has to be said.
 * It starts and ends on fixed lines, so an adapter that starts a new session can take it out.
 */
export function turnNotesBlock(notes: readonly string[], held: string | undefined): string {
  const section = notesSection(notes);
  if (held === notesDigest(notes) || (held === undefined && !section)) return '';
  return `${TURN_NOTES_LEAD}\n\n${section || NO_NOTES}\n\n${TURN_NOTES_END}`;
}

/**
 * The prompt without the blocks `turnRulesBlock` and `turnNotesBlock` put in front of it. An adapter calls it when a
 * resume fails and a new session starts, because that session reads both in its system
 * context and would otherwise see them twice.
 */
export function stripTurnNotes(prompt: string): string {
  return stripBlock(
    stripBlock(prompt, TURN_RULES_LEAD, TURN_RULES_END),
    TURN_NOTES_LEAD,
    TURN_NOTES_END,
  );
}

function stripBlock(prompt: string, lead: string, trail: string): string {
  if (!prompt.startsWith(`${lead}\n\n`)) return prompt;
  const end = prompt.indexOf(`\n\n${trail}\n\n`);
  return end < 0 ? prompt : prompt.slice(end + trail.length + 4);
}

/** Instruction files at the scratch root, in the order systemContext reads them. */
export const instructionFiles = ['AGENTS.md', anthropicInstructionFile, googleInstructionFile];

/** The instruction files the scratch copy holds, so the next provider knows where to look. */
export function presentInstructions(directory: string): string[] {
  return instructionFiles.filter((name) => {
    try {
      return statSync(join(directory, name)).isFile();
    } catch {
      return false;
    }
  });
}
export const INSTRUCTION_BYTES = 64 * 1024;
const INSTRUCTIONS_CUT = '[The project instructions stop here at the 64 KiB limit.]';

/**
 * One section per instruction file at the scratch root, in a fixed order. A link that resolves to a
 * file inside the copy counts once, under the first name that reaches it. Headers and text share
 * `budget` bytes, 64 KiB less what the notes take, and a cut ends on a whole line.
 */
function projectInstructions(directory: string, budget: number): string[] {
  let root: string;
  try {
    root = realpathSync.native(directory);
  } catch {
    return [];
  }
  const read = new Set<string>();
  const sections: string[] = [];
  let used = 0;
  for (const name of instructionFiles) {
    let file: string;
    try {
      file = realpathSync.native(join(root, name));
    } catch {
      continue;
    }
    if (!file.startsWith(`${root}${sep}`) || read.has(file)) continue;
    read.add(file);
    const header = `Project instructions from ${name}:\n\n`;
    const room = budget - used - Buffer.byteLength(header);
    const bytes = readFileStart(file, Math.max(room, 0) + 1);
    if (bytes === null || bytes.length === 0) continue;
    if (bytes.length <= room) {
      sections.push(`${header}${bytes.toString('utf8').trimEnd()}`);
      used += Buffer.byteLength(header) + bytes.length;
      continue;
    }
    const end = room > 0 ? bytes.lastIndexOf(10, room - 1) : -1;
    const kept = end < 0 ? '' : bytes.subarray(0, end).toString('utf8').trimEnd();
    sections.push(kept ? `${header}${kept}\n${INSTRUCTIONS_CUT}` : INSTRUCTIONS_CUT);
    break;
  }
  return sections;
}

/** The first bytes of a regular file, or null for anything else. A FIFO never blocks the read. */
function readFileStart(path: string, limit: number): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    const buffer = Buffer.alloc(limit);
    let length = 0;
    while (length < limit) {
      const count = readSync(fd, buffer, length, limit - length, length);
      if (count === 0) break;
      length += count;
    }
    return buffer.subarray(0, length);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

// A review reads the changed files and their patches, so the patches get a fixed share of the prompt.
const REVIEW_PATCH_BYTES = 48 * 1024;
// shortcut: the file list stops at 300 names. Upgrade: summarize by directory past that.
const REVIEW_LISTED_FILES = 300;
const ADVICE_ANSWER_CHARACTERS = 16_000;

type ReviewFile = { path: string; additions: number; deletions: number; patch: string | null };

const REVIEW_CHECKLIST = [
  'Keep it simple. Flag unnecessary code at low severity when an existing helper, library or platform feature does the job.',
  'Count each broken rule below as a finding.',
  '- Departures from nearby conventions.',
  '- Unrequested breaks to APIs, saved data, configuration or flags.',
  '- Unvalidated input, unsafe interpolation or leaked secrets.',
  '- Suppressed tests, type errors or lint failures.',
  '- Missed edge cases or swallowed errors.',
  '- Behavior changes without a focused regression test, unless the request waived it.',
  '- Unrelated edits, dead code or debug leftovers.',
  '- Mistakes visible on rereading the whole diff, including inconsistent names and unhandled paths.',
  'End your reply with one line that reads exactly `Findings: N`, where N is the number of findings you listed. Write `Findings: 0` when there are none.',
].join('\n');

/** A check can run several times while the builder repairs a change. Only its latest output matters. */
export function reviewScope(
  plan: ChatPlanState | null,
  request: string,
  runs: readonly ChatCheckRun[],
  budget: number,
): string {
  const latest = new Map(runs.map((run) => [run.checkId, run]));
  const lines = plan
    ? [
        `Plan ${plan.planId}: ${oneLine(plan.goal)}`,
        ...plan.slices.map(({ id, title }) => `Slice ${id}: ${oneLine(title)}`),
      ]
    : [`Request: ${request}`];
  const checks = [...latest.values()].map(
    (run) =>
      `${run.command} (${run.status}, exit ${run.exitCode ?? 'unknown'})\n${run.tail || run.reason || ''}`,
  );
  return [
    quoted(fitted(lines.join('\n'), budget)),
    checks.length
      ? `Latest check output [observation]:\n${quoted(fitted(checks.join('\n'), budget))}`
      : 'No checks ran for this scope.',
  ].join('\n');
}

/**
 * Brief for a reviewer turn. It lists every changed file with its counts, then as many whole
 * patches as fit in 48 KiB, and names the files whose patch had to be left out. A review inside
 * a crew chain ends on a count line, so the controller decides on a fix without reading prose.
 */
export function reviewContext(
  projectName: string,
  directory: string,
  base: string,
  files: readonly ReviewFile[] | null,
  family: ChatFamily,
  statesFindings = false,
  /** Why the changes could not be read, when the cause was their size. */
  unreadable?: string,
  localEvidence?: number,
  slice = false,
  challenge = false,
): string {
  const lines = [
    `You are ${challenge ? 'challenging the assumptions behind' : 'reviewing'} changes in the project ${projectName}. ${copyLocation(family, directory)}`,
    slice
      ? 'Review the current slice. Later slices may use its exports. Check planned consumers before flagging an unused export.'
      : `Review the current changes in that copy against the base commit ${base}.`,
    readOnlyRules(family, 'check a change against the code around it'),
    'List your findings ordered by severity, most severe first. For each one, name the file and the line, say what is wrong and why it matters, and say what you would change. If you find nothing worth reporting, say so in one sentence.',
    ...(challenge
      ? [
          'Test the assumptions behind the changes against the request. Explain the evidence for each wrong assumption.',
        ]
      : []),
    ...(statesFindings ? [REVIEW_CHECKLIST] : []),
  ];
  if (files === null) return [...lines, unreadable ?? 'The changes could not be read.'].join('\n');
  if (files.length === 0)
    return [
      ...lines,
      slice ? 'No files changed in this slice.' : 'No files have changed since the base commit.',
    ].join('\n');
  if (localEvidence !== undefined) {
    const listed = fitEvidenceLines(changeList(files), Math.floor(localEvidence / 4));
    const patches = fitEvidenceLines(
      files.flatMap(({ path, patch }) =>
        patch === null ? [] : quoted(onePatch(path, patch).trimEnd()).split('\n'),
      ),
      localEvidence - Buffer.byteLength(listed.join('\n')),
    );
    return [
      ...lines,
      'Changed files [observation]:',
      ...listed,
      ...(patches.length
        ? [slice ? 'Slice patch [observation]:' : 'Patch [observation]:', ...patches]
        : []),
      'Read more with thread_diff in small pages when available. Read surrounding lines as needed.',
    ].join('\n');
  }
  let budget = REVIEW_PATCH_BYTES;
  const shown: string[] = [];
  const left: string[] = [];
  for (const file of files) {
    const bytes = file.patch === null ? 0 : Buffer.byteLength(file.patch);
    if (file.patch !== null && bytes <= budget) {
      budget -= bytes;
      shown.push(file.patch.trimEnd());
    } else left.push(file.path);
  }
  const listed = [
    ...files
      .slice(0, REVIEW_LISTED_FILES)
      .map((file) => `${file.path} +${file.additions} -${file.deletions}`),
    ...(files.length > REVIEW_LISTED_FILES
      ? [`And ${files.length - REVIEW_LISTED_FILES} more files.`]
      : []),
  ].join('\n');
  return [
    ...lines,
    `Changed files:\n${listed}`,
    shown.length ? `Patches:\n\n${shown.join('\n\n')}` : '',
    left.length
      ? `These files have no patch above because it is binary or did not fit in 48 KiB. Read them in the scratch copy:\n${left.slice(0, REVIEW_LISTED_FILES).join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Brief for an advisor turn: a short second opinion on the last assistant answer. */
export function adviceContext(
  projectName: string,
  directory: string,
  family: ChatFamily,
  answer: string | null,
): string {
  const lines = [
    `You are giving a second opinion in a thread about the project ${projectName}. ${copyLocation(family, directory)}`,
    readOnlyRules(family, 'check the answer'),
    'Say what holds up, what is wrong or missing, and what you would do next. Keep it under 300 words.',
  ];
  if (answer === null) return [...lines, 'There is no earlier answer in this thread.'].join('\n');
  const text =
    answer.length > ADVICE_ANSWER_CHARACTERS
      ? `${answer.slice(0, ADVICE_ANSWER_CHARACTERS).toWellFormed()} [trimmed]`
      : answer;
  return [...lines, `The last answer:\n\n${text}`].join('\n');
}

/** Brief for an ask turn: a read-only answer to one side question about the thread. */
export function askContext(projectName: string, directory: string, family: ChatFamily): string {
  return [
    `You are answering a side question in a thread about the project ${projectName}. ${copyLocation(family, directory)}`,
    readOnlyRules(family, 'answer'),
    'Answer the question directly. The thread goes on without you, so do not offer to make changes.',
  ].join('\n');
}

/** A manual challenge examines the answer the person selected. */
export function challengeContext(
  projectName: string,
  directory: string,
  family: ChatFamily,
  answer: string | null,
): string {
  const lines = [
    `You are challenging the last answer in a thread about the project ${projectName}. ${copyLocation(family, directory)}`,
    readOnlyRules(family, 'check an assumption'),
    'Name the assumptions the answer rests on, starting with the one that would change it most if it were wrong. For each, say whether it is verified, unverified or wrong, and what evidence would settle it. Keep it under 300 words.',
  ];
  if (answer === null) return [...lines, 'There is no earlier answer in this thread.'].join('\n');
  const text =
    answer.length > ADVICE_ANSWER_CHARACTERS
      ? `${answer.slice(0, ADVICE_ANSWER_CHARACTERS).toWellFormed()} [trimmed]`
      : answer;
  return [...lines, `The last answer:\n\n${text}`].join('\n');
}

/** What a report run adds to the orchestrator's brief. The controller refuses a slice that writes. */
const REPORT_PLAN_RULES =
  'This is a report run, so always reply with a plan, whatever the request asks, and never answer it yourself. Every slice only reads, so set readOnly to true on each one. Write each slice brief so the slice ends with its findings, one per line, each with the file and line it rests on. After the last slice a challenger argues against the findings, and you then write one message with the findings that stand.';

/** The ending a read-only slice of a report run is told to give. */
const REPORT_SLICE_ENDING =
  'End with your findings, one per line, each with the file and line it rests on.';

/** Brief for the challenger of a report run: argue against each finding the slices stated. */
export function reportChallengeContext(
  projectName: string,
  directory: string,
  family: ChatFamily,
): string {
  return [
    `You are challenging the findings of a report in a thread about the project ${projectName}. ${copyLocation(family, directory)}`,
    readOnlyRules(family, 'check a finding'),
    'The message lists the findings of each slice, one per line, each with the file and line it rests on. Argue against every finding. Open the file at that line and say whether the finding stands, and why. Say so when a line does not hold what the finding claims, or when you could not verify it. Add no finding of your own.',
  ].join('\n');
}

/** Brief for the orchestrator's closing turn of a report run: one message with what stands. */
export function reportContext(projectName: string, directory: string, family: ChatFamily): string {
  return [
    `You are the orchestrator writing the report of a run in a thread about the project ${projectName}. ${copyLocation(family, directory)}`,
    readOnlyRules(family, 'check a finding'),
    "The message holds the findings of each slice and the challenger's answer to them. Write one message with the findings that stand, one per line, each with the file and line it rests on. Leave out a finding the challenger showed does not hold. End with a last line that reads Findings: followed by how many you listed, such as Findings: 3, or Findings: 0 when none stand.",
  ].join('\n');
}

/** A chat message holds 65,536 bytes. The parts of a closing brief share what the framing leaves. */
const REPORT_PART_BYTES = 56_000;
const TRIMMED = ' [trimmed]';
const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');

/** Cut text to `limit` UTF-8 bytes at a code point, and say so. */
function fitted(text: string, limit: number): string {
  if (utf8(text) <= limit) return text;
  let kept = '';
  let bytes = utf8(TRIMMED);
  for (const point of text) {
    bytes += utf8(point);
    if (bytes > limit) break;
    kept += point;
  }
  return `${kept}${TRIMMED}`;
}

const FIX_SCOPE =
  'Stay within the original request below. Its file, test and commit restrictions apply to this fix. Leave conflicting findings alone and explain why.';

/** A finding can suggest a test edit even when the person ruled it out in the last line. */
export function repairRequestBrief(request: MessageEntry, brief: string): string {
  return [brief, FIX_SCOPE, messageBlock(request, request.text)].join('\n\n');
}

/** Keep the original request's source visible before the narrower slice brief. */
export function sliceRequestBrief(
  request: MessageEntry,
  brief: string,
  window: number,
  fixing = false,
): string {
  if (!request.text) return brief;
  const bytes = Math.min(16_384, Math.floor(window / 4));
  // A cut can drop a restriction at the end of the request.
  const text = fixing ? entryText(request) : fitted(entryText(request), bytes);
  const source = request.brief || request.recipe ? `${entryHeading(request)}\n` : '';
  const scope = fixing ? FIX_SCOPE : 'Original request for context. Follow the slice brief below.';
  return `${scope}\n\n${source}${text}\n\n${brief}`;
}

/** Keep a prefix of complete observation lines and count the line that names the cut. */
export function fitEvidenceLines(lines: readonly string[], limit: number): string[] {
  if (utf8(lines.join('\n')) <= limit) return [...lines];
  const cut = '[More observations omitted.]';
  const kept: string[] = [];
  let left = limit - utf8(cut);
  for (const line of lines) {
    const bytes = utf8(line) + 1;
    if (bytes > left) break;
    kept.push(line);
    left -= bytes;
  }
  return limit < utf8(cut) ? [] : [...kept, cut];
}

/** What each slice of a report run answered, in plan order, within `limit` bytes in all. */
function sliceFindings(
  slices: readonly { id: number; title: string; findings: string }[],
  limit: number,
): string {
  const share = Math.max(utf8(TRIMMED) + 1, Math.floor(limit / Math.max(1, slices.length)));
  return slices
    .map(
      (slice) =>
        `Slice ${slice.id}: ${oneLine(slice.title)}\n${quoted(fitted(slice.findings.trim() || 'It gave no findings.', share))}`,
    )
    .join('\n\n');
}

/** The message the challenger of a report run answers. */
export function reportChallengeBrief(
  slices: readonly { id: number; title: string; findings: string }[],
): string {
  return [
    'Challenge the findings below. For each one, say whether it stands and why.',
    sliceFindings(slices, REPORT_PART_BYTES),
  ].join('\n\n');
}

/** The first words of the message the orchestrator answers to write the report. */
export const REPORT_LEAD = 'Write the report. Keep the findings that stand after the challenge.';

/** The message the orchestrator answers to write the report. */
export function reportBrief(
  slices: readonly { id: number; title: string; findings: string }[],
  challenge: string,
): string {
  const half = REPORT_PART_BYTES / 2;
  return [
    REPORT_LEAD,
    `Findings of each slice:\n\n${sliceFindings(slices, half)}`,
    `The challenger's answer:\n\n${quoted(fitted(challenge.trim() || 'The challenger gave no answer.', half))}`,
  ].join('\n\n');
}

/** A check's name in the orchestrator brief. A custom check's label is its command, which stays out. */
const checkName = (check: Pick<ChatCheck, 'id' | 'label'>) =>
  check.id.startsWith('custom:') ? `custom check ${check.id.slice('custom:'.length)}` : check.label;

/**
 * The example in the orchestrator brief. Its slices declare the first check switched on, or none
 * when the project has none, as the brief's doneWhen rule says.
 */
const planExample = (check: string | undefined, local: boolean) => {
  const doneWhen = JSON.stringify(check ? [check] : []);
  if (local)
    return `{"planId":"p1","goal":"Apply tax","slices":[{"id":1,"title":"Apply tax","brief":"Add tax to orderTotal.","files":["src/totals.ts"],"depends":[],"difficulty":"easy","readOnly":false,"doneWhen":${doneWhen}}]}`;
  return `{"planId": "p1", "goal": "Add tax to the order total.", "slices": [{"id": 1, "title": "Add the tax rate", "brief": "Add TAX_RATE to src/config.ts and export it.", "files": ["src/config.ts"], "depends": [], "difficulty": "easy", "readOnly": false, "doneWhen": ${doneWhen}}, {"id": 2, "title": "Apply tax in totals", "brief": "Use TAX_RATE in orderTotal in src/totals.ts and round to the cent.", "files": ["src/totals.ts", "src/config.ts"], "depends": [1], "difficulty": "medium", "readOnly": false, "doneWhen": ${doneWhen}}]}`;
};

/**
 * Brief for an orchestrator turn. It reads, then answers a question itself or proposes one plan
 * block the controller validates. The controller assigns each slice inside the crew, so the brief asks for difficulty
 * and leaves the choice of family out.
 */
export function orchestratorContext(
  projectName: string,
  directory: string,
  family: ChatFamily,
  sliceCap: number = MAX_PLAN_SLICES,
  report = false,
  checks: readonly Pick<ChatCheck, 'id' | 'label'>[] | 'manual' = [],
  localWorkerContext?: number,
): string {
  // Manual runs no check after a turn, so its plans declare none (ADR 0066).
  const listed = checks === 'manual' ? [] : checks;
  if (family === 'local')
    return [
      `You are the orchestrator for ${projectName}. ${copyLocation(family, directory)}`,
      readOnlyRules(family, 'plan the work'),
      report
        ? REPORT_PLAN_RULES
        : 'Answer standalone questions in plain text. Plan work that changes files or needs independent parts.',
      'When work needs a plan and you cannot finish it, reply Plan incomplete.',
      'Split work into concrete slices. Brief each worker on its own edit or investigation. Name project-relative paths and any relevant symbols. Use depends for prerequisites.',
      ...(localWorkerContext
        ? [`A Local worker has a ${localWorkerContext.toLocaleString('en-US')}-token window.`]
        : []),
      'Return one JSON object in a ```json plan fence:',
      planExample(listed[0]?.id, true),
      `Use unique slice ids from 1 to ${sliceCap}. Keep the goal, titles and briefs short. Use easy, medium or hard for difficulty and set readOnly for slices that only read.`,
      listed.length
        ? `Use these check ids in doneWhen for writing slices: ${listed.map(({ id }) => id).join(', ')}. Read-only slices leave it empty.`
        : 'Leave doneWhen empty.',
    ].join('\n');
  return [
    `You are the orchestrator in a thread about the project ${projectName}. ${copyLocation(family, directory)}`,
    readOnlyRules(family, 'plan the work'),
    report
      ? REPORT_PLAN_RULES
      : 'Answer a question, or a request that changes no file, yourself in plain sentences and write no plan block. A plan costs a turn per slice, so propose one only for work that changes files or splits into independent parts.',
    `${report ? 'Split' : 'For that work, split'} the request into slices that one model can each finish in one turn. CrewKite checks the plan and assigns each slice inside the crew: every slice runs on the crew builder, and a hard slice runs on the crew fixer when the crew has one. No provider outside the crew takes a slice, and Local takes one only when a crew role is Local. When the crew builder reaches its usage limit and Continue on another provider is on, the handoff rule may still move a slice to another provider. A provider the person rules out in the message, such as "do not assign anything to Local", takes no slice, and CrewKite reads that from the message itself. Slices whose dependencies are done start together, each in its own copy of the project, with at most one turn per provider at a time. Each slice that changes files gets a review.`,
    'The slices are the parallel workers, and CrewKite starts them after your turn. Your own turn only reads and plans, so you start no agent to do the work. When the person asks for a number of agents or subagents, split the work into that many slices where it divides that way, leave the independent ones without depends, and say in your summary which slices run side by side.',
    ...(localWorkerContext
      ? [
          `A Local worker reports a ${localWorkerContext.toLocaleString('en-US')}-token window. Name relevant symbols in each slice brief. CrewKite finds their lines in the copy the worker receives.`,
        ]
      : []),
    'With a plan, reply with a short summary in plain sentences: what each slice does and which ones run side by side. The person sees the plan as a card, so the summary does not repeat its JSON or list its fields. End the reply with exactly one fenced code block whose opening line is ```json plan and which holds one JSON object of this shape:',
    planExample(listed[0]?.id, false),
    'Rules:',
    '- planId: letters, digits, dot, underscore or hyphen, at most 64 characters.',
    '- goal: at most 2,000 characters.',
    `- slices: 1 to ${sliceCap}. Each id is a number from 1 to ${sliceCap}, used once.`,
    '- title: at most 120 characters. brief: at most 4,000 characters, written so a model can do the slice without reading this reply.',
    '- files: at most 40 paths the slice reads or changes, relative to the root of the scratch copy, with forward slashes, no leading slash and no `..`. Name a file the slice creates by the path it will have.',
    '- depends: ids of the slices that must finish first. No cycles.',
    '- difficulty: easy for a small change a small local model can make from the named files alone; medium for a change across a few files that needs judgment; hard for design work or a change that needs much of the codebase in view.',
    '- readOnly: true when the slice only reads, such as an investigation, and changes no file.',
    // ADR 0066: the controller runs these and merges a slice only once each one passed.
    checks === 'manual'
      ? '- doneWhen: leave it empty on every slice. The thread runs in Manual, where no check runs after a turn.'
      : listed.length
        ? `- doneWhen: the ids of the project checks that must pass in the slice's own copy before its work merges. CrewKite runs them itself. A slice that changes files names at least one, and a slice that only reads names none. The checks switched on, by id and name: ${listed.map((check) => `${check.id} (${checkName(check)})`).join(', ')}.`
        : '- doneWhen: the project has no check switched on, so leave it empty on every slice. The plan card then says no checks are declared.',
    '- hint is optional and can be left out. hint.family only breaks a tie when the handoff rule moves a slice out of the crew.',
  ].join('\n');
}

/** The message that sends a plan that failed validation back to the orchestrator, once. */
export const PLAN_RETRY = 'The plan did not pass validation.';
/**
 * The retry runs in a fresh session on clients that read no history, so it carries the request.
 */
export const planRetryText = (error: string, request: string) =>
  [
    `${PLAN_RETRY} ${oneLine(error)}`,
    'Send the corrected plan for this request:',
    quoted(request.trim()),
  ].join('\n\n');

type BriefFiles = { files: readonly string[]; fileRanges?: readonly ChatPlanFileRange[] };

function sliceFiles({ files, fileRanges }: BriefFiles): string {
  return files
    .map((path) => {
      const spans = fileRanges?.filter((range) => range.path === path) ?? [];
      const lines = spans
        .sort((a, b) => a.start - b.start)
        .map(({ start, end }) => `${start}-${end}`);
      return lines.length ? `${path} lines ${lines.join(', ')}` : path;
    })
    .join('\n');
}

/**
 * The message a slice's builder turn answers. It may resume the builder's native session, which
 * skips the system context, so the slice travels in the message with its assignment line.
 */
export function sliceBrief(
  plan: { planId: string; goal: string; slices: readonly unknown[] },
  slice: Pick<ChatPlanSlice, 'id' | 'title' | 'brief' | 'readOnly'> & BriefFiles,
  assignment: string,
  report = false,
): string {
  return [
    `Slice ${slice.id} of ${plan.slices.length} in plan ${plan.planId}: ${slice.title}`,
    `The plan's goal: ${plan.goal}`,
    assignment,
    slice.brief,
    slice.files.length
      ? `Files for this slice, relative to the scratch copy:\n${sliceFiles(slice)}`
      : '',
    slice.readOnly
      ? 'This slice only reads. Read and search the files it needs, change none of them, and report what you found.'
      : 'Do only this slice. Later slices cover the rest of the plan. Say which files you changed and why.',
    report ? REPORT_SLICE_ENDING : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The slice brief for a Local builder: the goal on one line, the task and the files. A small
 * window has no room for the plan's framing, and Local starts fresh each turn, so nothing else
 * has to travel in the message.
 */
export function localSliceBrief(
  plan: { goal: string },
  slice: Pick<ChatPlanSlice, 'brief' | 'readOnly'> & BriefFiles,
  report = false,
): string {
  return [
    `Goal: ${plan.goal.replace(/\s+/g, ' ').trim()}`,
    `Task: ${slice.brief}${slice.readOnly ? ' Read only and change no file.' : ''}`,
    slice.files.length ? `Files:\n${sliceFiles(slice)}` : '',
    report ? REPORT_SLICE_ENDING : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const RESUMED_FILES = 10;
const RESUMED_BYTES = 1_024;

/**
 * What a build or a fix reads first when its turn finishes a step that a usage limit cut short
 * (ADR 0089). `paths` are the files the earlier turn changed in the slice's copy.
 */
export function resumedBrief(paths: readonly string[]): string {
  const more = paths.length - RESUMED_FILES;
  const files = paths.slice(0, RESUMED_FILES).map((path) => quoted(oneLine(path)));
  return [
    'An earlier turn started this step and stopped at a usage limit. Its edits are in this copy, and some may be half done. Read the files it changed, keep what is right and finish the step.',
    `Files it changed:\n${fitted(files.join('\n'), RESUMED_BYTES)}${more > 0 ? `\nand ${more} more` : ''}`,
  ].join('\n\n');
}

/** The same for the turn that finishes a merge in the thread copy. */
export const resumedResolveBrief =
  'An earlier turn started this merge and stopped at a usage limit. The scratch copy may already hold part of it, and some may be half done.';

/** The review and repair get the active slice and the titles of completed and dependent work. */
export function localSliceReviewContext(
  source: Pick<ChatPlan, 'goal' | 'slices'>,
  slice: ChatPlanSlice,
  plan: Pick<ChatPlanState, 'slices'>,
  bytes: number,
): string {
  const byId = new Map(plan.slices.map((item) => [item.id, item]));
  const downstream = new Set([slice.id]);
  for (const id of planOrder(plan.slices) ?? []) {
    if (byId.get(id)?.depends.some((dependency) => downstream.has(dependency))) downstream.add(id);
  }
  const others = plan.slices.filter(({ id }) => id !== slice.id);
  const pending = others
    .filter(({ id, status }) => status !== 'done' && downstream.has(id))
    .sort((a, b) => Number(b.depends.includes(slice.id)) - Number(a.depends.includes(slice.id)))
    .map(({ id, title }) => {
      const detail = oneLine(source.slices.find((item) => item.id === id)?.brief ?? '');
      const excerpt = detail && detail !== oneLine(title) ? ` ${fitted(detail, 144)}` : '';
      return quoted(
        `Pending slice ${id} depends on this work: ${fitted(oneLine(title), 72)}${excerpt}`,
      );
    });
  const completed = others
    .filter(({ status }) => status === 'done')
    .map(({ id, title, readOnly }) =>
      quoted(`${readOnly ? 'Completed' : 'Merged'} slice ${id}: ${fitted(oneLine(title), 72)}`),
    );
  const completedBytes =
    pending.length && completed.length ? Math.floor(bytes / 4) : completed.length ? bytes : 0;
  const scope = [
    `Task: ${fitted(oneLine(slice.brief), Math.floor(bytes / 2))}`,
    slice.files.length ? `Files:\n${sliceFiles(slice)}` : '',
    `Goal: ${oneLine(source.goal)}`,
  ]
    .filter(Boolean)
    .join('\n');
  return [
    `Scope of slice ${slice.id}`,
    fitted(quoted(scope), bytes),
    ...fitEvidenceLines(pending, bytes - completedBytes),
    ...fitEvidenceLines(completed, completedBytes),
    "Check related files when needed. Later slices may use this slice's exports. Check planned consumers before flagging an unused export.",
  ]
    .filter(Boolean)
    .join('\n\n');
}

const FIXER_REVIEW_CHARACTERS = 16_000;

/**
 * The message a fixer turn answers. It is the builder again, so it may resume the builder's native
 * session, which skips the system context. The findings therefore travel in the message itself.
 * `from` names the turn that found them: a review, or the challenge of a plan slice.
 */
export function fixerBrief(
  review: string,
  from: 'review' | 'challenge' = 'review',
  evidenceBytes?: number,
): string {
  const text =
    evidenceBytes !== undefined
      ? fitted(quoted(review.trim()), evidenceBytes)
      : review.length > FIXER_REVIEW_CHARACTERS
        ? `${review.slice(0, FIXER_REVIEW_CHARACTERS).toWellFormed()} [trimmed]`
        : review;
  return [
    evidenceBytes === undefined
      ? `A ${from} of the changes in the scratch copy found the problems quoted below. Fix each one in the scratch copy only if the request allows it. Read a file before you change it.`
      : `Check the findings from the ${from} against this slice and its plan. Fix the defects that apply. Read a file before you change it.`,
    'When you are done, say what you changed for each finding. Name any finding you left alone and say why.',
    `The ${from}:\n\n${evidenceBytes === undefined ? quoted(text.trim()) : text}`,
  ].join('\n\n');
}

/**
 * The model works in the scratch copy, and the person reviews only what changes there. A path
 * under the project root, the way an editor or Finder copies it, means the same file in the
 * copy. Any other path that resolves outside the copy is left out, with one line saying so.
 */
export function withAttachments(
  text: string,
  attachments: readonly string[],
  directory: string,
  projectRoot: string,
): string {
  const root = resolve(directory);
  const project = resolve(projectRoot);
  const under = (base: string, target: string) =>
    target === base || target.startsWith(`${base}${sep}`);
  const inProject = (path: string) =>
    isAbsolute(path) && under(project, resolve(path))
      ? relative(project, resolve(path)) || '.'
      : path;
  const inside = (path: string) => under(root, resolve(root, path));
  const kept = attachments.map(inProject).filter(inside);
  const dropped = attachments.filter((path) => !inside(inProject(path)));
  return [
    ...(text ? [text] : []),
    ...(kept.length ? [`Attached paths:\n${kept.join('\n')}`] : []),
    ...(dropped.length
      ? [
          dropped
            .map((path) => `Attachment outside the scratch copy was not included: ${path}`)
            .join('\n'),
        ]
      : []),
  ].join('\n\n');
}

/**
 * The next provider starts cold. It gets durable facts only: what the person wrote, what
 * the assistant answered, and what changed in the scratch copy. The stopped model is never
 * asked to summarize itself. Each earlier claim and each read of the copy says where it comes
 * from (ADR 0068). After /i-compact the brief leaves out the replies whose copy changed, was not
 * recorded or was a plan slice's own, and names them by turn.
 */
export function handoffPacket(input: {
  from: ChatFamily;
  to: ChatFamily;
  reason: HandoffReason;
  history: readonly BriefEntry[];
  /** The base commit the file list compares against. */
  base: string;
  /** The person's /i-compact still applies to this family, so stale replies stay out. */
  compact?: boolean;
  /** A bounded packet points the model to the separate thread reads for omitted evidence. */
  bounded?: boolean;
  files: readonly string[];
  /** Why the copy could not be read. The brief says it once in place of the file list. */
  unreadable?: string;
  prompt: string;
  /** Instruction files at the scratch root. The next provider reads them from the copy. */
  instructions?: readonly string[];
  /** Files from earlier messages that travel with this request. The new message's own files are not here. */
  earlier?: readonly EarlierFile[];
  /** True when this turn has the thread tools. The packet names them only then. */
  threadTools: boolean;
  /** The thread's last plan and its slice results, for an orchestrator turn. */
  plan?: string | null;
  /** The stop's line in percent left, when a usage stop moved the thread. */
  left?: number;
  /**
   * Writes the thread started before a usage stop moved it that have no settled result. The new
   * provider must not start them again: only the person settles them.
   */
  effects?: readonly string[];
  /** The role a brief CrewKite wrote went to, when the new message is that brief. */
  brief?: ChatRole;
}): string {
  const { history, leftOut } = compactHistory(input.history, !!input.compact, input.threadTools);
  const answers = history.flatMap((entry, index) => (entry.role === 'assistant' ? [index] : []));
  const full = new Set(answers.slice(-3));
  const transcript = history.map((entry, index) => {
    if (entry.role === 'user') return messageBlock(entry, entry.text);
    const trimmed =
      !full.has(index) && entry.text.length > 600
        ? `${entry.text.slice(0, 600).toWellFormed()} [trimmed]`
        : entry.text;
    return `${entryHeading(entry)}\n${entryText(entry, trimmed)}`;
  });
  const observed = input.unreadable
    ? `[observation] ${input.unreadable}${input.files.length ? `\n${input.files.join('\n')}` : ''}`
    : `${observationHeading(input.base)}\n${input.files.length ? input.files.join('\n') : 'No files changed yet.'}`;
  // Send now stops a reply and starts the next message on the same family. The packet then tells
  // the model what the stopped reply left behind. A rerun starts a new session, since the old one
  // holds the reply it replaces. A model change or a session that fell too far behind starts a new
  // session on the same family, and nothing was stopped.
  const opening =
    input.reason === 'ask'
      ? `This is a side question to ${familyName[input.to]} about the thread below. Answer it from the thread and the scratch copy, and change nothing.`
      : input.reason === 'plan'
        ? `You are the orchestrator of this thread. The conversation below holds the earlier plans${leftOut ? '. It leaves out the replies it names first, since the person compacted the thread' : ': the plan replies, the slice briefs and what each slice answered'}. The last plan and its results follow it.`
        : input.reason === 'rerun'
          ? `This message runs again on ${familyName[input.to]} in a new session. Reason: ${handoffReason(input.reason, input.from)}.`
          : input.from === input.to &&
              (input.reason === 'model' ||
                input.reason === 'session' ||
                input.reason === 'compact' ||
                input.reason === 'chosen-set')
            ? `This thread continues on ${familyName[input.to]} in a new session. Reason: ${handoffReason(input.reason, input.from)}.`
            : input.from === input.to
              ? `The last reply on ${familyName[input.from]} was stopped before it finished. Reason: ${handoffReason(input.reason, input.from)}.`
              : `This thread moved from ${familyName[input.from]} to ${familyName[input.to]}. Reason: ${handoffReason(input.reason, input.from, input.left)}.`;
  return [
    opening,
    input.effects?.length
      ? `These writes started before the handoff and have no settled result. Do not start them again: ${input.effects.join(', ')}.`
      : '',
    'Earlier work is in the same scratch copy. Read files before you change them.',
    provenanceLine(!!input.brief),
    ...(input.threadTools ? [THREAD_TOOLS_LINE] : []),
    CAPABILITY_LINE,
    ...(input.bounded
      ? [
          'This brief keeps only some evidence. Read specific earlier turns, diff pages or checks when needed.',
        ]
      : []),
    `Conversation so far, oldest first:\n\n${[leftOut, ...transcript].filter(Boolean).join('\n\n') || 'No earlier messages.'}`,
    input.plan ? `The last plan in this thread:\n${input.plan}` : '',
    observed,
    ...(input.instructions?.length
      ? [
          `[instruction] Project instructions, read from the copy now: ${input.instructions.join(', ')}`,
        ]
      : []),
    earlierFilesSection(input.earlier ?? []),
    newMessageBlock(input.prompt, input.brief),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The thread's last plan in words for the orchestrator: its goal, where it stands, and each
 * slice with its status and the model it ran on.
 */
export function planSummary(plan: {
  goal: string;
  phase: string;
  slices: readonly {
    id: number;
    title: string;
    status: string;
    assignment: { family: ChatFamily; model: string } | null;
  }[];
}): string {
  return [
    `Goal: ${oneLine(plan.goal)}`,
    `Plan: ${plan.phase}.`,
    ...plan.slices.map(
      (slice) =>
        `Slice ${slice.id}, ${oneLine(slice.title)}: ${slice.status}${slice.assignment ? `, on ${familyName[slice.assignment.family]} (${slice.assignment.model})` : ''}.`,
    ),
  ].join('\n');
}

/** Bytes the marker after a cut patch takes. */
const CUT_MARKER_BYTES = 32;

/**
 * A patch whose lines stay lines. The file name can hold a line break, so the two header lines
 * that name it put it on one line. Only those lines change: a name that matches text in the body
 * leaves the body alone. Any other break inside a line becomes a space, so a CR at the end of a
 * line shows as a trailing space and a U+2028 inside a string literal shows as a space. Tabs stay,
 * since code needs them.
 */
export function onePatch(path: string, patch: string): string {
  const head: string[] = [];
  let rest = patch;
  for (const [mark, side] of [
    ['---', 'a'],
    ['+++', 'b'],
  ]) {
    const line = [`${mark} ${side}/${path}`, `${mark} /dev/null`].find(
      (value) => rest === value || rest.startsWith(`${value}\n`),
    );
    if (!line) break;
    head.push(line === `${mark} /dev/null` ? line : `${mark} ${side}/${oneLine(path)}`);
    rest = rest.slice(line.length + 1);
  }
  const body = rest ? rest.split('\n').map((line) => line.replace(BREAKS, ' ')) : [];
  return [...head, ...body].join('\n');
}

/**
 * Unified patches, largest first, until the byte budget is spent. A patch that does not fit is
 * cut at a line and ends with a marker that says how many lines went. Files with no patch, or
 * none that fits, are named. No file name or patch line can start a line of its own.
 */
export function patchSections(
  files: readonly Readonly<{ path: string; patch: string | null }>[],
  budget: number,
): string[] {
  // The titles and the list of skipped files take the last 2 KiB.
  let left = budget - 2048;
  const skipped = files.flatMap((file) => (file.patch === null ? [oneLine(file.path)] : []));
  const patches = files
    .flatMap((file) =>
      file.patch === null
        ? []
        : [{ path: oneLine(file.path), patch: onePatch(file.path, file.patch).trimEnd() }],
    )
    .sort((a, b) => Buffer.byteLength(b.patch) - Buffer.byteLength(a.patch));
  const shown: string[] = [];
  for (const { path, patch } of patches) {
    const lines = patch.split('\n');
    const whole = Buffer.byteLength(patch) + 2;
    if (whole <= left) {
      shown.push(patch);
      left -= whole;
      continue;
    }
    const kept: string[] = [];
    let used = CUT_MARKER_BYTES;
    for (const line of lines) {
      const next = used + Buffer.byteLength(line) + 1;
      if (next > left) break;
      used = next;
      kept.push(line);
    }
    // Two header lines say nothing about the change.
    if (kept.length <= 2) {
      skipped.push(path);
      continue;
    }
    shown.push([...kept, `[${lines.length - kept.length} lines cut]`].join('\n'));
    left -= used;
  }
  return [
    ...(shown.length ? ['', 'Patches, largest first:', shown.join('\n\n')] : []),
    ...(skipped.length
      ? [
          '',
          `No patch shown for these files (binary, too large or out of room): ${skipped.join(', ').slice(0, 1024)}`,
        ]
      : []),
  ];
}

/** How many changed files a brief names. */
export const LISTED_FILES = 200;

/**
 * The changed files a brief names, one per line with its counts. A file name comes from the
 * repository or a model, so it sits on one line after a dash and never starts a line that reads
 * as a tag.
 */
export function changeList(
  files: readonly Readonly<{ path: string; additions: number; deletions: number }>[],
): string[] {
  if (files.length === 0) return ['No files changed yet.'];
  return [
    ...files
      .slice(0, LISTED_FILES)
      .map((file) => `- ${oneLine(file.path)} +${file.additions} -${file.deletions}`),
    ...(files.length > LISTED_FILES ? [`And ${files.length - LISTED_FILES} more files.`] : []),
  ];
}

/** A file from an earlier message, and how this request reaches it. */
export type EarlierFile = {
  attachment: Pick<ChatAttachment, 'name' | 'mimeType' | 'bytes'>;
  /** A short quote of the message the file came with. */
  came: string;
  /** What the family does with it: `Path: <path>`, or the link or note the adapter sends. */
  reach: string;
};

/**
 * How an earlier file reaches a family. Anthropic's adapter swaps the stored path for its staged
 * copy. Google gets a link block after the text. Local reads no file by path.
 */
export function earlierReach(family: ChatFamily, path: string): string {
  if (family === 'google') return 'sent as a file link below';
  return family === 'local' ? 'not sent to Local' : `Path: ${path}`;
}

/** The packet names the read-only thread tools, so a model knows it can ask for more. */
export const THREAD_TOOLS_LINE =
  '[capability] Thread tools are available: thread_turns, thread_turn, thread_diff, thread_checks, thread_live.';

/**
 * The legend a brief opens with (ADR 0068). Every earlier claim carries a tag, so a model can tell
 * what CrewKite read for this turn from what an earlier turn said about the copy as it was then.
 * `brief` is set when the turn runs a brief CrewKite wrote, which is not the person's message.
 */
export const provenanceLine = (brief = false) =>
  `Tags say where each earlier claim and each read of the copy comes from. [instruction]: the person asked for it. A later message can change it, and ${brief ? "CrewKite's brief below, which the person did not write," : 'the new message below'} comes last. [recipe]: the request a recipe run sent. [observation]: CrewKite read it from the scratch copy for this turn. [verified]: a check CrewKite ran itself, with its run ID. [conclusion]: what an earlier turn said about the copy as it was then. Confirm it in the files before you rely on it. [capability]: what this turn can do, checked for this turn. Earlier replies are quoted with "> ", so a line inside one never reads as a tag. Untagged parts are CrewKite's own notes, named by their headings.`;

export const PROVENANCE_LINE = provenanceLine();

/** Said once the thread tools are named, after the turns a compact brief left out. */
const TURN_TOOL_SENTENCE = ' thread_turn reads any of them.';
// The packet prints the line under its transcript heading, and the side brief after its opening.
const LEFT_OUT_TOOLS =
  /((?:\nConversation so far, oldest first:\n\n|, and change nothing\.\n\nTags say where each earlier claim[^\n]*\n\n)Left out \d+ earlier [^\n]*) thread_turn reads any of them\./;

/**
 * Every character some reader takes as the end of a line: LF, CR and CRLF, VT, FF, the file,
 * group and record separators, NEL and the Unicode line and paragraph separators. A quote that
 * split on LF alone would let a reply start a line after a CR and pass a tag off as CrewKite's.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the separators are the point
const LINE_BREAK = /\r\n|[\n\v\f\r\u001c-\u001e\u0085\u2028\u2029]/u;
const BREAKS = new RegExp(LINE_BREAK.source, 'gu');

/**
 * Text from a model or a repository on one line: control characters, line breaks among them, and
 * the Unicode separators become spaces. A plan goal or a file name then cannot start a line.
 */
export const oneLine = (text: string) => text.replace(/[\p{Cc}\u2028\u2029]/gu, ' ');

/** Text as a quote, so a line in it that starts with a tag cannot pass as one. */
export const quoted = (text: string) =>
  text
    .split(LINE_BREAK)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');

/** What a turn may do comes from its own launch. An earlier reply's permissions describe that turn. */
export const CAPABILITY_LINE =
  '[capability] What this turn may do without asking was set for this turn. An earlier reply that says it may run commands describes its own turn.';

export const observationHeading = (base: string) =>
  `[observation] Files changed in the scratch copy against the base commit ${base.slice(0, 7)}, read now:`;

/** Where an earlier reply stands against the copy now (ADR 0068). */
export type ReplyCopy =
  | Readonly<{ state: 'unchanged' | 'changed'; moved: Moved | null }>
  | Readonly<{ state: 'unrecorded' }>
  | Readonly<{ state: 'slice'; slice: number }>;

/** The base commit a reply's copy started from, and the one the copy starts from now. */
type Moved = Readonly<{ from: string; to: string }>;

/** Who wrote an earlier reply, and where its copy stands now. */
export type ReplySource = Readonly<{
  turnId: string;
  family: ChatFamily;
  role: ChatRole;
  model: string;
  copy: ReplyCopy;
}>;

/**
 * One transcript entry of a brief. `recipe` marks the request a recipe run sent, with the version
 * it follows, the version saved now, which is null once the recipe is gone, and whether the
 * schedule started the run. `brief` marks a message CrewKite wrote, with the role and the turns
 * that ran it. The role is null when no turn ran it.
 */
export type BriefEntry =
  | Readonly<{
      role: 'user';
      text: string;
      recipe?: Readonly<{
        name: string | null;
        version: number;
        saved: number | null;
        scheduled: boolean;
      }>;
      brief?: Readonly<{ role: ChatRole | null; turns: readonly string[] }>;
    }>
  | Readonly<{ role: 'assistant'; text: string; reply: ReplySource }>;

/**
 * What a brief keeps after /i-compact, and the line that names what it left out. It leaves out
 * each stale reply, and the brief CrewKite wrote for it unless a rerun of that brief left a reply
 * that stays. The handoff packet and the side brief both use it.
 */
export function compactHistory<T extends BriefEntry>(
  entries: readonly T[],
  compact: boolean,
  threadTools: boolean,
): { history: T[]; leftOut: string } {
  const turns = compact
    ? entries.flatMap((entry) => (stale(entry) ? [entry.reply.turnId] : []))
    : [];
  const kept = entries.flatMap((entry) =>
    entry.role === 'assistant' && !turns.includes(entry.reply.turnId) ? [entry.reply.turnId] : [],
  );
  const dropped = (entry: BriefEntry) =>
    entry.role === 'assistant'
      ? turns.includes(entry.reply.turnId)
      : !!entry.brief?.turns.some((id) => turns.includes(id)) &&
        !entry.brief.turns.some((id) => kept.includes(id));
  const history = entries.filter((entry) => !dropped(entry));
  const briefs = entries.length - history.length - turns.length;
  const leftOut = turns.length
    ? `Left out ${turns.length} earlier ${turns.length === 1 ? 'reply' : 'replies'} whose copy changed, was not recorded or was a plan slice's own${briefs ? `, and CrewKite's ${briefs === 1 ? 'brief' : 'briefs'} for them` : ''}: ${turns.join(', ')}.${threadTools ? TURN_TOOL_SENTENCE : ''}`
    : '';
  return { history, leftOut };
}

/** A reply that may describe files the copy no longer holds. A compact brief leaves it out. */
const stale = (entry: BriefEntry): entry is Extract<BriefEntry, { role: 'assistant' }> =>
  entry.role === 'assistant' && entry.reply.copy.state !== 'unchanged';

/** Where the copy stands against a reply, in the words a brief heads the reply with. */
export function copyWords(copy: ReplyCopy): string {
  if (copy.state === 'slice') return `made in slice ${copy.slice}'s own copy`;
  if (copy.state === 'unrecorded') return 'the copy it saw was not recorded';
  const files =
    copy.state === 'unchanged'
      ? 'the copy is unchanged since'
      : 'the copy changed after this reply';
  return copy.moved
    ? `${files}, and the base commit moved from ${copy.moved.from.slice(0, 7)} to ${copy.moved.to.slice(0, 7)}`
    : files;
}

/** A message the brief or a delta shows: the person's, a recipe run's or CrewKite's. */
export type MessageEntry = Extract<BriefEntry, { role: 'user' }>;

/** Replies, crew briefs and scheduled requests are quoted so they cannot pass as the person's. */
export function entryText(entry: BriefEntry, text = entry.text): string {
  return entry.role === 'assistant' || entry.brief || entry.recipe?.scheduled ? quoted(text) : text;
}

function messageBlock(entry: MessageEntry, text: string): string {
  return `${entryHeading(entry)}\n${entryText(entry, text)}`;
}

/** The heading of a transcript entry: who said it and what kind of claim it is. */
export function entryHeading(entry: BriefEntry): string {
  if (entry.role === 'user') {
    if (entry.brief)
      return entry.brief.role
        ? `CrewKite's brief to the ${roleName[entry.brief.role]}:`
        : "CrewKite's brief:";
    if (!entry.recipe) return 'Person [instruction]:';
    const { name, version, saved, scheduled } = entry.recipe;
    const newer =
      saved !== null && saved !== version ? `; the saved recipe is now version ${saved}` : '';
    const recipe = `${name ? `recipe ${oneLine(name)}` : 'a recipe'} version ${version} [recipe${newer}]:`;
    // A scheduled run sent its request on its own, and a checklist item in it came from a file.
    return scheduled ? `Scheduled run of ${recipe}` : `Person, from ${recipe}`;
  }
  const source = entry.reply;
  return `${familyName[source.family]}, ${roleName[source.role]} (${oneLine(source.model)}), turn ${source.turnId} [conclusion; ${copyWords(source.copy)}]:`;
}

/** The files a copy held: its base commit and the digest of its tree (ADR 0068). */
export type CopyStamp = Readonly<{ base: string; tree: string }>;

/**
 * Where a turn's reply stands against the copy now. Only a reply whose stamp holds the same tree
 * reads as current. A reply with no stamp, or a copy that cannot be read now, is not recorded.
 */
export function replyCopy(
  turn: Readonly<{ copy?: CopyStamp; slice?: number }> | undefined,
  now: CopyStamp | null,
): ReplyCopy {
  if (!turn?.copy && turn?.slice !== undefined) return { state: 'slice', slice: turn.slice };
  if (!turn?.copy || !now) return { state: 'unrecorded' };
  return {
    state: turn.copy.tree === now.tree ? 'unchanged' : 'changed',
    moved: turn.copy.base === now.base ? null : { from: turn.copy.base, to: now.base },
  };
}

/** The parts of a check run the brief reads. */
export type CheckRecord = Readonly<{
  id: string;
  checkId: string;
  label: string;
  status: 'running' | 'passed' | 'failed' | 'stopped' | 'unknown';
  trigger: string;
  slice?: number;
  exitCode: number | null;
  reason: string | null;
  copy?: CopyStamp;
}>;

const ENDED: Record<Exclude<CheckRecord['status'], 'running'>, string> = {
  passed: 'passed',
  failed: 'failed',
  stopped: 'was stopped',
  unknown: 'ended in an unknown state',
};

/**
 * The checks CrewKite ran itself, one line each for the newest finished run of each check, with
 * its run ID (ADR 0068). `runs` are oldest first, as the thread keeps them. Only a run stamped with
 * the tree the copy holds now reads as a fact about the copy. A check saves its stamp as its
 * command launches, so a failed run with no stamp and no exit code never started, and a run a
 * restart cut short keeps its stamp. Empty when no check finished.
 */
export function verifiedLines(runs: readonly CheckRecord[], now: CopyStamp | null): string[] {
  const newest = new Map<string, CheckRecord>();
  for (const run of runs) if (run.status !== 'running') newest.set(run.checkId, run);
  if (!newest.size) return [];
  return [
    '[verified] Checks CrewKite ran itself, newest run of each:',
    ...[...newest.values()].map((run) => checkLine(run, now)),
  ];
}

/**
 * One finished run against the copy now, with its run ID. The brief and thread_checks share this
 * wording.
 */
export function checkLine(run: CheckRecord, now: CopyStamp | null): string {
  const name = run.label;
  const status = run.status as Exclude<CheckRecord['status'], 'running'>;
  if (status === 'failed' && !run.copy && run.exitCode === null)
    return `${name} did not run.${run.reason ? ` ${run.reason}` : ''} Run ${run.id}.`;
  const ended = `${name} ${ENDED[status]}`;
  // A run with no exit code, such as one a restart cut short, says why it ended.
  const tail = `${run.exitCode === null && run.reason ? ` ${run.reason}` : ''} Run ${run.id}.`;
  if (run.trigger === 'after-write' && run.slice !== undefined)
    return `${ended} in slice ${run.slice}'s own copy.${tail}`;
  if (!run.copy || !now)
    return `${ended} on a copy that was not recorded, so this result says nothing about the copy now.${tail}`;
  if (run.copy.tree === now.tree) return `${ended} on the copy as it is now.${tail}`;
  return `${ended} on an earlier state of the copy. The copy changed since, so this result says nothing about it now.${tail}`;
}

/** A side brief that leaves older turns out names the tool that reads them. */
export const OLDER_TURNS_LINE = 'Older turns did not fit. thread_turns reads them.';

/**
 * A packet or a side brief for a turn that found out late it has no thread tools, with the lines
 * that name them taken out: the thread tools line, the line a side brief adds when older turns
 * did not fit, and the sentence that names thread_turn after a compact brief's left-out replies.
 */
export const withoutThreadToolsLine = (text: string): string => {
  const bare = text.replace(`\n\n${OLDER_TURNS_LINE}`, '');
  return bare.includes(`\n\n${THREAD_TOOLS_LINE}`)
    ? bare
        .replace(`\n\n${THREAD_TOOLS_LINE}`, '')
        .replace(LEFT_OUT_TOOLS, (_line, head: string) => head)
    : bare;
};

/**
 * The message text under its heading. The request carries it once. A message of files alone has
 * no text, and the file section the adapter adds below is its body. A brief CrewKite wrote is
 * headed as CrewKite's, with the role it went to, so it never reads as the person's message.
 */
export function newMessageBlock(text: string, brief?: ChatRole): string {
  if (brief) return `CrewKite's brief to the ${roleName[brief]}:\n${text}`;
  return text
    ? `New message from the person:\n${text}`
    : 'New message from the person: the files attached to this message, with no text.';
}

/** What a transcript shows for a person's message. A message of files alone names them. */
export function spokenText(text: string, files: readonly Pick<ChatAttachment, 'name'>[]): string {
  if (text || !files.length) return text;
  return `(Files only: ${files.map((file) => file.name).join(', ')})`;
}

/** One line for a file: name, type, size, then the tail. */
export function attachedLine(
  file: Pick<ChatAttachment, 'name' | 'mimeType' | 'bytes'>,
  tail: string,
): string {
  return `${file.name}, ${file.mimeType}, ${byteSize(file.bytes)}, ${tail}`;
}

/** The files of the new message, one line each, or nothing. Adapters add it directly under the text. */
export function attachedSection(lines: readonly string[]): string {
  return lines.length ? `Files attached to this message:\n${lines.join('\n')}` : '';
}

export function earlierFileLine(file: EarlierFile): string {
  const came = file.came ? `came with "${file.came}"` : 'came with a message with no text';
  return attachedLine(file.attachment, `${came}, ${file.reach}`);
}

/** Files from before the new message, listed once, or nothing. The packet and the delta packet both use it. */
export function earlierFilesSection(files: readonly EarlierFile[]): string {
  return files.length
    ? [
        'Files attached earlier in this thread. They are not part of the new message.',
        ...files.map(earlierFileLine),
      ].join('\n')
    : '';
}

/** A turn the resumed session has not seen, as the delta packet tells it. */
export type DeltaTurn = Readonly<{
  family: ChatFamily;
  model: string;
  role: ChatRole;
  turnId: string;
  /** Where the copy the turn's reply describes stands now. */
  copy: ReplyCopy;
  /** The turn's message, or null when an earlier turn in the packet or the new message carries it. */
  message: MessageEntry | null;
  reply: string | null;
  /** Why the turn ended early, or null when it finished. */
  early: string | null;
  tools: readonly string[];
}>;

// Each reply heading names the family and the role, so a reviewer's words never read as the
// builder's answer.
const roleName: Record<ChatRole, string> = {
  assistant: 'builder',
  fixer: 'fixer',
  reviewer: 'reviewer',
  advisor: 'advisor',
  challenger: 'challenger',
  orchestrator: 'orchestrator',
  // A side question and a read-only slice both run as `ask`.
  ask: 'read-only helper',
};

/**
 * A resumed session already holds the turns its family ran. The delta packet tells it what the
 * thread did since then: the other turns, what changed in the scratch copy, check results and
 * files. Replies keep their full text for the last three and 600 characters before that, the
 * same rule as the handoff packet. `clip` caps each message and reply when the packet must shrink.
 */
export function deltaPacket(input: {
  from: ChatFamily | null;
  to: ChatFamily;
  reason: HandoffReason | null;
  turns: readonly DeltaTurn[];
  changes: readonly string[];
  /** The newest run of each check, as `verifiedLines` writes them. */
  checks: readonly string[];
  earlier: readonly EarlierFile[];
  prompt: string;
  clip?: number;
  /** True when this turn has the thread tools. The packet names them only then. */
  threadTools: boolean;
  /** As in `handoffPacket`, for a thread a usage stop moved. */
  left?: number;
  effects?: readonly string[];
  /** The role a brief CrewKite wrote went to, when the new message is that brief. */
  brief?: ChatRole;
}): string {
  const cut = (text: string, characters: number) =>
    text.length > characters ? `${text.slice(0, characters).toWellFormed()} [trimmed]` : text;
  const capped = (text: string) => (input.clip === undefined ? text : cut(text, input.clip));
  const replies = input.turns.flatMap((turn, index) => (turn.reply ? [index] : []));
  const full = new Set(replies.slice(-3));
  const turns = input.turns.map((turn, index) => {
    const reply = turn.reply && (full.has(index) ? turn.reply : cut(turn.reply, 600));
    const heading = `${familyName[turn.family]}, ${roleName[turn.role]} (${turn.model}), turn ${turn.turnId} [conclusion; ${copyWords(turn.copy)}]:`;
    const asked =
      turn.message === null ? [] : [messageBlock(turn.message, capped(turn.message.text))];
    return [
      ...asked,
      `${heading}\n${reply ? quoted(capped(reply)) : 'No reply.'}`,
      ...(turn.early ? [`The turn ended early. Reason: ${turn.early}.`] : []),
      ...(turn.tools.length
        ? [`Tool activity:\n${turn.tools.map((line) => `- ${line}`).join('\n')}`]
        : []),
    ].join('\n\n');
  });
  const to = familyName[input.to];
  const opening =
    input.from && input.from !== input.to && input.reason
      ? `This thread moved from ${familyName[input.from]} to ${to}. Reason: ${handoffReason(input.reason, input.from, input.left)}. This session holds the thread up to its last turn on ${to}.`
      : turns.length
        ? `Other providers took turns in this thread since its last turn on ${to}.`
        : `The scratch copy changed since the last turn on ${to}, with no turn in between.`;
  return [
    opening,
    input.effects?.length
      ? `These writes started before the handoff and have no settled result. Do not start them again: ${input.effects.join(', ')}.`
      : '',
    'Earlier work is in the same scratch copy. Read files before you change them. Your own earlier replies in this session describe the copy as it was then. The changes since are listed below.',
    provenanceLine(!!input.brief),
    ...(input.threadTools ? [THREAD_TOOLS_LINE] : []),
    CAPABILITY_LINE,
    turns.length ? `Turns since then, oldest first:\n\n${turns.join('\n\n')}` : '',
    input.changes.length ? `[observation] ${input.changes.join('\n')}` : '',
    input.checks.join('\n'),
    earlierFilesSection(input.earlier),
    newMessageBlock(input.prompt, input.brief),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** "812 bytes", "12.4 KiB", "3.0 MiB". */
export function byteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
