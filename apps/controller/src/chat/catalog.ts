import type { DatabaseSync } from 'node:sqlite';
import {
  type ChatCatalogRead,
  ChatCatalogReadSchema,
  type ChatCredits,
  type ChatEffort,
  ChatEffortSchema,
  type ChatFamily,
  type ChatTurnStats,
  ChatTurnStatsSchema,
  type ClientVersionStatus,
  type LocalSetup,
  type Observation,
  type XaiSetup,
} from '@crewkite/contracts';
import type { OpenAiCreditReading } from '../commands/schemas.ts';
import { anthropicChatAccepts } from '../providers/anthropic/chat.ts';
import type { AnthropicLiveModel } from '../providers/anthropic/models.ts';
import type { GooglePromptCapabilities } from '../providers/google/chat.ts';
import { LOCAL_TEXT_TYPES } from '../providers/local/chat.ts';
import type { ChatClientResolution, NativeProfileResolution } from '../providers/openai/profile.ts';
import type { XaiResolution } from '../providers/xai/profile.ts';
import { windowState } from '../usage/index.ts';
import { chatClientReason } from './clients.ts';

type Entry = ChatCatalogRead['families'][number];
type Model = Entry['models'][number];
type ObservedModel = {
  model: string;
  efforts: readonly string[];
  defaultEffort: string;
  hidden?: boolean;
  /** What model/list reported the model takes, when the observation recorded it. */
  inputModalities?: readonly string[];
  /** When the client says the model retires, in Unix seconds. */
  retirementAt?: number;
};

export type ChatCatalogInput = {
  profiles: readonly NativeProfileResolution['facts'][];
  /**
   * The client each chat family launches, found by version range. A family listed here takes its
   * connection state from it; the writer profiles no longer decide.
   */
  clients?: Partial<Record<'openai' | 'anthropic', ChatClientResolution>>;
  /** The newest OpenAI model list observed with the client resolved now, or null. */
  openAiModels: readonly ObservedModel[] | null;
  /** When that list was read. */
  openAiListedAt?: string | null;
  /** The newest OpenAI model read, which a failure leaves without a list of its own. */
  openAiModelRead?: { attemptedAt: string; reason: string | null } | null;
  /** The model the Anthropic client named in its last usage read, or null. */
  anthropicModel?: string | null;
  /** The client's picker rows from the last successful read, or null when none has been read. */
  anthropicModels?: readonly AnthropicLiveModel[] | null;
  /** What the Google client's last initialize declared in this controller's life, or null. */
  googlePrompt?: GooglePromptCapabilities | null;
  /** The Google agent in use against the build I tested, or null before there is one. */
  googleAgent?: ClientVersionStatus | null;
  /**
   * The controller is still finding and checking the copy a ready Google setup moves to, as at
   * launch or after the copy in use changed on disk.
   */
  googleChecking?: boolean;
  local: LocalSetup;
  /**
   * The families the person connected on this device, from the connected-once receipts. A client
   * that is installed and signed in elsewhere is not connected in CrewKite until the person
   * presses Connect, so a cloud family outside this list is never ready.
   */
  connectedOnce: readonly ChatFamily[];
  /** The vision flag the runtime reported for a model at the last Local connect, or null. */
  localVision?: { modelKey: string; vision: boolean } | null;
  /**
   * The route windows the readers wrote, plus the Anthropic reading's windows, which belong to
   * no route. Only the fields the gauge needs, so a reading without a route can join.
   */
  windows: readonly { family: ChatFamily | undefined; observation: CatalogObservation }[];
  /**
   * The newest credit reading per family. OpenAI's carries a balance and the time its reached
   * limit lifts. Anthropic's says only whether extra usage is on.
   */
  credits?: {
    openai?: OpenAiCreditReading | null;
    anthropic?: { extraUsage: boolean; observedAt: string } | null;
  };
  /** The person's Allow credit spending switch per family. Off when left out. */
  creditSpending?: Partial<Record<'openai' | 'anthropic', boolean>>;
  /** The Grok preview record. Absent reads as off. */
  xai?: XaiSetup;
  /**
   * A live look for the grok binary when none is saved yet. The card shows its line.
   * Null once a client is stored, and absent when the catalog is recorded.
   */
  xaiDetected?: XaiResolution | null;
  /** The database that holds the chat turns, for each family's last turn stats. Null stats without it. */
  turns?: Pick<DatabaseSync, 'prepare'>;
  nowMs: number;
};
export type CatalogObservation = Pick<
  Observation,
  'windowId' | 'remaining' | 'resetsAt' | 'observedAt' | 'semantics'
