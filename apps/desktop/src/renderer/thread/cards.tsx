import type { ChatCatalogRead, ChatFailure, ChatModelSelection } from '@crewkite/contracts';
import {
  Brain,
  Check,
  ChevronRight,
  CircleX,
  FileSearch,
  FileText,
  LoaderCircle,
  Pencil,
  Search,
  ShieldQuestion,
  SquareTerminal,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import { AskedFiles } from '../asked-files.tsx';
import { familyName } from '../components.tsx';
import { formatSpan } from '../usage-gauges.tsx';
import type { TryWithChoice } from './file-fit.ts';
import { ModelPicker } from './model-picker.tsx';
import { projectRelative } from './scratch-paths.ts';
import { spawnCardBadge, subagentRows, unlistedLine } from './subagent-view.ts';
import { SubagentBadge } from './turn-chip.tsx';
import {
  answerNote,
  automatic,
  deniedPermissions,
  type PermissionBlock,
  runLabel,
  type ThinkingBlock,
  type ToolBlock,
  type ToolRun,
} from './turn-fold.ts';

const toolIcons = {
  read: FileText,
  search: Search,
  edit: Pencil,
  command: SquareTerminal,
  other: Wrench,
} as const;

const lastLine = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? '';

// A finished block with no text never reaches this card; viewBlocks leaves it out. A live one with
// no text yet has nothing to open.
export function ThinkingCard({ block, ended }: { block: ThinkingBlock; ended: boolean }) {
  const [open, setOpen] = useState(false);
  const live = !block.done && !ended;
  const hasBody = block.text.trim() !== '';
  return (
    <div className={live ? 'th-card th-thinking is-live' : 'th-card th-thinking'}>
      <button
        type="button"
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
        onClick={() => setOpen(!open)}
      >
        <Brain size={14} aria-hidden="true" />
        <span className="th-card-title">{live ? 'Thinking' : 'Thought'}</span>
        {!open && <span className="th-preview">{lastLine(block.text)}</span>}
        {hasBody && <ChevronRight size={14} className="th-chevron" aria-hidden="true" />}
      </button>
      {open && hasBody && <div className="th-thinking-body">{block.text}</div>}
    </div>
  );
}

const statusText = { ok: 'Done', error: 'Failed', denied: 'Denied', stopped: 'Stopped' } as const;

function StatusMark({ status }: { status: ToolBlock['status'] }): ReactNode {
  if (status === 'running')
    return <LoaderCircle size={14} className="th-spin" aria-label="Running" />;
  if (status === 'ok') return <span className="sr-only">{statusText.ok}</span>;
  return (
    <span className="th-tool-status">
      <CircleX size={14} aria-hidden="true" />
      {statusText[status]}
    </span>
  );
}

// A title can be just the first line of a command. Show the reported command
// verbatim in the details without dumping unrelated fields from the tool input.
function commandText({ toolKind, input, title }: ToolBlock): string {
  if (toolKind === 'command') {
    if (typeof input === 'string' && input.trim()) return input;
    if (input && typeof input === 'object')
      for (const [key, value] of Object.entries(input))
        if (/^(command(_?line)?|cmd)$/i.test(key) && typeof value === 'string' && value.trim())
          return value;
  }
  return title;
}

function Detail({ block: { detail, files } }: { block: PermissionBlock }) {
  if (files) return <AskedFiles files={files} detail={detail} />;
  return detail ? <pre>{detail}</pre> : null;
}

function Decision({
  block,
  toolKind,
}: {
  block: PermissionBlock;
  toolKind?: ToolBlock['toolKind'];
}) {
  const chosen = block.options.find((option) => option.id === block.choice);
  const answer = answerNote(block, toolKind);
  const detail = (
    <>
      <Detail block={block} />
      {block.reason && <p className="th-muted">{block.reason}</p>}
      <p className="th-resolved">
        <ShieldQuestion size={13} aria-hidden="true" />
        <span>{answer}</span>
        {automatic(block) && <span>{chosen?.label ?? block.choice}</span>}
      </p>
    </>
  );
  return toolKind ? (
    <div className="th-decision">
      <p>{block.question}</p>
      {detail}
    </div>
  ) : (
    <details className="th-decision">
      <summary title={block.question}>
        {chosen?.kind === 'deny' ? 'Permission denied' : answer} · {block.question}
      </summary>
      <p>{block.question}</p>
      {detail}
    </details>
  );
}

function MiniDiff({ patch }: { patch: string }) {
  const lines = patch.split('\n').filter((line) => !/^(diff |index |--- |\+\+\+ )/.test(line));
  const shown = lines.slice(0, 10);
  return (
    <pre className="th-diff">
      {shown.map((line, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: diff lines have no identity beyond their position
        <span key={index} className={lineClass(line)}>
          {line || ' '}
        </span>
      ))}
      {lines.length > shown.length && (
        <span className="th-diff-more">{lines.length - shown.length} more lines</span>
      )}
    </pre>
  );
}

export const lineClass = (line: string) =>
  line.startsWith('+')
    ? 'is-add'
    : line.startsWith('-')
      ? 'is-del'
      : line.startsWith('@@')
        ? 'is-hunk'
        : '';

/** The subagents a spawn card started, one row each with its latest action. */
function SubagentList({
  block,
  ended,
  start,
}: {
  block: ToolBlock;
  ended: boolean;
  start: number;
}) {
  if (!block.subagents) return null;
  const more = unlistedLine(block.subagents);
  return (
    <>
      <ul className="sa-list" aria-label="Subagents">
        {subagentRows(block.subagents, ended, start).map((row) => (
          <li key={row.key} className={`sa-row is-${row.state}`}>
            <span className="sa-row-state">
              {row.state === 'running' ? (
                <LoaderCircle size={12} className="th-spin" aria-label={row.stateText} />
              ) : row.state === 'done' ? (
                <Check size={12} aria-label={row.stateText} />
              ) : (
                <CircleX size={12} aria-label={row.stateText} />
              )}
            </span>
            <span className="sa-row-name">{row.name}</span>
            <span className="sa-row-action" title={row.action}>
              {row.action}
            </span>
            {row.model && <span className="sa-row-model">{row.model}</span>}
          </li>
        ))}
      </ul>
      {more && <p className="th-muted">{more}</p>}
    </>
  );
}

export function ToolCard({
  block,
  initiallyOpen,
  ended = false,
  subagentStart = 0,
  onOpenChanges,
}: {
  block: ToolBlock | ToolRun;
  initiallyOpen?: boolean;
  /** The turn ended, so a subagent still marked running shows as stopped. */
  ended?: boolean;
  /** How many subagents earlier spawn cards in the turn started, so the numbers run on. */
  subagentStart?: number;
  onOpenChanges: (path: string) => void;
}) {
  const id = useId();
  const [override, setOverride] = useState<boolean | null>(initiallyOpen ?? null);
  const [expanded, setExpanded] = useState<boolean | null>(null);
  if (block.kind === 'run') {
    const run = block;
    const failed =
      run.deniedRequests > 0 ||
      run.tools.some((tool) => tool.status !== 'ok' && tool.status !== 'running');
    const running = run.tools.some((tool) => tool.status === 'running');
    const open = failed || (expanded ?? override ?? false);
    const label = runLabel(run);
    const kinds = new Set(run.tools.map((tool) => tool.toolKind));
    const Icon = kinds.size > 1 ? FileSearch : toolIcons[run.tools[0].toolKind];
    const count = label === 'Ran commands' ? `${run.tools.length} ` : '';
    return (
      <div className="th-run">
        <button
          type="button"
          data-tool-run=""
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-label={failed ? label : `${label}. ${open ? 'Hide' : 'Show'} ${count}tool calls`}
          aria-disabled={failed || undefined}
          onClick={() => !failed && setExpanded(!open)}
        >
          <Icon size={14} aria-hidden="true" />
          <span className="th-card-title" title={label}>
            {label}
          </span>
          {running && <StatusMark status="running" />}
          {failed ? (
            <CircleX size={14} className="th-tool-status" aria-hidden="true" />
          ) : (
            <ChevronRight size={13} className="th-chevron" aria-hidden="true" />
          )}
        </button>
        {open && (
          <div id={id} className="th-run-list">
            {run.items.map((item) =>
              item.kind === 'tool' ? (
                <ToolCard
                  key={item.id}
                  block={item}
                  initiallyOpen={expanded === null && item.id === run.id && override === true}
                  onOpenChanges={onOpenChanges}
                />
              ) : (
                <Decision key={item.id} block={item} />
              ),
            )}
          </div>
        )}
      </div>
    );
  }
  const Icon = toolIcons[block.toolKind];
  const badge = block.subagents ? spawnCardBadge(block.subagents, ended, subagentStart) : null;
  // A spawn card stays open while its subagents run, so their latest actions are in view.
  const open = override ?? (badge?.tone === 'running' && !ended);
  const title = projectRelative(block.title);
  return (
    <div className={`th-tool is-${block.status}`}>
      <button type="button" aria-expanded={open} onClick={() => setOverride(!open)}>
        <Icon size={14} aria-hidden="true" />
        <span className="th-card-title" title={title}>
          {title}
        </span>
        {badge && <SubagentBadge badge={badge} />}
        <StatusMark status={block.status} />
        {deniedPermissions(block) > 0 && <span className="th-tool-status">Permission denied</span>}
        <ChevronRight size={13} className="th-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div className="th-tool-body">
          <SubagentList block={block} ended={ended} start={subagentStart} />
          {(block.toolKind === 'command' ||
            title !== block.title ||
            (!block.output && !block.summary && !block.diff && !badge)) && (
            <pre>{commandText(block)}</pre>
          )}
          {block.decisions?.map((ask) => (
            <Decision key={ask.id} block={ask} toolKind={block.toolKind} />
          ))}
          {block.diff?.patch && <MiniDiff patch={block.diff.patch} />}
          {block.diff && (
            <div className="th-tool-foot">
              <span>
                {block.diff.path} <span className="is-add">+{block.diff.additions}</span>{' '}
                <span className="is-del">-{block.diff.deletions}</span>
              </span>
              <button type="button" onClick={() => onOpenChanges(block.diff?.path ?? '')}>
                Open in Changes
              </button>
            </div>
          )}
          {block.summary && <p>{block.summary}</p>}
          {block.output && <pre>{block.output}</pre>}
          {block.truncated && <p className="th-muted">Output was cut at the provider limit.</p>}
        </div>
      )}
    </div>
  );
}

