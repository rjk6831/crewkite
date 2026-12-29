import {
  completeSlash,
  type DesktopAttachInput,
  type DesktopFile,
  expandPrompt,
  findMentionTrigger,
  insertMention,
  parsePromptArgument,
  parseSlash,
  type SlashCommand,
} from '@crewkite/client';
import {
  CHAT_MESSAGE_TEXT_MAX,
  type ChatAttachment,
  type ChatCatalogRead,
  type ChatFamily,
  type ChatMention,
  type ChatModelSelection,
  type ChatThread,
  connectionRole,
  crewBuilders,
  type LocalSetup,
  usageStopLine,
  type WorkspaceState,
} from '@crewkite/contracts';
import { ArrowUp, Paperclip, Square } from 'lucide-react';
import {
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { familyName } from '../components.tsx';
import { ContextGauge } from '../context-gauge.tsx';
import { lastSeen, observeOpenConnection } from '../local-setup-flow.ts';
import { provide } from '../palette/actions.ts';
import { useChatSize } from '../settings/chat-size.ts';
import { CHARGES_APPLY, catalogForRole, type KeptAccount } from '../settings/connection-view.ts';
import { firstAnswer, flightModes, preferredSelection } from '../settings/preferences.ts';
import { useCatalog } from '../settings/use-catalog.ts';
import { SetChip, useSetChip } from './account-set.tsx';
import { useCrewBilling } from './api-billing.tsx';
import { type ChipFile, chipOf, FileChips, keepThumbnail } from './attach.tsx';
import {
  compactThread,
  completeMention,
  importAttachment,
  readPrompts,
  type ThreadSource,
} from './commands.ts';
import { CompleteMenu, type MenuItem } from './composer-menu.tsx';
import { canSend, isMacPlatform, shortcutFor, unsentText } from './composer-rules.ts';
import type { DraftBillingControls } from './draft-billing.ts';
import { deliveryNote, deliveryOf } from './file-fit.ts';
import { InstructionChip } from './instruction-chip.tsx';
import { defaultSelection, findModel, ModelPicker } from './model-picker.tsx';
import { type NextMessageInput, nextMessage } from './next-message.ts';
import { NotesChip } from './project-notes.tsx';
import {
  ASK_NEEDS_TEXT,
  QUICK_QUESTION,
  type RoleAction,
  roleActions,
  useRoleRun,
} from './role-row.tsx';
import { clearsDraft, slashEffect } from './slash-actions.ts';
import { forecastLines, stopsNote, threadStops, useUsageForecast } from './usage-stops.tsx';

/**
 * A file in the composer. In a saved thread the controller stores it as soon as it is added, so
 * `file` is set. A new thread has no task yet, and its files wait as paths until the first send.
 */
export type ComposerFile = ChipFile & { path: string | null; file: ChatAttachment | null };

export type SendInput = {
  text: string;
  files: ComposerFile[];
  selection: ChatModelSelection | null;
};

/** What the thread view can ask of the composer. */
export type ComposerHandle = {
  focus: () => void;
  fill: (text: string) => void;
  /** Put text and files back, as after a stop clears the queue, unless the box already holds some. */
  restore: (text: string, files?: readonly ChatAttachment[]) => void;
};

const MAX_FILES = 32;
const FILES_ADDING = 'Wait for the files to finish adding, then send.';
const stored = (file: ChatAttachment): ComposerFile => ({ ...chipOf(file), path: null, file });
const local = (found: DesktopFile, busy: boolean): ComposerFile => ({
  key: `path:${found.path}`,
  name: found.name,
  bytes: found.bytes,
  mimeType: null,
  thumbnail: found.thumbnail,
  busy,
  path: found.path,
  file: null,
});
const failureText = (failure: unknown, fallback: string) =>
  failure instanceof Error ? failure.message : fallback;

// Unsent text survives switching threads for as long as the window stays open.
const drafts = new Map<string, string>();
/** Whether the box of a thread not started yet holds text the person has not sent. */
export const unsentNewThread = () => Boolean(drafts.get('new')?.trim());

// The empty thread must describe the same provider the composer will send to. A crew keeps
// its builder even when a different family moves ahead on allowance.
export function composerDefault(
  thread: ChatThread | null,
  catalog: ChatCatalogRead | null,
  startSelection?: ChatModelSelection | null,
) {
  return (
    thread?.crew?.members.find((member) => member.role === 'builder')?.selection ??
    startSelection ??
    preferredSelection(catalog) ??
    defaultSelection(catalog)
  );
}

export function Composer({
  ref,
  draftFiles,
  source,
  taskId,
  thread,
  kept = [],
  running,
  meter = null,
  currentFamily,
  blocked: unavailable,
  notice,
  onSend,
  onStop,
  onPick,
  onHandoff,
  onOpenCrew,
  onCatalog,
  localState,
  startSelection = null,
  lastMessage = null,
  onNewThread,
  onOpenSettings,
  onOpenChanges,
  draftBilling,
}: {
  ref?: Ref<ComposerHandle>;
  /** A hidden New thread keeps its files until the first send succeeds. */
  draftFiles?: { attached: boolean; pending: number };
  source: ThreadSource;
  taskId: string | null;
  thread: ChatThread | null;
  /** The accounts the thread has used and keeps. */
  kept?: readonly KeptAccount[];
  running: boolean;
  /**
   * What the meter counts for the next message: the stored turns, and the window a turn on a
   * family and model last reported. Null on a new thread.
   */
  meter?: {
    history: NextMessageInput['history'];
    windowFor: (family: ChatFamily, model: string) => number | null;
  } | null;
  currentFamily: ChatFamily | null;
  blocked: string | null;
  notice: string | null;
  onSend: (input: SendInput) => Promise<void>;
  onStop: () => Promise<void>;
  onPick: (selection: ChatModelSelection) => void | Promise<void>;
  onHandoff: (selection: ChatModelSelection) => Promise<void>;
  onOpenCrew: () => void;
  /** Each catalog the composer reads, so the thread can offer the same families. */
  onCatalog?: (catalog: ChatCatalogRead) => void;
  /** The saved Local setup, and a workspace read to get its current revision. */
  localState?: { setup: LocalSetup | null | undefined; refresh: () => Promise<WorkspaceState> };
  /** The model the first message went to, while the new thread's record is on its way. */
  startSelection?: ChatModelSelection | null;
  /** The newest message the person sent. Up in an empty box loads it back for editing. */
  lastMessage?: { text: string; files: readonly ChatAttachment[] } | null;
  /** The slash commands that move around the app. A view that cannot do one leaves it out. */
  onNewThread?: () => void;
  onOpenSettings?: () => void;
  /** Opens the inspector on the Changes tab. A new thread has no changes and leaves it out. */
  onOpenChanges?: () => void;
  /** A new thread's billing choices, the ones its Crew tab edits, so the crew pill can name them. */
  draftBilling?: DraftBillingControls;
}) {
  const { size } = useChatSize();
  const draftKey = taskId ?? 'new';
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '');
  const [files, setFiles] = useState<ComposerFile[]>([]);
  const [reading, setReading] = useState(0);
  const [dropping, setDropping] = useState(false);
  const [catalogRequest, setCatalogRequest] = useState(0);
  const { catalog: base, error: catalogError } = useCatalog(source, catalogRequest);
  const loadCatalog = useCallback(() => setCatalogRequest((count) => count + 1), []);
  const {
    read,
    set,
    summary: billed,
  } = useCrewBilling(source, thread, taskId === null, draftBilling);
  const setChip = useSetChip(source, thread, taskId, draftBilling?.accountSet, kept);
  const planner = thread && firstAnswer(thread, null);
  const role = planner ? 'orchestrator' : 'builder';
  const catalog = useMemo(
    () => catalogForRole(base, read, set, role, draftBilling?.choices),
    [base, read, set, role, draftBilling?.choices],
  );
  const [picking, setPicking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(0);
  const [found, setFound] = useState<{ query: string; items: ChatMention[] }>({
    query: '',
    items: [],
  });
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useImperativeHandle(ref, () => {
    const fill = (value: string) => {
      setText(value);
      drafts.set(draftKey, value);
      const element = field.current;
      element?.focus();
      // The caret goes to the end so the person can keep typing.
      requestAnimationFrame(() => element?.setSelectionRange(value.length, value.length));
    };
    return {
      focus: () => field.current?.focus(),
      fill,
      restore: (value, back = []) => {
        if (!text.trim()) fill(value);
        if (files.length === 0 && back.length > 0) setFiles(back.map(stored));
      },
    };
  });

  // The command palette reaches the slash commands through this one function.
  const paletteSlash = useRef(runSlash);
  paletteSlash.current = runSlash;
  useEffect(
    () => provide('slash', (name, argument) => void paletteSlash.current(name, argument, true)),
    [],
  );
  // The draft balances both sets against the first sign-ins' windows.
  const parentCatalog = taskId ? catalog : base;
  useEffect(() => {
    if (parentCatalog) onCatalog?.(parentCatalog);
  }, [parentCatalog, onCatalog]);
  const chosen = thread?.selection ?? composerDefault(thread, catalog, startSelection);
  // Keep the builder on the message. A queued send follows the crew in force when it starts.
  const next = planner ?? chosen;
  const { entry, model } = findModel(catalog, next);
  const unsupported =
    next?.family === 'openai' &&
    next.effort === 'persistent' &&
    !model?.efforts.includes('persistent');
  const unavailableNow = unavailable ?? (picking ? 'Saving the model choice.' : null);
  // An unfinished @ mention at the caret, or a slash command name at the start of the box.
  const trigger = taskId ? findMentionTrigger(text, caret) : null;
  const triggerQuery = trigger?.query;
  useEffect(() => {
    if (!taskId || triggerQuery === undefined) {
      setFound({ query: '', items: [] });
      return;
    }
    let live = true;
    completeMention(source, taskId, triggerQuery).then(
      (read) => {
        if (!live) return;
        setFound({ query: triggerQuery, items: read.mentions });
        setActive(0);
      },
      () => live && setFound({ query: triggerQuery, items: [] }),
    );
    return () => {
      live = false;
    };
  }, [source, taskId, triggerQuery]);
  // Results for an earlier query stay out of the list, so Enter never inserts a stale match.
  const mentions = trigger && found.query === trigger.query ? found.items : [];
  const slashMatches: SlashCommand[] = trigger ? [] : completeSlash(text);
  const menuItems: MenuItem[] =
    dismissed === text
      ? []
      : trigger
        ? mentions.map((item) => ({
            key: `${item.kind}:${item.path}`,
            label: item.kind === 'folder' ? `${item.path}/` : item.path,
            detail: item.kind === 'folder' ? 'folder' : null,
          }))
        : slashMatches.map((item) => ({
            key: item.name,
            label: `/${item.name}`,
            detail: item.summary,
          }));
  const menuOpen = menuItems.length > 0;
  const flight = flightModes.find(({ id }) => id === thread?.flightMode) ?? flightModes[0];
  // The crew button names what the Crew tab holds, the named builders included.
  const builders = thread?.crew ? crewBuilders(thread.crew).length : 0;
  // The pill names the thread's stops after its billing. While the box holds text, the next send's
  // forecast for the model and effort it goes to shows under the box as plain text, read again
  // when a turn ends, a stop changes or another model or effort is picked.
  const stops = threadStops(thread);
  const stopWords = stopsNote(stops);
  const forecast = useUsageForecast(
    source,
    taskId,
    false,
    text.trim() === ''
      ? null
      : JSON.stringify([thread?.activeTurnId ?? null, thread?.flightMode, stops, next]),
    planner ? null : chosen,
  );
  const forecastLine = (next && forecastLines(forecast, next.family)[0]) ?? null;
  const roles = useRoleRun({
    source,
    taskId,
    thread,
    catalogFor: (action) => catalogForRole(base, read, set, connectionRole(action) ?? 'thread'),
    currentFamily,
    running,
    blocked: unavailableNow,
    onOpenCatalog: loadCatalog,
    onNote: setNote,
    question: text.trim(),
    onAsked: () => {
      setText('');
      drafts.delete(draftKey);
    },
  });

  const blocked =
    unavailableNow ??
    (unsupported && !roles.ask
      ? 'This OpenAI account does not list Persistent for this model. Choose another model or switch accounts.'
      : null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the box resizes when its text or type size changes
  useEffect(() => {
    const element = field.current;
    if (!element) return;
    element.style.height = 'auto';
    element.style.height = `${Math.min(element.scrollHeight, 200)}px`;
  }, [text, size]);

  // Keep the saved model on screen until the controller accepts the change.
  async function select(next: ChatModelSelection) {
    if (picking) return;
    setPicking(true);
    try {
      await onPick(next);
    } finally {
      setPicking(false);
    }
  }
  const refreshLocal = localState?.refresh;
  const observeLocal = useCallback(() => {
    if (!refreshLocal) return;
    observeOpenConnection(async () => (await refreshLocal()).localSetup, source.command).then(
      (read) => read && loadCatalog(),
      () => {},
    );
  }, [refreshLocal, source.command, loadCatalog]);
  const saved = localState?.setup;
  const seen =
    saved && (!saved.connected || saved.observationStale)
      ? lastSeen(saved.observedAt, Date.now(), !!saved.connected)
      : null;
  const adding = reading > 0 || files.some((file) => file.busy);
  // The line Enter left while files were adding is wrong once they are in.
  useEffect(() => {
    if (!adding) setNote((current) => (current === FILES_ADDING ? null : current));
  }, [adding]);
  // The meter is about the next message for the selected model, so it moves with the model, the
  // draft and the attachments. Local reads its window from the loaded instance.
  const estimate =
    meter && next
      ? nextMessage({
          family: next.family,
          capacity:
            (next.family === 'local' ? saved?.contextTokens : null) ??
            meter.windowFor(next.family, next.model),
          history: meter.history,
          draft: text,
          fileBytes: files.reduce((sum, file) => sum + file.bytes, 0),
        })
      : null;
  const canAttach = !!source.attachFiles && !blocked;
  async function submit(event?: FormEvent) {
    event?.preventDefault();
    // A message sent while a turn runs waits in the thread and starts when the turn ends.
    const body = text.trim();
    const slash = files.length === 0 ? parseSlash(body) : null;
    if (slash) {
      void runSlash(slash.name, slash.argument);
      return;
    }
    // With the Quick question row open, Send and Enter send the box as the side question to the
    // provider picked there. It never goes to the thread as a message, so the crew does not start.
    if (roles.ask) {
      if (files.length > 0) {
        setNote(
          'A quick question takes text only. Remove the files, or close the row to send them.',
        );
        return;
      }
      if (body === '') {
        setNote(ASK_NEEDS_TEXT);
        return;
      }
      await roles.ask();
      return;
    }
    if (!canSend({ text: body, files: files.length, blocked, adding })) {
      // Send is disabled and says why in its title, which Enter never shows. A block already
      // shows below the box, and an empty box needs no word.
      if (adding && !blocked) setNote(FILES_ADDING);
      return;
    }
    const sent = { text: body, files };
    setText('');
    setFiles([]);
    if (draftFiles) draftFiles.attached = false;
    drafts.delete(draftKey);
    try {
      await onSend({ ...sent, selection: chosen });
      setNote(null);
    } catch (failure) {
      // Nothing is lost when a send fails. The text goes back into the draft as well as the box,
      // so it is there when the person opened another thread before the answer came.
      const back = unsentText(sent.text, drafts.get(draftKey) ?? '');
      drafts.set(draftKey, back);
      setText(back);
      if (draftFiles && sent.files.length) draftFiles.attached = true;
      setFiles((current) => [
        ...sent.files,
        ...current.filter(({ key }) => !sent.files.some((file) => file.key === key)),
      ]);
      setNote(failureText(failure, 'The message was not sent.'));
    }
  }
  function clearBox() {
    setText('');
    setCaret(0);
    drafts.delete(draftKey);
  }
  function fillBox(value: string) {
    setText(value);
    setCaret(value.length);
    drafts.set(draftKey, value);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(value.length, value.length);
    });
  }
  // A slash command moves around the app or fills the box. It never sends a message, and accept,
  // push and pull request stay behind their own confirmation in Changes. /i-compact is the one that
  // calls the controller, and it starts no turn.
  // The command palette runs the same function. It leaves the draft in the box, since the person
  // did not type the command into it.
  async function runSlash(
    name: Parameters<typeof slashEffect>[0],
    argument: string,
    keepDraft = false,
  ) {
    const { action, note: said } = slashEffect(name, {
      thread: taskId !== null,
      newThread: !!onNewThread,
      settings: !!onOpenSettings,
      crew: true,
      changes: !!onOpenChanges,
    });
    setNote(said);
    if (action === 'prompt') {
      try {
        const { prompts } = await readPrompts(source);
        const { name: wanted, values } = parsePromptArgument(argument);
        const found = prompts.find((prompt) => prompt.name === wanted);
        if (!found) {
          const names = prompts.map((prompt) => prompt.name).join(', ');
          setNote(
            prompts.length === 0
              ? 'No prompts are saved yet. Add one in Settings > Project > Context > Prompts.'
              : `${wanted ? `No saved prompt is named ${wanted}. ` : ''}Saved prompts: ${names}.`,
          );
          return;
        }
        const filled = expandPrompt(found.body, values);
        fillBox(filled.text);
        setNote(filled.missing.length > 0 ? `Fill in ${filled.missing.join(', ')}.` : null);
      } catch (failure) {
        setNote(failureText(failure, 'The saved prompts could not be read.'));
      }
      return;
    }
    if (action === 'ask') {
      if (clearsDraft(action, keepDraft)) clearBox();
      if (argument) fillBox(argument);
      const why = roles.why('ask');
      if (why) setNote(why);
      else if (roles.role !== 'ask') roles.toggle('ask');
      return;
    }
    // The thread shows the line the controller writes, so a success needs no note of its own.
    if (action === 'compact') {
      if (clearsDraft(action, keepDraft)) clearBox();
      try {
        if (taskId) await compactThread(source, taskId);
      } catch (failure) {
        setNote(failureText(failure, 'The thread was not compacted.'));
      }
      return;
    }
    // A command the view cannot run, and /help, leave the box as it is.
    if (action === 'none') return;
    if (clearsDraft(action, keepDraft)) clearBox();
    if (action === 'new-thread') onNewThread?.();
    else if (action === 'open-settings') onOpenSettings?.();
    else if (action === 'open-crew') onOpenCrew();
    else if (action === 'open-changes') onOpenChanges?.();
    else if (action === 'pick-model')
      bar.current?.querySelector<HTMLButtonElement>('.th-picker > button')?.click();
  }
  function pick(index: number) {
    if (trigger) {
      const chosenMention = mentions[index];
      if (!chosenMention) return;
      const next = insertMention(text, trigger, chosenMention);
      setText(next.text);
      drafts.set(draftKey, next.text);
      setCaret(next.caret);
      requestAnimationFrame(() => {
        field.current?.focus();
        field.current?.setSelectionRange(next.caret, next.caret);
      });
      return;
    }
    const command = slashMatches[index];
    if (!command) return;
    if (command.argument) fillBox(`/${command.name} `);
    else void runSlash(command.name, '');
  }
  // A saved thread stores each file right away, one at a time, since the desktop sends one
  // command at a time. The controller reads the type from the bytes, and the chip shows it.
  async function add(found: readonly DesktopFile[]) {
    const known = new Set(files.map((file) => file.path));
    const fresh = found
      .filter((item) => !known.has(item.path))
      .slice(0, Math.max(0, MAX_FILES - files.length))
      .map((item) => local(item, taskId !== null));
    if (found.length > 0 && fresh.length === 0 && files.length >= MAX_FILES)
      setNote('A message holds up to 32 files.');
    setFiles((current) => [...current, ...fresh]);
    if (draftFiles && fresh.length) draftFiles.attached = true;
    if (!taskId) return;
    for (const item of fresh) {
      try {
        const file = await importAttachment(source, taskId, item.path ?? '');
        keepThumbnail(file.id, item.thumbnail);
        setFiles((current) =>
          current.some((other) => other.file?.id === file.id)
            ? current.filter((other) => other.key !== item.key)
            : current.map((other) =>
                other.key === item.key
                  ? { ...other, key: file.id, file, mimeType: file.mimeType, busy: false }
                  : other,
              ),
        );
      } catch (failure) {
        setFiles((current) => current.filter((other) => other.key !== item.key));
        setNote(failureText(failure, 'The file was not added.'));
      }
    }
  }
  async function attach(input: DesktopAttachInput) {
    const find = source.attachFiles;
    if (!find) return;
    // A drop can still be reading when Captain covers the composer.
    if (draftFiles) draftFiles.pending++;
    setReading((count) => count + 1);
    try {
      await add(await find(input));
    } catch (failure) {
      setNote(failureText(failure, 'The files could not be read.'));
    } finally {
      if (draftFiles) draftFiles.pending--;
      setReading((count) => count - 1);
    }
  }
  const hasFiles = (event: DragEvent) => event.dataTransfer.types.includes('Files');
  function onDrop(event: DragEvent<HTMLFormElement>) {
    setDropping(false);
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (!canAttach) return;
    attach({ from: 'drop', files: [...event.dataTransfer.files] });
  }
  // A pasted file goes in as a chip. Pasted text goes in the box as usual, unless the box would
  // pass what one message holds; then main saves the clipboard text as a file chip.
  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pasted = [...event.clipboardData.files];
    if (pasted.length === 0 && canAttach) {
      const area = event.currentTarget;
      const kept = area.value.length - (area.selectionEnd - area.selectionStart);
      const text = event.clipboardData.getData('text/plain');
      if (kept + text.length > CHAT_MESSAGE_TEXT_MAX) {
        event.preventDefault();
        setNote(
          `The pasted text is over ${CHAT_MESSAGE_TEXT_MAX.toLocaleString('en-US')} characters, so it goes in as a file.`,
        );
        attach({ from: 'paste-text', length: text.length });
      }
      return;
    }
    if (pasted.length === 0 || !canAttach) return;
    event.preventDefault();
    attach({ from: 'paste', files: pasted });
  }
  // Only what the selected family's client reported. A client that reported nothing gets no line.
  const delivery = (file: ChipFile) => {
    const how = entry && file.mimeType ? deliveryOf(entry, file.mimeType) : null;
    return how && entry && file.mimeType
      ? deliveryNote(familyName(entry.family), how, file.mimeType)
      : null;
  };
  const typeNote = (file: ChipFile) =>
    (delivery(file)?.warn ? delivery(file)?.title : null) ?? null;
  const typeHover = (file: ChipFile) => delivery(file)?.title ?? null;
  function stopRunning() {
    onStop().catch((failure: unknown) =>
      setNote(failure instanceof Error ? failure.message : 'The turn could not be stopped.'),
    );
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const field = event.currentTarget;
    if (menuOpen && !event.nativeEvent.isComposing) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActive((active + step + menuItems.length) % menuItems.length);
        return;
      }
      if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
        event.preventDefault();
        pick(Math.min(active, menuItems.length - 1));
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(text);
        return;
      }
    }
    const action = shortcutFor(event.nativeEvent, {
      mac: isMacPlatform(),
      composerFocused: true,
      composerEmpty: text === '' && files.length === 0,
      running,
      selecting:
        field.selectionStart !== field.selectionEnd ||
        (window.getSelection()?.toString().length ?? 0) > 0,
      dialogOpen: false,
    });
    if (action === 'stop-turn') {
      event.preventDefault();
      stopRunning();
      return;
    }
    if (action === 'edit-last' && lastMessage) {
      event.preventDefault();
      setText(lastMessage.text);
      drafts.set(draftKey, lastMessage.text);
      setFiles(lastMessage.files.map(stored));
      requestAnimationFrame(() =>
        field.setSelectionRange(lastMessage.text.length, lastMessage.text.length),
      );
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  }

  return (
    <div className="th-composer-wrap">
      <form
        className={dropping ? 'th-composer is-dropping' : 'th-composer'}
        onSubmit={(event) => void submit(event)}
        onDragOver={(event) => {
          if (!hasFiles(event) || !canAttach) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'copy';
          setDropping(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
        }}
        onDrop={onDrop}
      >
        <FileChips
          files={files}
          taskId={taskId ?? undefined}
          note={typeNote}
          hover={typeHover}
          onRemove={(key) => {
            const kept = files.filter((file) => file.key !== key);
            setFiles(kept);
            if (draftFiles) draftFiles.attached = kept.length > 0;
            field.current?.focus();
          }}
        />
        {taskId && (
          <div className="th-chip-row">
            <InstructionChip source={source} taskId={taskId} refreshKey={running} />
            <NotesChip refreshKey={running} />
          </div>
        )}
        {menuOpen && (
          <CompleteMenu
            id="th-complete"
            label={trigger ? 'Files and folders' : 'Slash commands'}
            items={menuItems}
            active={Math.min(active, menuItems.length - 1)}
            onPick={pick}
          />
        )}
        {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: the box is a combobox only while its list is open */}
        <textarea
          ref={field}
          role={menuOpen ? 'combobox' : undefined}
          aria-expanded={menuOpen ? true : undefined}
          aria-controls={menuOpen ? 'th-complete' : undefined}
          aria-activedescendant={
            menuOpen ? `th-complete-${Math.min(active, menuItems.length - 1)}` : undefined
          }
          rows={1}
          value={text}
          placeholder="Ask about this project or describe a change"
          aria-label="Message"
          aria-describedby={forecastLine ? 'th-forecast' : undefined}
          onChange={(event) => {
            setText(event.target.value);
            setCaret(event.target.selectionStart);
            setActive(0);
            drafts.set(draftKey, event.target.value);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
        />
        {taskId && (
          <div className="th-roles">
            {(Object.keys(roleActions) as RoleAction[]).map((action) => {
              const why = roles.why(action);
              return (
                <button
                  key={action}
                  type="button"
                  className="th-pill"
                  aria-expanded={roles.role === action}
                  aria-controls={roles.role === action ? 'th-role-row' : undefined}
                  disabled={why !== null}
                  title={why ?? undefined}
                  onClick={() => roles.toggle(action)}
                >
                  {roleActions[action].label}
                </button>
              );
            })}
            <button
              type="button"
              className="th-pill"
              aria-expanded={roles.role === 'ask'}
              aria-controls={roles.role === 'ask' ? 'th-role-row' : undefined}
              disabled={roles.why('ask') !== null}
              title={
                roles.why('ask') ??
                'Ask one provider a side question. The answer posts beside the thread and changes nothing.'
              }
              onClick={() => roles.toggle('ask')}
            >
              {QUICK_QUESTION}
            </button>
          </div>
        )}
        {roles.row}
        <div className="th-composer-bar" ref={bar}>
          <button
            type="button"
            className="th-icon"
            aria-label="Attach files"
            title={source.attachFiles ? 'Attach files' : 'Files attach in the desktop app'}
            disabled={!canAttach}
            onClick={() => attach({ from: 'picker' })}
          >
            <Paperclip size={16} aria-hidden="true" />
          </button>
          {planner ? (
            <div className="th-picker">
              <button
                type="button"
                className="th-pill"
                onClick={(event) => {
                  event.currentTarget.focus();
                  event.currentTarget.dataset.focusOrchestrator = '';
                  onOpenCrew();
                }}
                onBlur={(event) => {
                  delete event.currentTarget.dataset.focusOrchestrator;
                }}
                title={`Change this thread's orchestrator in Crew. Now ${familyName(planner.family)} · ${planner.model}.`}
              >
                <span className={`th-dot family-${planner.family}`} aria-hidden="true" />
                Crew · orchestrator {model?.label ?? planner.model}
              </button>
            </div>
          ) : (
            <ModelPicker
              catalog={catalog}
              selection={chosen}
              currentFamily={currentFamily}
              handoffMode={thread?.handoffMode}
              running={running}
              nowMs={Date.now()}
              onOpen={loadCatalog}
              localSeen={seen}
              onObserve={refreshLocal ? observeLocal : undefined}
              label={thread?.crew ? 'Builder for this thread' : undefined}
              disabled={picking}
              onSelect={select}
              onHandoff={(next) =>
                onHandoff(next).catch((failure: unknown) =>
                  setNote(failure instanceof Error ? failure.message : 'The thread was not moved.'),
                )
              }
            />
          )}
          {thread && (
            <button
              type="button"
              className="th-pill th-flight"
              data-mode={flight.id}
              title={`${flight.title}${billed ? ` ${billed}.` : ''}${stops.map((stop) => ` ${usageStopLine(stop)}`).join('')} Open Crew to change it.`}
              onClick={onOpenCrew}
            >
              {thread.crew
                ? `${flight.label} · ${thread.crew.name}${builders > 1 ? ` · ${builders} builders` : ''}`
                : flight.label}
              {billed && (
                <>
                  <span className="th-flight-billing">· {billed}</span>
                  <span className="th-sr">. {CHARGES_APPLY}</span>
                </>
              )}
              {stopWords && <span className="th-flight-stops">· {stopWords}</span>}
            </button>
          )}
          {setChip.shown && (
            <SetChip
              value={setChip.value}
              hand={setChip.hand}
              disabled={running || (draftBilling?.disabled ?? false)}
              fixed={setChip.fixed}
              onChoose={(set) =>
                void setChip
                  .choose(set)
                  .catch((failure: unknown) =>
                    setNote(
                      failure instanceof Error ? failure.message : 'The set was not changed.',
                    ),
                  )
              }
            />
          )}
          <div className="th-bar-end">
            {estimate && (
              <ContextGauge
                usedTokens={estimate.tokens}
                capacityTokens={estimate.capacity}
                measurement="current"
                updating={running}
                size={22}
                label="Next message"
                tone={estimate.tone}
                folding={estimate.folds}
                detail={{
                  status: `For ${next?.model ?? 'the selected model'}`,
                  rows: [
                    [
                      'This message',
                      `about ${estimate.tokens.toLocaleString()} of ${estimate.capacity.toLocaleString()} tokens`,
                    ],
                    ['Thread history stored', `${estimate.storedTokens.toLocaleString()} tokens`],
                  ],
                  lines: [
                    estimate.olderTurns,
                    ...(estimate.folds
                      ? ['Older turns will be summarized before this message.']
                      : []),
                  ],
                }}
              />
            )}
            {running && (
              <button
                type="button"
                className="th-send is-stop"
                aria-label="Stop"
                title="Stop"
                onClick={stopRunning}
              >
                <Square size={13} fill="currentColor" aria-hidden="true" />
              </button>
            )}
            <button
              type="submit"
              className="th-send"
              aria-label="Send"
              title={
                blocked ??
                (adding ? 'Wait for the files' : running ? 'Send when this turn ends' : 'Send')
              }
              disabled={!canSend({ text, files: files.length, blocked, adding })}
            >
              <ArrowUp size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </form>
      {forecastLine && (
        <p id="th-forecast" className="th-note">
          {forecastLine}
        </p>
      )}
      {(blocked ?? notice ?? note ?? catalogError) && (
        <p className="th-note th-note-lines" role="status">
          {blocked ?? notice ?? note ?? catalogError}
        </p>
      )}
    </div>
  );
}