>;

/**
 * What the composer can offer, built from facts the controller already holds. A value
 * CrewKite has not observed stays null or empty. Nothing here starts a provider process.
 */
export function buildChatCatalog(input: ChatCatalogInput): ChatCatalogRead {
  return ChatCatalogReadSchema.parse({
    families: [openai(input), anthropic(input), google(input), local(input), xai(input)].map(
      (value) => ({
        ...value,
        unlisted: unlisted[value.family],
      }),
    ),
  });
}

// What happens to a file the client does not list. Anthropic and OpenAI get a path line their tools
// can open, Google gets a resource_link, and Local reads no file by path.
const unlisted: Record<ChatFamily, 'path' | 'none'> = {
  openai: 'path',
  anthropic: 'path',
  google: 'path',
  local: 'none',
  xai: 'path',
};

/** The chat client's facts when the controller resolved one, else the writer profiles. */
function chatFacts(input: ChatCatalogInput, family: 'openai' | 'anthropic') {
  const writers = input.profiles.filter((profile) => profile.family === family);
  const chat = input.clients?.[family];
  if (!chat)
    return {
      writers,
      ready: writers.find((profile) => profile.available),
      reason: writers[0]?.reason,
    };
  const ready = chat.profile?.facts.available ? chat.profile.facts : undefined;
  return { writers, ready, reason: chatClientReason(chat) ?? undefined, client: chat.status };
}

function openai(input: ChatCatalogInput): Entry {
  const { ready, reason, client } = chatFacts(input, 'openai');
  const models = (input.openAiModels ?? []).map((value) =>
    chatModel(value.model, value.efforts, value.defaultEffort, {
      hidden: value.hidden,
      label: value.retirementAt
        ? `${value.model}, retires ${new Date(value.retirementAt * 1000).toISOString().slice(0, 10)}`
        : value.model,
    }),
  );
  // The profile pins a model the client may no longer list. Default to one it does list, and to
  // one it shows in its own picker before a hidden one.
  const listed =
    !models.length || models.some((value) => value.model === ready?.model && !value.hidden);
  const fallback = listed
    ? ready?.model
    : (models.find((value) => !value.hidden) ?? models[0]).model;
  // The default model's own report decides, since a thread starts on it. An observation from
  // before the read kept modalities reports nothing.
  const modalities = input.openAiModels?.find((value) => value.model === fallback)?.inputModalities;
  // A failed read keeps the last good list. The card says so, or the count would pass an old list
  // off as the answer to the read that just failed.
  const read = input.openAiModelRead;
  const listedAt = input.openAiListedAt;
  const kept =
    models.length > 0 &&
    !!listedAt &&
    !!read?.reason &&
    Date.parse(read.attemptedAt) > Date.parse(listedAt);
  return {
    ...entry(input, 'openai', !!ready, reason, models, fallback),
    ...(client ? { client } : {}),
    ...(kept ? { keptListAt: listedAt } : {}),
    ...credits(input, 'openai'),
    accepts: modalities
      ? [
          ...(modalities.includes('image') ? ['image/*'] : []),
          ...(modalities.includes('audio') ? ['audio/*'] : []),
        ]
      : null,
  };
}