export function PermissionCard({
  block,
  ended,
  onResolve,
}: {
  block: PermissionBlock;
  ended: boolean;
  onResolve: (requestId: string, choice: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (block.choice !== null && block.choice !== 'cancelled') return <Decision block={block} />;
  async function choose(choice: string) {
    setBusy(choice);
    setError(null);
    try {
      await onResolve(block.requestId, choice);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The answer was not accepted.');
    } finally {
      setBusy(null);
    }
  }
  // What a project's own files may do is an open choice, so no answer stands out.
  const files = block.requestId.endsWith(':files');
  // An ask the turn ended on has nothing left to decide, so it folds to its question. The
  // controller records it as cancelled when the turn ends: nothing answered it, so nothing ran.
  const lapsed = (block.choice === null && ended) || block.choice === 'cancelled';
  return (
    <section
      className={`th-card th-permission${block.choice !== null || ended ? ' is-resolved' : ''}`}
      aria-label="Permission request"
    >
      <div className="th-permission-head">
        <ShieldQuestion size={15} aria-hidden="true" />
        <p>{block.question}</p>
      </div>
      {!lapsed && <Detail block={block} />}
      {block.reason && !lapsed && <p className="th-muted">{block.reason}</p>}
      {lapsed ? (
        <p className="th-muted">Not run. The turn ended before an answer.</p>
      ) : (
        <div className="th-permission-options">
          {block.options.map((option) => (
            <button
              key={option.id}
              type="button"
              className={`th-option${files && option.kind === 'allow-once' ? '' : ` is-${option.kind}`}`}
              disabled={busy !== null}
              onClick={() => void choose(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
      {error && (
        <p className="th-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

export function FailureLine({ failure }: { failure: ChatFailure }) {
  const resets = failure.resetsAt ? Date.parse(failure.resetsAt) - Date.now() : null;
  const facts = [
    failure.method && `Method ${failure.method}`,
    failure.code !== null && `Code ${failure.code}`,
    `Stage ${failure.stage}`,
  ].filter(Boolean);
  return (
    <div className="th-failure" role="alert">
      <TriangleAlert size={15} aria-hidden="true" />
      <div>
        <p className="th-failure-message">{failure.message}</p>
        {resets !== null && resets > 0 && (
          <p className="th-muted">Resets in {formatSpan(resets)}.</p>
        )}
        <p>{failure.nextAction}</p>
        <details>
          <summary>Provider details</summary>
          {failure.providerMessage && <pre>{failure.providerMessage}</pre>}
          <p className="th-muted">{facts.join(' · ')}</p>
          {failure.detail && <pre className="th-failure-detail">{failure.detail}</pre>}
        </details>
      </div>
    </div>
  );
}

const runFailure = (failure: unknown) =>
  failure instanceof Error ? failure.message : 'The message was not run again.';

/**
 * Retry on a failed or stopped turn, Regenerate on the last turn. The menu starts on the thread's
 * current model, or on the orchestrator's own on an orchestrator turn, and the run uses whatever
 * it shows.
 */
export function RerunControl({
  label,
  catalog,
  current,
  onRun,
}: {
  label: 'Retry' | 'Regenerate';
  catalog: ChatCatalogRead | null;
  current: ChatModelSelection | null;
  onRun: (selection: ChatModelSelection | null) => Promise<void>;
}) {
  const [picked, setPicked] = useState<ChatModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selection = picked ?? current;
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await onRun(selection);
    } catch (failure) {
      setError(runFailure(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="th-rerun">
      <button
        type="button"
        className="th-pill th-outline"
        disabled={busy}
        onClick={() => void run()}
      >
        {label}
      </button>
      <ModelPicker
        catalog={catalog}
        selection={selection}
        currentFamily={null}
        running={false}
        nowMs={Date.now()}
        onOpen={() => {}}
        onSelect={setPicked}
        label={`Model for ${label}`}
      />
      {error && (
        <p className="th-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/**
 * A reply that stopped at its output limit. The line gives the counts and Continue asks for the
 * rest. The partial reply stays above it. `line` is null when the controller already wrote the
 * same line into the thread.
 */
export function OutputLimitControl({
  line,
  onContinue,
}: {
  line: string | null;
  onContinue: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run() {
    setBusy(true);
    setError(null);
    try {
      await onContinue();
    } catch (failure) {
      setError(runFailure(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="th-output-limit">
      {line && <p role="status">{line}</p>}
      <button
        type="button"
        className="th-pill th-outline"
        disabled={busy}
        onClick={() => void run()}
      >
        Continue
      </button>
      {error && (
        <p className="th-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The families a rejected message has not tried yet, in the order `tryWithChoices` gives. */
export function TryWith({
  choices,
  onRun,
  label = 'Try with',
  spent = 'Every connected provider has tried this message.',
}: {
  choices: readonly TryWithChoice[];
  onRun: (selection: ChatModelSelection) => Promise<void>;
  label?: string;
  /** Why the button is off once no connected family is left to try. */
  spent?: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(selection: ChatModelSelection) {
    setBusy(true);
    setError(null);
    try {
      await onRun(selection);
      setOpen(false);
    } catch (failure) {
      setError(runFailure(failure));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="th-try-with">
      <button
        type="button"
        className="th-pill th-outline"
        aria-expanded={open}
        disabled={choices.length === 0}
        title={choices.length === 0 ? spent : undefined}
        onClick={() => setOpen(!open)}
      >
        {label}
        <ChevronRight size={13} className="th-chevron" aria-hidden="true" />
      </button>
      {open && (
        <ul aria-label={label}>
          {choices.map((choice) => (
            <li key={choice.family}>
              <button
                type="button"
                className="th-try-option"
                disabled={busy}
                onClick={() => void run(choice.selection)}
              >
                <span>{familyName(choice.family)}</span>
                <span className="th-muted">{choice.label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="th-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
