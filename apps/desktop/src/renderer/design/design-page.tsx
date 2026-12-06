import type { DesktopSource } from '@crewkite/client';
import {
  canonicalJson,
  type DesignScanValue,
  type DesignSystem,
  type DesignSystemRead,
  DesignSystemRecordSchema,
  type ModeSelection,
  type TaskSummary,
  type TokenGroup,
} from '@crewkite/contracts';
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  ChevronRight,
  ListChecks,
  Search,
  Undo2,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Select } from '../select.tsx';
import {
  type DesignRead,
  readDesignSystem,
  saveDesignSystem,
  setDesignDelivery,
  type ThreadSource,
} from '../thread/commands.ts';
import { unsentNewThread } from '../thread/composer.tsx';
import type { SheetRequest } from './context.ts';
import { type BandNote, DesignBand, useProjectFindings, useProjectScan } from './design-band.tsx';
import { CategoryEditor, type Editing, useMedia } from './editors.tsx';
import { fixMessage, RULE_GROUP } from './findings.ts';
import { FindingsLedger } from './ledger-tab.tsx';
import {
  CATEGORIES,
  type Category,
  categoryLabel,
  type DiffLine,
  diffLines,
  draftKey,
  type EditModel,
  EMPTY_SYSTEM,
  fromModel,
  itemIds,
  type Problem,
  revertLine,
  type TokenDraft,
  toModel,
} from './model.ts';
import { PreviewTab } from './preview-tab.tsx';
import { ProjectViews, useDesignScreenshots } from './project-views.tsx';
import { drawSheet, type TierFilter } from './sheet.ts';
import { plainProblem } from './start.ts';
import { notMapped, type Started, StartPanel } from './start-panel.tsx';
import { TokensSheet } from './tokens-sheet.tsx';
import { TransferDialog } from './transfer-dialog.tsx';
import '../thread/subagents.css';
import './design.css';

const DEFAULT_PATH = 'design-system.json';
// Below this width the editor's rail turns into a Select and its diff into a panel behind a button.
const NARROW = '(max-width: 1199px)';

/**
 * The version the edits started from, and when it was saved. Version 0 is a project with nothing
 * saved yet. The page shows this one, so a version saved elsewhere changes it only when the person
 * picks it.
 */
type Base = { version: number; system: DesignSystem; key: string; updatedAt: string | null };
type Confirm = { text: string; action: string; run: () => void; cancel?: string };
/** What the review was opened against, so a file that moves before Save is caught. */
type Basis = {
  version: number;
  disk: DesignSystem | null;
  diskKey: string | null;
  file: DesignSystemRead['file'];
};
type Tab = 'tokens' | 'findings' | 'preview';

const keyOf = (system: DesignSystem) => canonicalJson(system);
const PLURAL: Record<Category, string> = {
  color: 'colors',
  type: 'type tokens',
  spacing: 'spacing steps',
  radius: 'radius tokens',
  shadow: 'shadows',
  motion: 'motion tokens',
  components: 'components',
  rules: 'rules',
};
// An import adds every token at once. Past this many in a category, the added lines fold into one
// count that opens on a click.
const FOLD_ADDED = 3;
const isColor = (value: string) => typeof CSS !== 'undefined' && CSS.supports('color', value);
const needFixing = (count: number) =>
  `${count} ${count === 1 ? 'value needs' : 'values need'} fixing`;
const TABS: readonly { id: Tab; label: string }[] = [
  { id: 'tokens', label: 'Tokens' },
  { id: 'findings', label: 'Findings' },
  { id: 'preview', label: 'Preview' },
];

const addedBanner = (add: NonNullable<SheetRequest['add']>) =>
  `Draft adds ${add.value} from ${add.file}:${add.line} as a new token. Name it, then review and save. Nothing is saved yet.`;

/** The token a finding's value becomes. Its name is left for the person. */
function addedToken(add: NonNullable<SheetRequest['add']>): TokenDraft {
  const type =
    add.group === 'color'
      ? 'color'
      : add.group === 'type'
        ? 'fontFamily'
        : add.group === 'shadow'
          ? 'shadow'
          : 'dimension';
  return { key: draftKey(), name: '', type, value: add.value, description: '' };
}

/**
 * A project's design system as a page of its own, one project at a time. The band says where the
 * system lives and how the project holds it; the tabs show it. Edits stay in this page until the
 * person confirms the review, and before each review the file and the record are read again, so an
 * edit on disk or a version saved elsewhere surfaces as a banner with its choices. Leaving with
 * unsaved changes asks first, whichever way the person leaves.
 */