function anthropic(input: ChatCatalogInput): Entry {
  const { writers, ready, reason, client } = chatFacts(input, 'anthropic');
  const present = writers.length > 0 || !!ready;
  // The chat client says whether the client is here. A chat turn can use every model the
  // client offers, which is more than the profiles pin. The client's own picker rows come first.
  // The picker holds one row per model line, so a model ID this account ran a turn on, such as an
  // older one typed in, follows them. CrewKite ships no model names: before the first read and
  // turn the list is empty and the picker takes a typed ID.
  const rows = input.anthropicModels ?? [];
  // The default row repeats the model one of the alias rows resolves to.
  const live = rows.filter(
    (row) =>
      row.value !== 'default' || !rows.some((other) => other !== row && other.model === row.model),
  );
  const listed = live.map((row) =>
    chatModel(row.model, row.efforts, 'default', {
      label: row.label,
      source: 'live',
    }),
  );
  const used = usedModels(input, 'anthropic')
    .filter((value) => !listed.some((model) => model.model === value.model))
    .map((value) => chatModel(value.model, value.efforts, 'default', { source: 'used' }));
  const models = present ? [...listed, ...used].slice(0, 64) : [];
  const reported = models.find((model) => model.model === input.anthropicModel)?.model;
  const standard = rows.find((row) => row.value === 'default')?.model;
  return {
    ...entry(
      input,
      'anthropic',
      !!ready,
      reason,
      models,
      reported ??
        (models.some((model) => model.model === standard) ? standard : undefined) ??
        models[0]?.model,
    ),
    ...(client ? { client } : {}),
    ...credits(input, 'anthropic'),
    // The client's input protocol fixes these types for every model, so they hold wherever the
    // client is installed.
    accepts: present ? [...anthropicChatAccepts] : null,
  };
}

function google(input: ChatCatalogInput): Entry {
  const profile = input.profiles.find((value) => value.id === 'google-acp-v1');
  const configuration = profile && 'configOptions' in profile ? profile.configOptions : null;
  const thought = configuration?.thoughtLevel;
  const models = (configuration?.model.supported ?? []).map((model) =>
    chatModel(model, thought?.supported ?? [], thought?.currentValue ?? 'default', {
      source: 'live',
    }),
  );
  // The agent declares its prompt blocks at each initialize. An embedded resource can carry any
  // file, so that flag covers every type.
  const declared = input.googlePrompt;
  const shown = entry(
    input,
    'google',
    profile?.available === true,
    profile?.reason,
    models,
    configuration?.model.currentValue,
  );
  // A setup that was ready is being checked, so it neither reads as not set up nor asks for
  // Connect while the check runs.
  const checking = !shown.connected && input.googleChecking === true;
  return {
    ...shown,
    ...(checking ? { reason: 'client-checking', needsConnect: false } : {}),
    // The card names the agent copy in use, as the other cards name their client.
    ...(input.googleAgent ? { client: input.googleAgent } : {}),
    accepts: declared
      ? [
          ...(declared.image ? ['image/*'] : []),
          ...(declared.audio ? ['audio/*'] : []),
          ...(declared.embeddedContext ? ['*/*'] : []),
        ]
      : null,
  };
}

function xai(input: ChatCatalogInput): Entry {
  const setup = input.xai;
  const enabled = setup?.enabled === true;
  const acknowledged = setup?.acknowledged === true;
  const hasClient = setup?.client !== null && setup?.client !== undefined;
  const connected = enabled && acknowledged && setup?.connected === true && hasClient;
  const models = (setup?.models ?? []).map((model) =>
    chatModel(model, ['default'], 'default', { source: 'live' }),
  );
  const base = entry(
    input,
    'xai',
    hasClient,
    hasClient ? undefined : 'client-missing',
    models,
    models[0]?.model,
  );
  const found = setup?.client;
  return {
    ...base,
    optional: true,
    enabled,
    connected,
    needsConnect: enabled && !connected,
    creditSpending: setup?.creditSpending === true,
    defaultModel: connected ? (models[0]?.model ?? null) : null,
    ...(found
      ? {
          client: {
            state: 'supported' as const,
            accepted: true,
            version: found.version,
            tested: found.version,
            minimum: found.version,
            message: `Grok Build ${found.version} at ${found.executable}. Preview.`,
            ...(setup?.probe ? { probe: setup.probe } : {}),
            ...(setup?.capabilities?.length ? { capabilities: setup.capabilities } : {}),
            copy: {
              place: 'search-path' as const,
              path: found.executable,
              fetched: null,
              notUsed: null,
            },
          },
        }
      : input.xaiDetected
        ? {
            client: {
              state: input.xaiDetected.client ? ('supported' as const) : ('missing' as const),
              accepted: false,
              version: input.xaiDetected.client?.version ?? null,
              // Found on this device, not yet checked by Connect, so no version is claimed as tested.
              tested: 'unknown',
              minimum: 'unknown',
              message: input.xaiDetected.line,
              ...(input.xaiDetected.client
                ? {
                    copy: {
                      place: 'search-path' as const,
                      path: input.xaiDetected.client.executable,
                      fetched: null,
                      notUsed: null,
                    },
                  }
                : {}),
            },
          }
        : {}),
    reason: !enabled
      ? null
      : !acknowledged
        ? 'terms-pending'
        : connected
          ? null
          : hasClient || input.xaiDetected?.client
            ? 'connect-required'
            : 'client-missing',
    remaining: xaiRemaining(setup?.usage ?? null, input.nowMs),
  };
}

/** One weekly pool from the plan limit. A reset that has passed is not a reading. */
function xaiRemaining(usage: XaiSetup['usage'], nowMs: number): Entry['remaining'] {
  if (!usage) return [];
  const resets = Date.parse(usage.resetsAt);
  if (!Number.isFinite(resets) || resets <= nowMs) return [];
  return [
    {
      windowId: 'weekly',
      label: 'weekly',
      percent: usage.remainingPercent,
      resetsAt: usage.resetsAt,
      observedAt: usage.observedAt,
    },
  ];
}

function local(input: ChatCatalogInput): Entry {
  const choices = input.local.observation?.models ?? [];
  const loaded = choices.filter((choice) => choice.state === 'loaded-eligible');
  const selected = loaded.find(
    (choice) => choice.selectionId === input.local.selection?.selectionId,
  );
  const open = input.local.connected === true;
  // A reconnect shows the last read until the first one on the new connection, and its models
  // cannot be picked until then.
  const connected = open && !input.local.observationStale;
  // Text files are inlined for any model. Images need a model the runtime says has vision. The
  // download list reports it for every model, and the last connect covers an observation from
  // before it did.
  const picked = selected ?? loaded[0];
  const model = picked?.identity.modelKey;
  const vision =
    model !== undefined &&
    (picked?.vision ?? (input.localVision?.modelKey === model && input.localVision.vision));
  return {
    family: 'local',
    connected,
    reason: connected ? null : (input.local.reason ?? 'connection-required'),
    models: loaded.map((choice) =>
      chatModel(choice.identity.modelKey, [], 'default', {
        label: choice.identity.displayName,
        source: 'live',
      }),
    ),
    defaultModel: connected ? (selected?.identity.modelKey ?? null) : null,
    remaining: remaining(input, 'local'),
    readAt: null,
    // The Local credential lives in memory only (ADR 0025), so every launch starts unconnected.
    // A runtime set up before keeps its rail row with Connect, so Local never drops off the rail
    // between launches. A machine that never set one up shows nothing.
    needsConnect: !open && input.local.endpoint !== null,
    lastTurnStats: lastTurnStats(input, 'local'),
    accepts: model === undefined ? null : [...(vision ? ['image/*'] : []), ...LOCAL_TEXT_TYPES],
  };
}