export function DesignPage({
  source,
  projects,
  request,
  onProject,
  onSaved,
  registerGuard,
  thread,
  onFixInThread,
  onOpenThread,
  onClose,
}: {
  source: ThreadSource & Pick<DesktopSource, 'saveDesignExport' | 'captureDesignScreenshots'>;
  projects: readonly { id: string; name: string }[];
  request: SheetRequest;
  /** Another project was picked. The app opens the page again on it. */
  onProject: (projectId: string) => void;
  onSaved: () => void;
  /** The app's own navigation asks the page before it leaves. */
  registerGuard: (guard: ((go: () => void) => void) | null) => void;
  /**
   * A thread's title and state where the rail has loaded it, so Refuse counts only threads it would
   * hold and the Findings tab can name them.
   */
  thread: (taskId: string) => Pick<TaskSummary, 'title' | 'state'> | null;
  /** Starts a new thread in the project with this first message in the box. */
  onFixInThread: (message: string) => void;
  onOpenThread: (taskId: string) => void;
  onClose: () => void;
}) {
  const ids = useId();
  const page = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const filterField = useRef<HTMLInputElement>(null);
  const sheetFilter = useRef<HTMLInputElement>(null);
  const backToSheet = useRef<HTMLButtonElement>(null);
  // The token that opened the editor, so Back to the sheet lands on it again.
  const sheetReturn = useRef<string | null>(null);
  const confirmCancel = useRef<HTMLButtonElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const focusAfter = useRef<string | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const narrow = useMedia(NARROW);
  const { projectId } = request;
  const projectName = projects.find(({ id }) => id === projectId)?.name ?? 'Project';

  const [read, setRead] = useState<DesignRead | null>(null);
  const preview = read?.preview ?? null;
  const previewShots = useDesignScreenshots(source.captureDesignScreenshots, projectId, preview);
  const [failure, setFailure] = useState<string | null>(null);
  const [base, setBase] = useState<Base | null>(null);
  const [model, setModel] = useState<EditModel | null>(null);
  const [banner, setBanner] = useState<{ text: string; skipped: number | null } | null>(null);
  const [path, setPath] = useState(DEFAULT_PATH);
  const [tab, setTab] = useState<Tab>('tokens');
  // The Tokens tab shows the sheet; the editor opens from a token, from Add token or from a
  // finding drafted as a token.
  const [view, setView] = useState<'sheet' | 'edit'>(request.add ? 'edit' : 'sheet');
  // The modes the sheet draws in. The page holds them so every tab shows the same combination.
  const [selection, setSelection] = useState<ModeSelection>({});
  // The sheet's filters live here too, so a trip to the editor and back keeps them.
  const [sheetTier, setSheetTier] = useState<TierFilter>('all');
  const [sheetText, setSheetText] = useState('');
  const [category, setCategory] = useState<Category>(request.add?.group ?? 'color');
  const [editing, setEditing] = useState<Editing | null>(null);
  const [ack, setAck] = useState<string | null>(null);
  const [panel, setPanel] = useState<'editor' | 'review' | 'changes'>('editor');
  const [basis, setBasis] = useState<Basis | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [filter, setFilter] = useState('');
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [transfer, setTransfer] = useState(false);
  const transferButton = useRef<HTMLButtonElement>(null);
  // However the dialog closes, focus goes back to the button that opened it, and then anything
  // that follows, such as asking before a draft is replaced, starts from there.
  const closeTransfer = (then?: () => void) => {
    setTransfer(false);
    requestAnimationFrame(() => {
      transferButton.current?.focus();
      then?.();
    });
  };
  const [delivering, setDelivering] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [changes, setChanges] = useState(0);
  const [bandNote, setBandNote] = useState<BandNote | null>(null);
  const [said, setSaid] = useState({ count: 0, text: '' });
  const say = useCallback(
    (text: string) => setSaid((previous) => ({ count: previous.count + 1, text })),
    [],
  );

  // The page opens with focus on its title, and so does a switch of project, which opens it afresh.
  useEffect(() => {
    title.current?.focus();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the page loads once for the request it opened with
  useEffect(() => {
    let live = true;
    readDesignSystem(source, projectId).then(
      (next) => {
        if (!live) return;
        setRead(next);
        if (!next.record) {
          setBase({ version: 0, system: EMPTY_SYSTEM, key: keyOf(EMPTY_SYSTEM), updatedAt: null });
          return;
        }
        if (!next.system) {
          setFailure('The saved version could not be read. Open the page again to retry.');
          return;
        }
        setBase({
          version: next.record.version,
          system: next.system,
          key: keyOf(next.system),
          updatedAt: next.record.updatedAt,
        });
        setPath(next.record.path);
        const loaded = toModel(next.system);
        if (request.add) {
          const token = addedToken(request.add);
          loaded.tokens[request.add.group].push(token);
          // Escape puts the drafted token back as it came, so the found value is never lost.
          setEditing({ key: token.key, snapshot: token });
          setBanner({ text: addedBanner(request.add), skipped: null });
        }
        setModel(loaded);
      },
      (error: unknown) =>
        live &&
        setFailure(error instanceof Error ? error.message : 'The design system could not be read.'),
    );
    return () => {
      live = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const next = await readDesignSystem(source, projectId);
    setRead(next);
    return next;
  }, [source, projectId]);
  // Another window, the command line or a hand edit can change the file or the record while the
  // page is open. Coming back to the window reads both again.
  useEffect(() => {
    const again = () => {
      if (document.visibilityState === 'visible') void refresh().catch(() => {});
    };
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [refresh]);

  const record = read?.record ?? null;
  const scan = useProjectScan(source, projectId, record?.versionHash ?? null);
  const projectFindings = useProjectFindings(
    source,
    projectId,
    `${record?.versionHash}:${record?.enforcement}:${changes}`,
  );

  const parsed = useMemo(() => (model ? fromModel(model, isColor) : null), [model]);
  const lines = useMemo(
    () => (parsed && base ? [...diffLines(base.system, parsed.system), ...parsed.unfinished] : []),
    [parsed, base],
  );
  const problems = parsed?.problems ?? [];
  const byKey = useMemo(() => {
    const map = new Map<string, Problem[]>();
    for (const problem of problems)
      map.set(problem.key, [...(map.get(problem.key) ?? []), problem]);
    return map;
  }, [problems]);
  const usage = scan.scan?.result.usage ?? null;
  // The editor redraws on every keystroke, so the sheet is drawn only while it shows.
  const sheet = useMemo(
    () =>
      tab === 'tokens' && view === 'sheet' && model && base
        ? drawSheet(parsed?.system ?? base.system, base.system, selection, usage)
        : null,
    [tab, view, model, base, parsed, selection, usage],
  );
  const tokenProblems = problems.filter(
    (problem) => problem.category !== 'components' && problem.category !== 'rules',
  ).length;
  const sheetNote = !sheet
    ? null
    : sheet.saved
      ? base && base.version > 0
        ? `The draft has a value to fix first. The sheet shows version ${base.version}.`
        : 'The draft has a value to fix first.'
      : tokenProblems > 0
        ? `${needFixing(tokenProblems)}. Until then those rows show their saved values, and new rows are left out.`
        : null;
  const diskKey = read?.file === 'changed' && read.system ? keyOf(read.system) : null;
  const stale = record && base && record.version > base.version ? record : null;
  const conflict =
    !stale && diskKey !== null && base !== null && diskKey !== base.key && diskKey !== ack;
  const unsaved = lines.length > 0 || problems.length > 0;
  const pathProblem =
    record || DesignSystemRecordSchema.shape.path.safeParse(path.trim()).success
      ? null
      : 'Use a path inside the project, such as design-system.json.';
  const canReview =
    model !== null &&
    base !== null &&
    !busy &&
    !stale &&
    !conflict &&
    problems.length === 0 &&
    !pathProblem &&
    read?.file !== 'invalid' &&
    (lines.length > 0 || read?.file === 'missing' || read?.file === 'changed');

  // Focus moves to a row once the render that shows it is on screen.
  useEffect(() => {
    const key = focusAfter.current;
    if (!key) return;
    const row = page.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(key)}"]`);
    if (!row) return;
    focusAfter.current = null;
    row.focus();
    row.scrollIntoView?.({ block: 'nearest' });
  });
  const focusRow = useCallback((key: string) => {
    focusAfter.current = key;
  }, []);
  useEffect(() => {
    if (confirm) confirmCancel.current?.focus();
  }, [confirm]);
  useEffect(() => {
    if (panel === 'review') reviewHeading.current?.focus();
  }, [panel]);

  const ask = (next: Confirm) => {
    returnTo.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirm(next);
  };
  const dismiss = () => {
    setConfirm(null);
    const target = returnTo.current;
    returnTo.current = null;
    requestAnimationFrame(() => target?.isConnected && target.focus());
  };
  const guarded = (text: string, action: string, run: () => void) => {
    if (unsaved) ask({ text, action, run });
    else run();
  };
  // The rail, the shortcuts, the palette and a link from a thread all leave through this, so an
  // unsaved draft is asked about once, in the page.
  // While a save runs, the page stays, so the answer lands where the person can see it.
  const leave = (go: () => void) => {
    if (busy) say('Saving. The page stays open until the save finishes.');
    else guarded('Leave without saving? Your changes are not saved.', 'Leave without saving', go);
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => {
    registerGuard((go) => leaveRef.current(go));
    return () => registerGuard(null);
  }, [registerGuard]);

  function load(system: DesignSystem, version: number, updatedAt: string | null, text: string) {
    setBase({ version, system, key: keyOf(system), updatedAt });
    setModel(toModel(system));
    setEditing(null);
    setAck(null);
    setBanner(null);
    setPanel('editor');
    say(text);
  }
  function discard() {
    if (!base) return;
    if (!record) setModel(null);
    else setModel(toModel(base.system));
    setBanner(null);
    setEditing(null);
    say('Discarded the unsaved changes.');
  }
  function start(started: Started) {
    setModel(toModel(started.system));
    setBanner({ text: started.banner, skipped: started.skipped });
    if (started.path) setPath(started.path);
    setCategory('color');
    setTab('tokens');
    setView('sheet');
    say(started.banner);
  }

  async function openReview() {
    if (!canReview || !base) return;
    setSaveNote(null);
    let latest: DesignRead;
    try {
      latest = await refresh();
    } catch (error) {
      setSaveNote(error instanceof Error ? error.message : 'The design system could not be read.');
      return;
    }
    // A version saved elsewhere or a new edit on disk shows its banner, and the review waits.
    if ((latest.record?.version ?? 0) !== base.version) return;
    const disk = latest.file === 'changed' ? latest.system : null;
    const key = disk ? keyOf(disk) : null;
    if (key && key !== base.key && key !== ack) return;
    setBasis({ version: base.version, disk, diskKey: key, file: latest.file });
    setPanel('review');
  }

  async function save() {
    if (!parsed || !base || !basis || problems.length > 0) return;
    setBusy(true);
    setSaveNote(null);
    try {
      const latest = await refresh();
      const disk = latest.file === 'changed' ? latest.system : null;
      if (
        (latest.record?.version ?? 0) !== basis.version ||
        (disk ? keyOf(disk) : null) !== basis.diskKey
      ) {
        setPanel('editor');
        say('The file or the saved version changed while you reviewed. Review again.');
        return;
      }
      const body = parsed.system;
      const sent = model;
      const target = latest.record?.path ?? path.trim();
      let expected = base.version;
      // The file holds someone's edit. It is recorded as its own version first, so the history
      // keeps it, and the person's version lands on top.
      if (disk && keyOf(disk) !== keyOf(body)) {
        const first = await saveDesignSystem(source, {
          projectId,
          path: target,
          body: disk,
          expectedVersion: expected,
        });
        if (!('saved' in first)) {
          await refresh().catch(() => {});
          setSaveNote(first.next);
          return;
        }
        expected = first.saved.record.version;
        // The file's version is recorded now, so a refusal below compares against it.
        setBase({
          version: expected,
          system: disk,
          key: keyOf(disk),
          updatedAt: first.saved.record.updatedAt,
        });
      }
      const answer = await saveDesignSystem(source, {
        projectId,
        path: target,
        body,
        expectedVersion: expected,
      });
      if (!('saved' in answer)) {
        await refresh().catch(() => {});
        // After the file's version was recorded, the review no longer matches; the page shows the
        // edits against that version and the sentence below says what refused.
        if ('stale' in answer || expected !== base.version) setPanel('editor');
        setSaveNote(answer.next);
        return;
      }
      const version = answer.saved.record.version;
      setBase({
        version,
        system: body,
        key: keyOf(body),
        updatedAt: answer.saved.record.updatedAt,
      });
      // Edits typed while the save ran stay; the diff then shows them against the new version.
      setModel((current) => (current === sent ? toModel(body) : current));
      setPath(answer.saved.record.path);
      setEditing(null);
      setAck(null);
      setBanner(null);
      setBasis(null);
      setPanel('editor');
      say(`Saved version ${version}.`);
      onSaved();
      await refresh().catch(() => {});
    } catch (error) {
      setSaveNote(error instanceof Error ? error.message : 'Nothing was saved.');
    } finally {
      setBusy(false);
    }
  }

  async function deliver(enabled: boolean) {
    setDelivering(true);
    setBandNote(null);
    try {
      await setDesignDelivery(source, projectId, enabled);
      // Settings shows the record too, and reads it again on this signal.
      onSaved();
      await refresh();
      setBandNote({
        cell: 'delivery',
        text: enabled ? 'From the next writing turn.' : 'Writing turns no longer get it.',
        error: false,
      });
    } catch (error) {
      setBandNote({
        cell: 'delivery',
        text: error instanceof Error ? error.message : 'The switch did not change.',
        error: true,
      });
    } finally {
      setDelivering(false);
    }
  }

  async function importAgain() {
    const note = (text: string, error = false) => setBandNote({ cell: 'source', text, error });
    setBandNote(null);
    try {
      const latest = await refresh();
      if (latest.file === 'invalid')
        note('The file still does not read. Fix the line named above.');
      else if (latest.file === 'changed' && latest.system && base) {
        const system = latest.system;
        guarded(
          "Load the file's version? Your unsaved changes are discarded.",
          "Load the file's version",
          () => load(system, base.version, base.updatedAt, "Loaded the file's version."),
        );
      } else
        note(
          latest.file === 'missing'
            ? 'The file is not on disk. Saving writes it again.'
            : 'Read again. The file matches the saved version.',
        );
    } catch (error) {
      note(error instanceof Error ? error.message : 'The file could not be read.', true);
    }
  }

  function jump(target: { category: Category; key?: string; path?: string }) {
    setPanel('editor');
    setTab('tokens');
    setView('edit');
    setCategory(target.category);
    if (!model) return;
    let key = target.key;
    if (!key && target.path?.startsWith('new:')) key = target.path.slice(4);
    else if (!key && target.path) {
      if (target.category === 'components' || target.category === 'rules') {
        const drafts = model[target.category];
        key = drafts[itemIds(drafts).indexOf(target.path)]?.key;
      } else {
        const name = target.path.slice(target.category.length + 1);
        key = model.tokens[target.category].find((draft) => draft.name.trim() === name)?.key;
      }
    }
    if (key) focusRow(key);
  }
  function fix(problem: Problem) {
    setPanel('editor');
    setTab('tokens');
    setView('edit');
    setCategory(problem.category);
    setFilter('');
    if (!model || problem.key === 'system') return;
    const draft =
      problem.category === 'components' || problem.category === 'rules'
        ? model[problem.category].find((value) => value.key === problem.key)
        : model.tokens[problem.category].find((value) => value.key === problem.key);
    if (draft) setEditing({ key: draft.key, snapshot: draft });
  }
  // A token picked on the sheet opens in the editor with its row in edit.
  function editToken(path: string) {
    sheetReturn.current = path;
    const group = path.slice(0, path.indexOf('.')) as TokenGroup;
    setFilter('');
    jump({ category: group, path });
    const name = path.slice(group.length + 1);
    const draft = model?.tokens[group].find((value) => value.name.trim() === name);
    if (draft) setEditing({ key: draft.key, snapshot: draft });
  }
  function addToken(group: TokenGroup) {
    sheetReturn.current = null;
    setFilter('');
    setEditing(null);
    jump({ category: group, key: `add:${group}` });
  }
  // Add as a token on the Findings tab: the found value becomes a new row in the draft, open for its
  // name, and saving it is the person's call.
  function addFound(value: DesignScanValue) {
    const place = value.places[0];
    if (!model || !place) return;
    const add = { group: RULE_GROUP[value.rule], value: value.found, ...place };
    const token = addedToken(add);
    setModel((current) =>
      current
        ? {
            ...current,
            tokens: { ...current.tokens, [add.group]: [...current.tokens[add.group], token] },
          }
        : current,
    );
    setBanner({ text: addedBanner(add), skipped: null });
    setSheetText('');
    setFilter('');
    setPanel('editor');
    setTab('tokens');
    setView('edit');
    setCategory(add.group);
    setEditing({ key: token.key, snapshot: token });
    focusRow(token.key);
  }
  function fixFound(value: DesignScanValue) {
    // The scan only proves a variable exists when it read it. With no reads the name is a guess,
    // so the message names the token alone.
    const read = usage?.find((row) => row.path === value.nearestToken);
    const message = fixMessage(value, read && read.reads > 0 ? read.variable : null);
    // The new thread's box takes the message, so text the person left there is asked about first.
    if (unsentNewThread())
      ask({
        text: 'Replace the unsent new-thread message?',
        action: 'Replace',
        cancel: 'Cancel',
        run: () => onFixInThread(message),
      });
    else onFixInThread(message);
  }
  // An edit row left open on the Tokens tab focuses its name field when the tab draws again. Focus
  // goes back to the tab after that, so moving between tabs never lands inside a row.
  function pickTab(next: Tab) {
    setTab(next);
    requestAnimationFrame(() => document.getElementById(`${ids}-tab-${next}`)?.focus());
  }
  function editAll() {
    sheetReturn.current = null;
    setView('edit');
    requestAnimationFrame(() => backToSheet.current?.focus());
  }
  function showSheet() {
    setView('sheet');
    const path = sheetReturn.current;
    sheetReturn.current = null;
    requestAnimationFrame(() => {
      const token = path
        ? page.current?.querySelector<HTMLElement>(`[data-token="${CSS.escape(path)}"]`)
        : null;
      (token ?? sheetFilter.current)?.focus();
    });
  }

  // The page hears its keys on the window: a removed row can leave focus on the page body, and the
  // save, filter and Escape keys still belong to the page then. Handlers inside it that already
  // took a key stop it before it gets here, and an open dialog over the page keeps its own keys.
  function keyDown(event: globalThis.KeyboardEvent) {
    // A key that composes text belongs to the field.
    if (event.isComposing || document.querySelector('dialog[open]')) return;
    const command = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    // While a save runs, the page stays as it is: no leaving, no filter, no second review.
    if (busy) {
      if (event.key === 'Escape' || (command && (key === 's' || key === 'f')))
        event.preventDefault();
      return;
    }
    if (command && key === 's') {
      event.preventDefault();
      if (!event.repeat && panel === 'editor') void openReview();
      return;
    }
    if (command && key === 'f') {
      if (!model) return;
      event.preventDefault();
      setPanel('editor');
      setTab('tokens');
      requestAnimationFrame(() => {
        const field = view === 'sheet' ? sheetFilter.current : filterField.current;
        field?.focus();
        field?.select();
      });
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (confirm) {
      event.preventDefault();
      dismiss();
    } else if (panel !== 'editor') {
      event.preventDefault();
      setPanel('editor');
    } else if (editing && tab === 'tokens' && view === 'edit') {
      event.preventDefault();
      setEditing(null);
    } else if (filter && document.activeElement === filterField.current) {
      event.preventDefault();
      setFilter('');
    } else if (
      !target?.closest('input, textarea, [contenteditable="true"], [popover]') &&
      !document.querySelector('.ck-select-list, [popover]:popover-open')
    ) {
      // Escape leaves the page the way it leaves Settings and Recipes.
      event.preventDefault();
      leave(onClose);
    }
  }
  const keys = useRef(keyDown);
  keys.current = keyDown;
  useEffect(() => {
    const listen = (event: globalThis.KeyboardEvent) => keys.current(event);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, []);

  const counts = (id: Category) =>
    !model ? 0 : id === 'components' || id === 'rules' ? model[id].length : model.tokens[id].length;
  const invalid = (id: Category) => problems.some((problem) => problem.category === id);
  const comparison = basis?.disk ?? base?.system ?? EMPTY_SYSTEM;
  const reviewLines = panel === 'review' && parsed ? diffLines(comparison, parsed.system) : [];
  const twoStep = basis?.disk && parsed && keyOf(basis.disk) !== keyOf(parsed.system);
  const nextVersion = (base?.version ?? 0) + (twoStep ? 2 : 1);
  const tokenCount = model
    ? Object.values(model.tokens).reduce((sum, drafts) => sum + drafts.length, 0)
    : 0;

  const diffList = (shown: readonly DiffLine[], revert: boolean) =>
    CATEGORIES.filter(({ id }) => shown.some((line) => line.category === id)).map(
      ({ id, label }) => {
        const all = shown.filter((line) => line.category === id);
        const added = all.filter((line) => line.kind === 'added' && !line.key.startsWith('new:'));
        const fold = `${revert ? 'column' : 'review'}:${id}`;
        const folds = added.length > FOLD_ADDED;
        const open = !folds || unfolded.has(fold);
        const visible = open ? all : all.filter((line) => !added.includes(line));
        return (
          <section key={id} className="ds-diff-group" aria-label={label}>
            <h4>{label}</h4>
            <ul>
              {folds && (
                <li className="ds-diff-line is-added is-fold">
                  <button
                    type="button"
                    className="ds-diff-text"
                    aria-expanded={open}
                    onClick={() =>
                      setUnfolded((now) => {
                        const next = new Set(now);
                        if (!next.delete(fold)) next.add(fold);
                        return next;
                      })
                    }
                  >
                    {`Added ${added.length} ${PLURAL[id]}`}
                    <ChevronRight size={12} aria-hidden="true" className="ds-fold-mark" />
                  </button>
                </li>
              )}
              {visible.map((line) => (
                <li key={line.key} className={`ds-diff-line is-${line.kind}`}>
                  {revert ? (
                    <button
                      type="button"
                      className="ds-diff-text"
                      onClick={() => jump({ category: line.category, path: line.path })}
                    >
                      {line.text}
                    </button>
                  ) : (
                    <span className="ds-diff-text">{line.text}</span>
                  )}
                  {revert && model && base && (
                    <button
                      type="button"
                      className="icon-button ds-revert"
                      aria-label={`Revert: ${line.text}`}
                      title="Revert"
                      onClick={() => {
                        setModel(revertLine(model, base.system, line));
                        setEditing(null);
                        say(`Reverted: ${line.text}.`);
                      }}
                    >
                      <Undo2 size={13} aria-hidden="true" />
                    </button>
                  )}
                  {line.named && (
                    <small className="ds-named">
                      {`Still named in the example of ${line.named
                        .map((title) => `"${title.replace(/\.$/, '')}"`)
                        .join(', ')}.`}
                    </small>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      },
    );

  const changesColumn = (
    <>
      <div className="ds-diff-head">
        <h3 id={`${ids}-changes`}>
          {record
            ? `Changes against version ${base?.version ?? record.version}`
            : 'Changes in this draft'}
        </h3>
        <span className="ds-count">{lines.length === 0 ? 'None' : `${lines.length}`}</span>
      </div>
      {problems.length > 0 && (
        <div className="ds-problems">
          <p>
            <AlertTriangle size={13} aria-hidden="true" /> {needFixing(problems.length)}
          </p>
          <ul>
            {problems.map((problem) => (
              <li key={`${problem.key}-${problem.field}`}>
                <button type="button" onClick={() => fix(problem)}>
                  <code>{problem.label}</code> {problem.message}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {lines.length === 0 ? (
        <p className="ds-hint">
          {record
            ? `No changes against version ${base?.version ?? record.version}.`
            : 'No tokens yet.'}
        </p>
      ) : (
        diffList(lines, true)
      )}
    </>
  );

  const fileProblem =
    read?.file === 'missing' || read?.file === 'invalid' ? (
      <div className="ds-banner is-warning" role="status">
        <AlertTriangle size={15} aria-hidden="true" />
        <div>
          {read.file === 'missing' ? (
            <p>
              {record?.path} is not on disk. The page shows version {record?.version}, and saving
              writes the file again.
            </p>
          ) : (
            <p>
              {record?.path} does not read as a design system.{' '}
              {read.problem ? plainProblem(read.problem, record?.path) : ''}
            </p>
          )}
          {read.file === 'invalid' && (
            <p className="ds-hint">
              Saving waits until the file reads. Fix it, then import it again.
            </p>
          )}
        </div>
        <div className="ds-banner-actions">
          {read.file === 'invalid' ? (
            <button type="button" className="button secondary" onClick={() => void importAgain()}>
              Import this file again
            </button>
          ) : (
            <button
              type="button"
              className="button secondary"
              disabled={!canReview}
              onClick={() => void openReview()}
            >
              Write the file again
            </button>
          )}
        </div>
      </div>
    ) : null;

  // The editor: every category in a rail, the rows of one, and the live diff beside them.
  const editorBody = model && (
    <div className="ds-body">
      {!narrow && (
        <nav className="ds-rail" aria-label="Categories">
          <div
            role="listbox"
            aria-label="Categories"
            onKeyDown={(event) => {
              const order = CATEGORIES.map(({ id }) => id);
              const at = order.indexOf(category);
              const to =
                event.key === 'ArrowDown'
                  ? Math.min(order.length - 1, at + 1)
                  : event.key === 'ArrowUp'
                    ? Math.max(0, at - 1)
                    : event.key === 'Home'
                      ? 0
                      : event.key === 'End'
                        ? order.length - 1
                        : null;
              if (to !== null) {
                event.preventDefault();
                const next = order[to] as Category;
                setCategory(next);
                setEditing(null);
                document.getElementById(`${ids}-cat-${next}`)?.focus();
              } else if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                // The first token or rule, else the first control, such as Add color.
                const body = page.current?.querySelector('.ds-editor-body');
                (
                  body?.querySelector<HTMLElement>('[data-row]') ??
                  body?.querySelector<HTMLElement>('button, input')
                )?.focus();
              }
            }}
          >
            {CATEGORIES.map(({ id, label }) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents: the listbox around the options takes their keys
              <div
                key={id}
                id={`${ids}-cat-${id}`}
                role="option"
                tabIndex={category === id ? 0 : -1}
                aria-selected={category === id}
                className={category === id ? 'ds-rail-item is-active' : 'ds-rail-item'}
                onClick={() => {
                  setCategory(id);
                  setEditing(null);
                }}
              >
                <span>{label}</span>
                {invalid(id) && (
                  <span className="ds-rail-invalid" role="img" aria-label="needs fixing">
                    <AlertTriangle size={12} aria-hidden="true" />
                  </span>
                )}
                <span className="ds-rail-count">{counts(id)}</span>
              </div>
            ))}
          </div>
        </nav>
      )}
      <section className="ds-editor" aria-labelledby={`${ids}-category`}>
        <div className="ds-editor-head">
          {narrow ? (
            // The Select shows the category itself, so its label is for screen readers and the
            // controls in this row share one line.
            <div className="ds-category-select">
              <span className="ds-sr" id={`${ids}-category`}>
                Category
              </span>
              <Select
                aria-labelledby={`${ids}-category`}
                value={category}
                onChange={(event) => {
                  setCategory(event.target.value as Category);
                  setEditing(null);
                }}
              >
                {CATEGORIES.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {`${label} (${counts(id)})${invalid(id) ? ', needs fixing' : ''}`}
                  </option>
                ))}
              </Select>
            </div>
          ) : (
            <h3 id={`${ids}-category`}>
              {categoryLabel(category)} <span className="ds-count">{counts(category)}</span>
            </h3>
          )}
          <div className="ds-filter">
            <Search size={13} aria-hidden="true" />
            <input
              ref={filterField}
              type="search"
              aria-label="Filter by name or value"
              aria-keyshortcuts="Meta+F Control+F"
              placeholder="Filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          {narrow && (
            <button type="button" className="button secondary" onClick={() => setPanel('changes')}>
              <ListChecks size={14} aria-hidden="true" />
              Review changes ({lines.length})
            </button>
          )}
        </div>
        <div className="ds-editor-body">
          <CategoryEditor
            category={category}
            model={model}
            change={(update) => setModel((current) => (current ? update(current) : current))}
            problems={byKey}
            editing={editing}
            setEditing={setEditing}
            filter={filter.trim()}
            isColor={isColor}
            focusRow={focusRow}
          />
        </div>
      </section>
      {!narrow && (
        <aside className="ds-diff" aria-labelledby={`${ids}-changes`}>
          {changesColumn}
        </aside>
      )}
    </div>
  );

  const tabCount = (id: Tab) =>
    id === 'tokens' ? tokenCount : id === 'findings' ? (scan.scan?.result.total ?? null) : null;
  const content =
    panel === 'review' && model ? (
      <section className="ds-panel ds-review" aria-labelledby={`${ids}-review`}>
        <h3 id={`${ids}-review`} ref={reviewHeading} tabIndex={-1}>
          Review version {nextVersion}
        </h3>
        <p className="ds-hint">
          {!record
            ? `Saving writes ${path.trim()} in ${projectName} and records it as version 1. Writing turns get it from their next turn, and the project starts in Report.`
            : twoStep
              ? `The file on disk differs from version ${base?.version}. Saving records the file's version as version ${(base?.version ?? 0) + 1}, then yours as version ${nextVersion}. The list compares yours with the file.`
              : basis?.file === 'missing'
                ? `${record.path} is not on disk. Saving writes it again as version ${nextVersion}.`
                : basis?.disk
                  ? `Saving records the file's version as version ${nextVersion}.`
                  : `Saving writes ${record.path} and records version ${nextVersion}. Nothing is committed.`}
        </p>
        {reviewLines.length === 0 ? (
          <p className="ds-hint">No token, component or rule changes.</p>
        ) : (
          diffList(reviewLines, false)
        )}
        {saveNote && (
          <p className="ds-field-error" role="alert">
            {saveNote}
          </p>
        )}
        <div className="ds-panel-actions">
          <button
            type="button"
            className="button primary"
            disabled={busy}
            onClick={() => void save()}
          >
            {busy ? 'Saving' : `Save version ${nextVersion}`}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={busy}
            onClick={() => setPanel('editor')}
          >
            Back to editing
          </button>
        </div>
      </section>
    ) : panel === 'changes' && narrow && model ? (
      <section className="ds-panel" aria-labelledby={`${ids}-changes`}>
        {changesColumn}
        <div className="ds-panel-actions">
          <button type="button" className="button secondary" onClick={() => setPanel('editor')}>
            Back to editing
          </button>
        </div>
      </section>
    ) : (
      <>
        <div className="dp-tabs" role="tablist" aria-label="Design system views">
          {TABS.map((item, index) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`${ids}-tab-${item.id}`}
              aria-selected={tab === item.id}
              aria-controls={`${ids}-panel`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => pickTab(item.id)}
              onKeyDown={(event) => {
                const to =
                  event.key === 'ArrowRight'
                    ? (index + 1) % TABS.length
                    : event.key === 'ArrowLeft'
                      ? (index - 1 + TABS.length) % TABS.length
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? TABS.length - 1
                          : null;
                const next = to === null ? undefined : TABS[to];
                if (!next) return;
                event.preventDefault();
                pickTab(next.id);
              }}
            >
              {item.label}
              {tabCount(item.id) !== null && (
                <>
                  {' '}
                  <span className="dp-count">{tabCount(item.id)}</span>
                </>
              )}
            </button>
          ))}
        </div>
        <div id={`${ids}-panel`} role="tabpanel" aria-labelledby={`${ids}-tab-${tab}`}>
          {tab === 'findings' ? (
            <FindingsLedger
              scan={scan}
              system={record ? (base?.system ?? null) : null}
              findings={projectFindings}
              thread={thread}
              drafted={(value) =>
                Boolean(
                  model?.tokens[RULE_GROUP[value.rule]].some(
                    (token) => !token.original && token.value.trim() === value.found,
                  ),
                )
              }
              isColor={isColor}
              onFix={fixFound}
              onAdd={addFound}
              onOpenThread={onOpenThread}
            />
          ) : tab === 'preview' && base ? (
            <PreviewTab
              saved={record ? base.system : null}
              draft={parsed?.system ?? base.system}
              version={base.version}
              unsaved={lines.length > 0}
              projectViews={
                <ProjectViews
                  source={source}
                  projectId={projectId}
                  preview={preview}
                  shots={previewShots}
                  saved={record !== null}
                  onChange={refresh}
                />
              }
              selection={selection}
              onSelection={setSelection}
              isColor={isColor}
            />
          ) : view === 'sheet' && sheet ? (
            <TokensSheet
              source={sheet.source}
              entries={sheet.entries}
              rows={sheet.rows}
              selection={sheet.picked}
              onSelection={setSelection}
              usesNote={
                usage
                  ? null
                  : !record
                    ? 'Uses show once version 1 is saved and the project scan reads it.'
                    : scan.error
                      ? 'Uses are not counted. The project scan did not run.'
                      : 'The project scan is counting uses.'
              }
              note={sheetNote}
              tier={sheetTier}
              onTier={setSheetTier}
              text={sheetText}
              onText={setSheetText}
              isColor={isColor}
              filterRef={sheetFilter}
              onEdit={editToken}
              onAdd={addToken}
              onEditAll={editAll}
            />
          ) : (
            <>
              {view === 'edit' && (
                <div className="dp-edit-bar">
                  <button ref={backToSheet} type="button" className="dp-link" onClick={showSheet}>
                    <ArrowLeft size={13} aria-hidden="true" />
                    Back to the sheet
                  </button>
                </div>
              )}
              {editorBody}
            </>
          )}
        </div>
      </>
    );

  return (
    <main ref={page} className="design-page" aria-labelledby={`${ids}-title`}>
      <div className="dp-frame">
        <div className="dp-top">
          <h1 id={`${ids}-title`} ref={title} tabIndex={-1}>
            Design system
          </h1>
          {projects.length > 0 && (
            <span className="dp-project">
              <span id={`${ids}-project`}>Project</span>
              <Select
                aria-labelledby={`${ids}-project`}
                value={projectId}
                disabled={busy}
                onChange={(event) => {
                  const next = event.target.value;
                  leave(() => onProject(next));
                }}
              >
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </Select>
            </span>
          )}
          <span className="dp-top-actions">
            <button
              type="button"
              className="button secondary"
              ref={transferButton}
              disabled={busy || panel !== 'editor'}
              onClick={() => setTransfer(true)}
            >
              <ArrowDownUp size={14} aria-hidden="true" />
              Import and export
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => leave(onClose)}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              Back to threads
            </button>
          </span>
        </div>
        {model && !record && (
          <p className="dp-meta">
            <span>Not saved yet.</span>
            <span className="ds-path">
              <label htmlFor={`${ids}-path`}>File</label>
              <input
                id={`${ids}-path`}
                value={path}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={pathProblem ? true : undefined}
                aria-describedby={pathProblem ? `${ids}-path-problem` : undefined}
                onChange={(event) => setPath(event.target.value)}
              />
              {pathProblem && (
                <span className="ds-meta-invalid" id={`${ids}-path-problem`}>
                  {pathProblem}
                </span>
              )}
            </span>
          </p>
        )}
        {confirm && (
          <div
            className="ds-banner ds-confirm"
            role="alertdialog"
            aria-labelledby={`${ids}-confirm`}
          >
            <p id={`${ids}-confirm`}>{confirm.text}</p>
            <div className="ds-banner-actions">
              <button
                type="button"
                className="button stop"
                onClick={() => {
                  setConfirm(null);
                  returnTo.current = null;
                  confirm.run();
                }}
              >
                {confirm.action}
              </button>
              <button
                ref={confirmCancel}
                type="button"
                className="button secondary"
                onClick={dismiss}
              >
                {confirm.cancel ?? 'Keep editing'}
              </button>
            </div>
          </div>
        )}
        {stale && (
          <div className="ds-banner is-warning" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <p>Version {stale.version} was saved elsewhere.</p>
            <div className="ds-banner-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  const system = read?.system;
                  if (!system) return;
                  guarded(
                    `Load version ${stale.version}? Your unsaved changes are discarded.`,
                    `Load version ${stale.version}`,
                    () =>
                      load(
                        system,
                        stale.version,
                        stale.updatedAt,
                        `Loaded version ${stale.version}.`,
                      ),
                  );
                }}
              >
                Load version {stale.version}
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  if (!read?.system) return;
                  setBase({
                    version: stale.version,
                    system: read.system,
                    key: keyOf(read.system),
                    updatedAt: stale.updatedAt,
                  });
                  setAck(null);
                  say(`The changes now compare against version ${stale.version}.`);
                }}
              >
                Review your changes against it
              </button>
            </div>
          </div>
        )}
        {conflict && (
          <div className="ds-banner is-warning" role="status">
            <AlertTriangle size={15} aria-hidden="true" />
            <p>The file changed on disk since you opened it.</p>
            <div className="ds-banner-actions">
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  const system = read?.system;
                  if (!system || !base) return;
                  guarded(
                    "Load the file's version? Your unsaved changes are discarded.",
                    "Load the file's version",
                    () => load(system, base.version, base.updatedAt, "Loaded the file's version."),
                  );
                }}
              >
                Load the file's version
              </button>
              <button
                type="button"
                className="button secondary"
                onClick={() => {
                  setAck(diskKey);
                  say("Kept your edits. The review compares them with the file's version.");
                }}
              >
                Keep editing
              </button>
            </div>
          </div>
        )}
        {!stale && !conflict && fileProblem}
        {!stale && !conflict && record && read?.file === 'changed' && (
          <p className="ds-note">
            The file on disk differs from version {record.version}. Saving records the file's
            version first, so the history keeps it.
          </p>
        )}
        {banner && model && (
          <div className="ds-banner is-draft" role="status">
            <p>
              {banner.text}
              {banner.skipped !== null && banner.skipped > 0 && ` ${notMapped(banner.skipped)}`}
            </p>
          </div>
        )}
        {read && record && (
          <DesignBand
            source={source}
            read={read}
            record={record}
            scan={scan}
            findings={projectFindings}
            threadState={(taskId) => thread(taskId)?.state ?? null}
            delivering={delivering}
            note={bandNote}
            onDeliver={(enabled) => void deliver(enabled)}
            onImportAgain={() => void importAgain()}
            onChanged={async () => {
              await refresh();
              setChanges((count) => count + 1);
              onSaved();
            }}
            onNote={setBandNote}
          />
        )}
        {!base ? (
          <div className="ds-loading" role="status">
            {failure ?? 'Reading the design system.'}
          </div>
        ) : !model ? (
          <StartPanel
            source={source}
            projectId={projectId}
            projectName={projectName}
            isColor={isColor}
            onStart={start}
          />
        ) : (
          content
        )}
        {model && panel === 'editor' && (unsaved || banner) && (
          <fieldset className="dp-foot">
            <legend className="ds-sr">Unsaved changes</legend>
            <p>
              {problems.length > 0
                ? needFixing(problems.length)
                : record
                  ? `${lines.length} ${lines.length === 1 ? 'change' : 'changes'} against version ${base?.version}`
                  : `${lines.length} ${lines.length === 1 ? 'change' : 'changes'} in this draft`}
            </p>
            {problems.length > 0 && !(tab === 'tokens' && view === 'edit') && (
              <button
                type="button"
                className="button secondary"
                onClick={() => fix(problems[0] as Problem)}
              >
                Show in the editor
              </button>
            )}
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() =>
                ask({
                  text: 'Discard every unsaved change?',
                  action: 'Discard changes',
                  run: discard,
                })
              }
            >
              Discard changes
            </button>
            <button
              type="button"
              className="button primary"
              disabled={!canReview}
              aria-keyshortcuts="Meta+S Control+S"
              onClick={() => void openReview()}
            >
              Review and save
            </button>
          </fieldset>
        )}
        {saveNote && panel !== 'review' && (
          <p className="ds-note is-error" role="alert">
            {saveNote}
          </p>
        )}
      </div>
      {transfer && (
        <TransferDialog
          source={source}
          projectId={projectId}
          saved={record ? (base?.system ?? null) : null}
          version={base?.version ?? 0}
          unsaved={unsaved}
          onImported={(draft) =>
            closeTransfer(() =>
              guarded(
                'Replace your unsaved changes with the imported draft?',
                'Replace the draft',
                () =>
                  start({
                    system: draft.system,
                    banner: `Draft from ${draft.path ?? 'the files'}. Nothing is saved yet.`,
                    skipped: draft.skipped,
                    // A design system file is adopted where it stands, so it saves back there.
                    ...(draft.source === 'design-system' && draft.path ? { path: draft.path } : {}),
                  }),
              ),
            )
          }
          onClose={() => closeTransfer()}
        />
      )}
      {/* A zero-width mark on alternate lines lets the same sentence be read twice in a row. */}
      <p className="ds-sr" role="status" aria-live="polite" aria-atomic="true">
        {said.text}
        {said.count % 2 === 0 ? '' : '​'}
      </p>
    </main>
  );
}