function entry(
  input: ChatCatalogInput,
  family: ChatFamily,
  available: boolean,
  reason: string | undefined,
  models: Model[],
  defaultModel: string | undefined,
): Entry {
  const windows = remaining(input, family);
  // Connect is explicit. A client found on the machine only makes the family available to
  // connect, and the rail and picker show Connect for it until the person presses it.
  const explicit = input.connectedOnce.includes(family);
  const awaiting = available && !explicit;
  const connected = available && explicit;
  return {
    family,
    connected,
    reason: connected ? null : awaiting ? 'connect-required' : (reason ?? 'not-configured'),
    models: [...new Map(models.map((model) => [model.model, model])).values()].slice(0, 64),
    defaultModel: connected ? (defaultModel ?? null) : null,
    remaining: windows,
    readAt: readAt(input, family),
    // A family whose quota was read before Connect shows its allowance on the rail while the
    // composer cannot use it yet. The Google reader waits for Connect, and the rail draws no
    // Google bars before it. A percent from before a reset says nothing about the account now,
    // so it does not count.
    needsConnect: awaiting || (!connected && windows.some((window) => window.percent !== null)),
    lastTurnStats: lastTurnStats(input, family),
    accepts: null,
  };
}

function credits(
  input: ChatCatalogInput,
  family: 'openai' | 'anthropic',
): { credits: ChatCredits | null; creditSpending: boolean } {
  const creditSpending = input.creditSpending?.[family] === true;
  if (family === 'anthropic') {
    const reading = input.credits?.anthropic;
    return {
      credits: reading
        ? {
            state: reading.extraUsage ? 'extra-usage-on' : 'extra-usage-off',
            balance: null,
            limitReached: false,
            observedAt: reading.observedAt,
          }
        : null,
      creditSpending,
    };
  }
  const reading = input.credits?.openai;
  if (!reading) return { credits: null, creditSpending };
  // A reached limit lifts at its reset. Without a reset time the reading stands until the next.
  const lifted = reading.resetsAt !== null && Date.parse(reading.resetsAt) <= input.nowMs;
  return {
    credits: {
      state: reading.state,
      balance: reading.balance,
      limitReached: reading.limitReached && !lifted,
      observedAt: reading.observedAt,
    },
    creditSpending,
  };
}

function chatModel(
  model: string,
  efforts: readonly string[],
  preferred: string,
  {
    label = model,
    hidden = false,
    source = 'live',
  }: Pick<Model, 'source'> & {
    label?: string;
    hidden?: boolean;
  } = {},
): Model {
  const known = [
    ...new Set(
      efforts.flatMap((value) => {
        const parsed = ChatEffortSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
  ].slice(0, 8);
  // A Default entry names no level, so the picker would say nothing. A model with levels lists
  // only the levels and preselects the one the client reports, else medium, else the first. A
  // model with none keeps the lone default, and the picker hides its effort control.
  const levels = known.filter((value) => value !== 'default');
  const list: ChatEffort[] = levels.length ? levels : ['default'];
  const wanted = ChatEffortSchema.safeParse(preferred);
  const preselected =
    wanted.success && list.includes(wanted.data)
      ? wanted.data
      : list.includes('medium')
        ? 'medium'
        : list[0];
  return {
    model,
    label,
    efforts: list,
    defaultEffort: preselected,
    ...(hidden ? { hidden } : {}),
    source,
  };
}

function remaining(input: ChatCatalogInput, family: ChatFamily): Entry['remaining'] {
  return input.windows
    .filter((window) => window.family === family)
    .map((window) => window.observation)
    .sort((left, right) => left.windowId.localeCompare(right.windowId))
    .slice(0, 8)
    .map((observation) => {
      const state = windowState(observation, { nowMs: input.nowMs, maxAgeMs: 300000 });
      // Past a reset the old percent says nothing about now.
      const current = state === 'fresh' || state === 'stale';
      return {
        windowId: observation.windowId,
        label: windowLabel(observation),
        percent:
          current && observation.remaining?.unit === 'percent' ? observation.remaining.value : null,
        resetsAt: observation.resetsAt,
        observedAt: observation.observedAt,
        // The scope tells a provider or pool window from one for a single model, which the id
        // alone cannot always do.
        ...(observation.semantics ? { scope: observation.semantics.scope } : {}),
      };
    });
}

/**
 * The period a window covers, as `five-hour` or `weekly`, so the rail can draw one bar for each.
 * Only a length the reading reports decides it, or an ID the family's own reader wrote from a
 * provider field that names the period: the Anthropic readers write five-hour, weekly and
 * weekly-<model>. The OpenAI client names its slots primary and secondary and does not say how
 * long either one is, and some plans have no five-hour limit, so a slot with no reported length
 * keeps its id.
 */
export function windowLabel(observation: CatalogObservation): string {
  const id = observation.windowId;
  const period = observation.semantics?.periodSeconds;
  if (period === 18_000) return 'five-hour';
  if (period === 604_800) return 'weekly';
  if (period !== undefined) return id;
  if (id === 'five-hour') return 'five-hour';
  if (id === 'weekly' || id.startsWith('weekly-')) return 'weekly';
  return id;
}

/**
 * When the family's reader last brought in a reading: the newest window it wrote. An Anthropic
 * window carries the receivedAt of its reading, and the other readers stamp every window of a
 * read with the time the read landed.
 */
function readAt(input: ChatCatalogInput, family: ChatFamily): string | null {
  let newest: string | null = null;
  for (const window of input.windows)
    if (
      window.family === family &&
      (newest === null || Date.parse(window.observation.observedAt) > Date.parse(newest))
    )
      newest = window.observation.observedAt;
  return newest;
}

/** The stats of the newest turn on the family that has them. A row it cannot read counts as none. */
// The model ID shape the picker takes when one is typed (desktop model-groups.ts).
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,199}$/;

/**
 * Model IDs this home finished a turn on for one family, newest first, with the efforts those
 * turns used. A model the client's list leaves out, such as an older one typed in, stays offered.
 */
function usedModels(
  input: ChatCatalogInput,
  family: ChatFamily,
): { model: string; efforts: string[] }[] {
  if (!input.turns) return [];
  try {
    const rows = input.turns
      .prepare(
        "SELECT json_extract(body,'$.selection.model') AS model, json_group_array(DISTINCT json_extract(body,'$.selection.effort')) AS efforts, MAX(json_extract(body,'$.startedAt')) AS at FROM chat_turns WHERE json_extract(body,'$.selection.family')=? AND json_extract(body,'$.state')='done' GROUP BY model ORDER BY at DESC LIMIT 32",
      )
      .all(family) as { model?: unknown; efforts?: unknown }[];
    return rows.flatMap((row) => {
      if (typeof row.model !== 'string' || !MODEL_ID.test(row.model)) return [];
      const efforts = (
        typeof row.efforts === 'string' ? (JSON.parse(row.efforts) as unknown[]) : []
      )
        .filter(
          (value): value is string =>
            typeof value === 'string' &&
            value !== 'default' &&
            ChatEffortSchema.safeParse(value).success,
        )
        .slice(0, 7);
      return [{ model: row.model, efforts }];
    });
  } catch {
    return [];
  }
}

function lastTurnStats(input: ChatCatalogInput, family: ChatFamily): ChatTurnStats | null {
  if (!input.turns) return null;
  try {
    const row = input.turns
      .prepare(
        "SELECT json_extract(body,'$.stats') AS stats FROM chat_turns WHERE json_extract(body,'$.selection.family')=? AND json_type(body,'$.stats')='object' ORDER BY json_extract(body,'$.startedAt') DESC LIMIT 1",
      )
      .get(family) as { stats?: unknown } | undefined;
    if (typeof row?.stats !== 'string') return null;
    const parsed = ChatTurnStatsSchema.safeParse(JSON.parse(row.stats));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
