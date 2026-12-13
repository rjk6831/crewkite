import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type ChatCatalogRead,
  type ChatCrew,
  ChatCrewSchema,
  ChatFlightModeSchema,
  type ChatModelSelection,
  ChatPermissionPolicySchema,
  crewBuilders,
  type SavedCrew,
  SavedCrewSchema,
  type SavedCrewsRead,
} from '@crewkite/contracts';
import {
  deleteCrew,
  loadCrews,
  readCrewLoad,
  reloadCrews,
  saveCrew,
  setDefaultCrew,
} from './crew-store.ts';
import {
  addBuilder,
  applyDraft,
  builderPlace,
  choiceNamed,
  clearLegacyCrews,
  composerPick,
  crewChoicePatch,
  crewChoices,
  crewForProject,
  crewFromPreset,
  crewNameProblem,
  type DraftSettings,
  draftConfigure,
  draftSettings,
  familyModel,
  firstAnswer,
  flightModeInfo,
  flightModes,
  flightPreset,
  permissionInfo,
  permissionPolicies,
  preferredSelection,
  readCrewPresets,
  readDefaultCrew,
  readLegacyCrews,
  readSavedCrews,
  readSettingsProject,
  readSettingsSection,
  readThreadDefaults,
  removeBuilder,
  renameBuilder,
  setSavedCrews,
  startCrew,
  tieredSteps,
  writeCrewPresets,
  writeFamilyDefault,
  writeProjectCrew,
  writeSettingsProject,
  writeSettingsSection,
  writeThreadDefaults,
} from './preferences.ts';
import { settingsPlaceOnOpen, settingsProject } from './settings-tabs.ts';

const NOW = Date.parse('2026-10-23T12:00:00.000Z');
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const window = (windowId: string, percent: number | null, resetsAt: string | null) => ({
  windowId,
  label: windowId,
  percent,
  resetsAt,
  observedAt: at(-1),
});
const models = [
  {
    model: 'large-1',
    label: 'Large 1',
    efforts: ['low', 'high'] as const,
    defaultEffort: 'low' as const,
  },
];
const entry = (
  family: 'openai' | 'anthropic' | 'google' | 'local',
  connected: boolean,
  remaining: ReturnType<typeof window>[],
) => ({
  family,
  connected,
  reason: null,
  models: connected ? models.map((model) => ({ ...model, efforts: [...model.efforts] })) : [],
  defaultModel: connected ? 'large-1' : null,
  remaining,
  accepts: null,
});

test('saved thread defaults and crew presets survive bad storage and apply only to connected, listed models', () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const catalog: ChatCatalogRead = {
    families: [entry('openai', true, []), entry('anthropic', false, [])],
  };
  const none = { selection: null, permissionPolicy: 'ask', handoffMode: 'most-left' };
  assert.deepEqual(readThreadDefaults(store), none);
  values.set('crewkite-thread-defaults-v1', '{not json');
  assert.deepEqual(readThreadDefaults(store), none);
  assert.deepEqual(readThreadDefaults(null), none);
  // Even spend was first saved as balanced.
  values.set('crewkite-thread-defaults-v1', '{"handoffMode":"balanced"}');
  assert.equal(readThreadDefaults(store).handoffMode, 'even-spend');

  writeThreadDefaults(
    {
      selection: { family: 'openai', model: 'large-1', effort: 'medium' },
      permissionPolicy: 'allow-edits',
      handoffMode: 'most-left',
    },
    store,
  );
  assert.equal(readThreadDefaults(store).permissionPolicy, 'allow-edits');
  // Medium is not offered for this model, so the model's own default effort replaces it.
  assert.deepEqual(preferredSelection(catalog, store), {
    family: 'openai',
    model: 'large-1',
    effort: 'low',
  });
  writeThreadDefaults(
    {
      selection: { family: 'anthropic', model: 'large-1', effort: 'low' },
      permissionPolicy: 'ask',
      handoffMode: 'most-left',
    },
    store,
  );
  assert.equal(preferredSelection(catalog, store), null);

  // A family's default model survives a reload. Once the family stops listing it, the catalog's
  // default takes over, also for a thread default whose own model is gone.
  const openai = catalog.families[0];
  const larger = {
    ...openai,
    models: [...openai.models, { ...openai.models[0], model: 'large-2' }],
  };
  writeFamilyDefault('openai', 'large-2', store);
  assert.equal(familyModel(larger, store), 'large-2');
  assert.equal(familyModel(openai, store), 'large-1');
  writeThreadDefaults(
    {
      selection: { family: 'openai', model: 'large-9', effort: 'high' },
      permissionPolicy: 'ask',
      handoffMode: 'most-left',
    },
    store,
  );
  assert.deepEqual(preferredSelection(catalog, store), {
    family: 'openai',
    model: 'large-1',
    effort: 'high',
  });

  // A preset puts the reviewer and the challenger on other connected families, the best ranked
  // first, and the fixer on the builder. A pin applies only while its family lists the model.
  const three: ChatCatalogRead = {
    families: [
      entry('openai', true, [window('weekly', 30, at(600))]),
      entry('anthropic', true, [window('weekly', 80, at(600))]),
      entry('google', true, [window('weekly', 50, at(600))]),
    ],
  };
  const roles = (crew: ReturnType<typeof crewFromPreset>) =>
    crew?.members.map(({ role, selection }) => `${role}:${selection.family}`);
  const [, tandem, full] = readCrewPresets(store);
  assert.deepEqual(roles(crewFromPreset(full, three, null, 'most-left', NOW, store)), [
    'builder:openai',
    'reviewer:anthropic',
    'challenger:google',
    'fixer:openai',
    'orchestrator:openai',
  ]);
  // Solo and Tandem leave the orchestrator out.
  const [solo] = readCrewPresets(store);
  assert.deepEqual(roles(crewFromPreset(solo, three, null, 'most-left', NOW, store)), [
    'builder:openai',
  ]);
  assert.deepEqual(roles(crewFromPreset(tandem, three, null, 'most-left', NOW, store)), [
    'builder:openai',
    'reviewer:anthropic',
  ]);
  const lone: ChatCatalogRead = { families: [entry('openai', true, [])] };
  assert.deepEqual(roles(crewFromPreset(tandem, lone, null, 'most-left', NOW, store)), [
    'builder:openai',
    'reviewer:openai',
  ]);
  const pinned = { family: 'google' as const, model: 'large-1', effort: 'low' as const };
  writeCrewPresets(
    readCrewPresets(store).map((preset) =>
      preset.name === 'Tandem'
        ? { ...preset, members: [preset.members[0], { role: 'reviewer', selection: pinned }] }
        : preset,
    ),
    store,
  );
  const repinned = readCrewPresets(store)[1];
  assert.deepEqual(roles(crewFromPreset(repinned, three, null, 'most-left', NOW, store)), [
    'builder:openai',
    'reviewer:google',
  ]);
  assert.deepEqual(roles(crewFromPreset(repinned, lone, null, 'most-left', NOW, store)), [
    'builder:openai',
    'reviewer:openai',
  ]);
  assert.equal(crewFromPreset(repinned, { families: [] }, null, 'most-left', NOW, store), null);
});

test('a preset carries each pinned effort into the crew and drops an effort the model no longer offers', () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const catalog: ChatCatalogRead = {
    families: [entry('openai', true, []), entry('anthropic', true, [])],
  };
  const pin = (builder: 'low' | 'high' | 'medium', reviewer: 'low' | 'high' | 'medium') =>
    writeCrewPresets(
      readCrewPresets(store).map((preset) =>
        preset.name === 'Tandem'
          ? {
              ...preset,
              members: [
                {
                  role: 'builder',
                  selection: { family: 'openai', model: 'large-1', effort: builder },
                },
                {
                  role: 'reviewer',
                  selection: { family: 'anthropic', model: 'large-1', effort: reviewer },
                },
              ],
            }
          : preset,
      ),
      store,
    );
  const efforts = () => {
    const tandem = readCrewPresets(store).find((p) => p.name === 'Tandem');
    assert.ok(tandem);
    return crewFromPreset(tandem, catalog, null, 'most-left', NOW, store)?.members.map(
      ({ role, selection }) => `${role}:${selection.effort}`,
    );
  };
  pin('high', 'high');
  assert.deepEqual(efforts(), ['builder:high', 'reviewer:high']);
  // The test models offer low and high only, so a saved medium becomes the default, low.
  pin('high', 'medium');
  assert.deepEqual(efforts(), ['builder:high', 'reviewer:low']);
});

test('the tiered preset follows the picked model and raises effort for a third family', () => {
  const choice = crewChoices(null).find(({ id }) => id === 'preset:Full crew tiered');
  assert.ok(choice);
  assert.ok(choice.template.members.every(({ selection }) => selection === null));
  const catalog: ChatCatalogRead = {
    families: [entry('openai', true, []), entry('anthropic', true, []), entry('google', true, [])],
  };
  for (const family of catalog.families) {
    family.models[0].efforts = ['low', 'medium', 'high', 'xhigh'];
  }
  for (const count of [3, 2]) {
    const connected = { families: catalog.families.slice(0, count) };
    const initial = startCrew(draftSettings(null), choice, connected, null, false);
    const picked = { family: 'anthropic', model: 'large-1', effort: 'low' } as const;
    const draft = composerPick(initial, picked, { choice, catalog: connected });
    const crew = ChatCrewSchema.parse(draft.crew);
    assert.equal(crew.tiered, true);
    assert.deepEqual(draft.selection, { ...picked, effort: 'medium' });
    assert.deepEqual(crewBuilders(crew), [
      { name: 'Regular', selection: draft.selection },
      { name: 'Heavy', selection: { ...picked, effort: 'high' } },
    ]);
    if (count === 2) {
      const challenger = crew.members.find((member) => member.role === 'challenger');
      assert.equal(challenger?.selection.family, 'openai');
    }
    const steps = Object.fromEntries(tieredSteps(crew, connected));
    assert.equal(steps['Slice review'], 'medium');
    assert.equal(steps['Final review'], 'xhigh');
    assert.equal(steps.Challenge, count === 3 ? 'xhigh' : 'high');
  }
  for (const family of catalog.families) family.models[0].efforts = ['medium', 'high', 'max'];
  const next = startCrew(draftSettings(null), choice, catalog, null, false);
  const resolved = Object.fromEntries(tieredSteps(ChatCrewSchema.parse(next.crew), catalog));
  assert.equal(resolved['Final review'], 'max');
  assert.equal(resolved.Challenge, 'max');
});

test('Balanced and Glide start the Solo crew on a thread with none, and keep a crew the thread has', () => {
  assert.equal(flightPreset(false, 'balanced'), 'Solo');
  assert.equal(flightPreset(false, 'glide'), 'Solo');
  assert.equal(flightPreset(false, 'manual'), null);
  assert.equal(flightPreset(true, 'glide'), null);
});

// Claim: a new thread's side panel follows the controller's rules before the thread exists, and
// the first send applies only what differs from a just created thread.
test('new thread settings follow the controller rules and configure only what changed', () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const fresh = draftSettings(store);
  assert.deepEqual(draftConfigure(fresh), []);
  writeThreadDefaults(
    { selection: null, permissionPolicy: 'allow-edits', handoffMode: 'even-spend' },
    store,
  );
  const saved = draftSettings(store);
  assert.deepEqual(draftConfigure(saved), [
    { permissionPolicy: 'allow-edits', handoffMode: 'even-spend' },
  ]);
  const selection = { family: 'openai', model: 'large-1', effort: 'low' } as const;
  const crew = { name: 'Solo', members: [{ role: 'builder' as const, selection }] };
  // No crew keeps the thread manual.
  assert.equal(applyDraft(fresh, { flightMode: 'glide' }).flightMode, 'manual');
  // Entering Glide turns automatic handoff on, and turning it off afterwards takes a second call.
  const glide = applyDraft(fresh, { crew, flightMode: 'glide', selection });
  assert.equal(glide.autoHandoff, true);
  assert.deepEqual(glide.selection, selection);
  assert.deepEqual(draftConfigure(glide), [{ selection, crew, flightMode: 'glide' }]);
  const off = applyDraft(glide, { autoHandoff: false });
  assert.deepEqual(draftConfigure(off), [
    { selection, crew, flightMode: 'glide' },
    { autoHandoff: false },
  ]);
  // Clearing the crew goes back to manual.
  assert.equal(applyDraft(glide, { crew: null }).flightMode, 'manual');
  assert.deepEqual(draftConfigure(applyDraft(fresh, { autoHandoff: true })), [
    { autoHandoff: true },
  ]);
  // The starting chip names who answers the first message: the orchestrator when the crew has one
  // and the thread runs on its own, else the builder on the model the message went to (H3).
  const planner = { family: 'anthropic', model: 'opus', effort: 'medium' } as const;
  const planned = {
    name: 'Full crew',
    members: [
      { role: 'builder' as const, selection },
      { role: 'orchestrator' as const, selection: planner },
    ],
  };
  assert.deepEqual(firstAnswer({ crew: planned, flightMode: 'glide' }, selection), {
    ...planner,
    role: 'orchestrator',
  });
  assert.deepEqual(firstAnswer({ crew: planned, flightMode: 'manual' }, selection), {
    ...selection,
    role: 'assistant',
  });
  assert.deepEqual(firstAnswer({ crew, flightMode: 'balanced' }, selection), {
    ...selection,
    role: 'assistant',
  });
  assert.equal(firstAnswer({ crew: null, flightMode: 'manual' }, null), null);
});

// Claim: on a new thread the composer pick is the builder. While the crew is the automatic one its
// unpinned roles are assigned around that pick, whether the pick came before the crew or after. A
// crew the person picked takes only the new builder.
test('a new thread keeps its composer and builder on the selected model and effort', () => {
  const high = { family: 'google', model: 'large-1', effort: 'high' } as const;
  const low = { family: 'openai', model: 'large-1', effort: 'low' } as const;
  const template = {
    name: 'Pinned',
    members: [
      { role: 'builder' as const, selection: high, allowSubagents: false },
      { role: 'reviewer' as const, selection: null },
      { role: 'fixer' as const, selection: null },
    ],
  };
  const catalog: ChatCatalogRead = {
    families: [entry('openai', true, []), entry('google', true, [])],
  };
  const choice = { template, flightMode: 'balanced' as const };
  const fresh = draftSettings(null);
  const automatic = startCrew(fresh, choice, catalog, null, false);
  const selections = (draft: DraftSettings) =>
    draft.crew?.members.map((member) => member.selection);
  assert.deepEqual(automatic.selection, high);
  assert.deepEqual(selections(automatic), [high, low, high]);
  const pickedBeforeCrew = startCrew(
    applyDraft(fresh, { selection: low }),
    choice,
    catalog,
    low,
    true,
  );
  const pickedAfterCrew = composerPick(automatic, low, { choice, catalog });
  const expectedCrew = {
    name: 'Pinned',
    members: [
      { role: 'builder', selection: low, allowSubagents: false },
      { role: 'reviewer', selection: { ...high, effort: 'low' } },
      { role: 'fixer', selection: low },
    ],
  };
  for (const draft of [pickedBeforeCrew, pickedAfterCrew]) {
    assert.deepEqual(draftConfigure(draft), [
      { selection: low, crew: expectedCrew, flightMode: 'balanced' },
    ]);
  }
  assert.deepEqual(selections(composerPick(automatic, low, null)), [low, low, high]);
});

test('an automatic crew ranks unpinned roles around the composer pick', () => {
  const model = (family: 'openai' | 'anthropic' | 'google') =>
    ({ family, model: 'large-1', effort: 'high' }) as const;
  const openai = model('openai');
  const anthropic = model('anthropic');
  const google = model('google');
  const catalog: ChatCatalogRead = {
    families: [entry('openai', true, []), entry('anthropic', true, []), entry('google', true, [])],
  };
  const template = {
    name: 'Pinned',
    members: [
      { role: 'builder' as const, selection: openai, allowSubagents: false },
      { role: 'reviewer' as const, selection: null },
      { role: 'challenger' as const, selection: null },
      { role: 'fixer' as const, selection: google },
    ],
  };
  const fresh = draftSettings(null);
  const start = (selection: ChatModelSelection) => {
    const draft = applyDraft(fresh, { selection });
    return startCrew(draft, { template, flightMode: 'balanced' }, catalog, selection, true);
  };
  const preferred = start(anthropic);
  assert.deepEqual(preferred.crew?.members, [
    { role: 'builder', selection: anthropic, allowSubagents: false },
    { role: 'reviewer', selection: { ...openai, effort: 'low' } },
    { role: 'challenger', selection: { ...google, effort: 'low' } },
    { role: 'fixer', selection: google },
  ]);
  assert.deepEqual(preferred.selection, anthropic);
  // A model ID the catalog does not list, typed in the composer, still builds.
  const typed = { ...anthropic, model: 'typed-id', effort: 'default' } as const;
  assert.deepEqual(start(typed).selection, typed);
  assert.deepEqual(
    start(typed).crew?.members.map((member) => member.selection),
    [typed, { ...openai, effort: 'low' }, { ...google, effort: 'low' }, google],
  );
  assert.deepEqual(start({ ...anthropic, effort: 'medium' }).selection, {
    ...anthropic,
    effort: 'low',
  });
});

// Claim: saved crews from the controller list with the presets in one set of choices, one of them
// is the default for new threads, a project can start with its own, and a default the list no
// longer holds falls back to Solo.
test('saved crews join the presets, one is the default, and a missing one falls back to Solo', (t) => {
  t.after(() => setSavedCrews(null));
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  setSavedCrews(null);
  assert.deepEqual(
    crewChoices(store).map((choice) => choice.id),
    ['preset:Solo', 'preset:Tandem', 'preset:Full crew', 'preset:Full crew tiered'],
  );
  assert.equal(readDefaultCrew(store), 'preset:Solo');
  const pinned = { family: 'openai', model: 'large-1', effort: 'high' } as const;
  setSavedCrews({
    crews: [
      {
        id: 'crew-a',
        name: 'Review heavy',
        members: [
          { role: 'builder', selection: pinned, allowSubagents: false },
          { role: 'challenger', selection: null },
        ],
        flightMode: 'glide',
      },
    ],
    defaultCrew: 'saved:crew-a',
    imported: true,
  });
  const saved = crewChoices(store)[4];
  assert.equal(saved.id, 'saved:crew-a');
  assert.equal(saved.flightMode, 'glide');
  assert.equal(saved.hint, 'Builder, Challenger. Glide.');
  // A saved crew builds a thread crew the same way a preset does, its pins included.
  const catalog: ChatCatalogRead = {
    families: [entry('openai', true, []), entry('anthropic', true, [])],
  };
  const crew = crewFromPreset(saved.template, catalog, null, 'most-left', NOW, store);
  assert.equal(crew?.name, 'Review heavy');
  assert.deepEqual(crew?.members[0], { role: 'builder', selection: pinned, allowSubagents: false });
  assert.equal(crew?.members[1].selection.family, 'anthropic');
  // Picking it on a thread moves the thread to the builder's model and brings Glide.
  const patch = crewChoicePatch(
    saved,
    catalog,
    { selection: null, handoffMode: 'most-left' },
    NOW,
    store,
  );
  assert.equal(patch?.crew.name, 'Review heavy');
  assert.deepEqual(patch?.selection, pinned);
  assert.equal(patch?.flightMode, 'glide');

  assert.equal(readDefaultCrew(store), 'saved:crew-a');
  assert.equal(crewForProject('prj-1', store).id, 'saved:crew-a');
  writeProjectCrew('prj-1', 'preset:Tandem', store);
  assert.equal(crewForProject('prj-1', store).id, 'preset:Tandem');
  assert.equal(crewForProject('prj-2', store).id, 'saved:crew-a');
  writeProjectCrew('prj-1', null, store);
  assert.equal(crewForProject('prj-1', store).id, 'saved:crew-a');

  // Names are unique across presets and saved crews, and an edit may keep its own name.
  assert.equal(crewNameProblem(' ', [], null), 'Name the crew.');
  assert.equal(crewNameProblem('tandem', [], null), 'Another crew has this name.');
  const list = readSavedCrews();
  assert.equal(crewNameProblem('review HEAVY', list, null), 'Another crew has this name.');
  assert.equal(crewNameProblem('Review heavy', list, 'crew-a'), null);

  // A default naming a crew the list no longer holds reads as Solo.
  setSavedCrews({ crews: [], defaultCrew: 'saved:crew-a', imported: true });
  assert.equal(readDefaultCrew(store), 'preset:Solo');
});

// Claim: every crew editor adds, renames and removes named builders through the same functions,
// and an edit either keeps a crew the contract accepts or returns the contract's own refusal. A
// crew of two names both builders, so the first one added names the builder member too. An edit
// from a row drawn before the last edit landed finds the same builder, or none once it is gone.
test('named builder edits keep a crew the contract accepts and refuse a bad name in its words', () => {
  const openai = { family: 'openai', model: 'large-1', effort: 'low' } as const;
  const google = { ...openai, family: 'google' } as const;
  const solo: ChatCrew = {
    name: 'Solo',
    members: [
      { role: 'builder', selection: openai },
      { role: 'reviewer', selection: google },
    ],
  };
  const names = (crew: ChatCrew) => crewBuilders(crew).map(({ name }) => name);
  const two = addBuilder(solo, google);
  assert.deepEqual(names(two), ['Builder 1', 'Builder 2']);
  const three = addBuilder(renameBuilder(two, 'member', ' Ada ').crew, google);
  assert.deepEqual(names(three), ['Ada', 'Builder 2', 'Builder 1']);
  assert.equal(addBuilder(three, google), three, 'a crew holds three builders at most');
  for (const crew of [two, three]) assert.equal(ChatCrewSchema.safeParse(crew).success, true);
  const refusals: [Parameters<typeof renameBuilder>[1], string, string][] = [
    [
      0,
      '2nd',
      'A builder name starts with a letter and holds letters, digits, spaces and hyphens.',
    ],
    [0, 'Fixer', 'A builder cannot be named fixer.'],
    [1, 'ADA', 'Each builder needs its own name.'],
    ['member', '', 'Name the builder when the crew has more than one.'],
  ];
  for (const [slot, name, problem] of refusals)
    assert.equal(renameBuilder(three, slot, name).problem, problem, `${slot} as ${name}`);
  const shown = ['Builder 2', 'Builder 1'];
  const removed = removeBuilder(three, 0);
  const renamed = renameBuilder(three, 0, 'Grace').crew;
  assert.deepEqual(
    [
      builderPlace(shown, 1, removed),
      builderPlace(shown, 0, removed),
      builderPlace(shown, 0, renamed),
    ],
    [0, -1, 0],
  );
  // Without named builders the key goes, and only then can the builder go unnamed again.
  const alone = removeBuilder(removeBuilder(three, 1), 0);
  assert.equal('builders' in alone, false);
  assert.deepEqual(renameBuilder(alone, 'member', '  '), { crew: solo, problem: null });
});

// Claim: named builders reach a thread's crew from a preset and from a saved crew. A pinned one
// keeps its model and effort, and one left on its automatic choice takes the best ranked family no
// other builder holds, a pin listed after it included. A preset's builders survive storage, and a
// hand edit that breaks the crew rules drops them whole, so the preset still starts with its one
// builder.
test('named builders of a preset or saved crew reach the thread crew, and a broken entry drops whole', (t) => {
  t.after(() => setSavedCrews(null));
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const three: ChatCatalogRead = {
    families: [
      entry('openai', true, [window('weekly', 30, at(600))]),
      entry('anthropic', true, [window('weekly', 80, at(600))]),
      entry('google', true, [window('weekly', 50, at(600))]),
    ],
  };
  const pinned = { family: 'google', model: 'large-1', effort: 'high' } as const;
  // Anthropic ranks next after the builder's family, so the automatic builder would take it.
  const opus = { family: 'anthropic', model: 'large-1', effort: 'high' } as const;
  const [solo] = readCrewPresets(store);
  writeCrewPresets(
    readCrewPresets(store).map((preset) =>
      preset.name === 'Solo' ? addBuilder(addBuilder(preset, null), opus) : preset,
    ),
    store,
  );
  const crew = crewFromPreset(readCrewPresets(store)[0], three, null, 'most-left', NOW, store);
  assert.equal(ChatCrewSchema.safeParse(crew).success, true);
  const line = ({ name, selection }: { name: string | null; selection: ChatModelSelection }) =>
    `${name}:${selection.family}:${selection.effort}`;
  assert.deepEqual(crew && crewBuilders(crew).map(line), [
    'Builder 1:openai:low',
    'Builder 2:google:low',
    'Builder 3:anthropic:high',
  ]);
  values.set(
    'crewkite-crew-builders-v1',
    JSON.stringify({ Solo: { builders: [{ name: 'Ada', selection: null }] } }),
  );
  assert.deepEqual(readCrewPresets(store)[0], solo);
  const saved = SavedCrewSchema.parse({
    id: 'crew-b',
    name: 'Side by side',
    members: [{ role: 'builder', name: 'Ada', selection: null }],
    builders: [{ name: 'Grace', selection: pinned }],
    flightMode: 'glide',
  });
  setSavedCrews({ crews: [saved], defaultCrew: 'preset:Solo', imported: true });
  const choice = crewChoices(store).find(({ id }) => id === 'saved:crew-b');
  assert.equal(choice?.hint, '2 builders. Glide.');
  const fromSaved = choice && crewFromPreset(choice.template, three, null, 'most-left', NOW, store);
  assert.deepEqual(fromSaved && crewBuilders(fromSaved).map(line), [
    'Ada:openai:low',
    'Grace:google:high',
  ]);
});

// Claim: Tandem was named Pair before 0.1.0. Pins, project crews, a window's old default and a
// thread crew saved under Pair read as Tandem, and a pin saved as Tandem wins over one left as Pair.
test('data saved under the Pair preset name reads as Tandem', (t) => {
  t.after(() => setSavedCrews(null));
  setSavedCrews(null);
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const local = { family: 'local', model: 'fixture-local', effort: 'default' } as const;
  values.set('crewkite-crew-presets-v1', JSON.stringify({ Pair: { reviewer: local } }));
  values.set('crewkite-crew-subagents-v1', JSON.stringify({ Pair: { reviewer: false } }));
  values.set('crewkite-project-crews-v1', JSON.stringify({ 'prj-1': 'preset:Pair' }));
  values.set('crewkite-default-crew-v1', JSON.stringify('preset:Pair'));
  const tandem = () => readCrewPresets(store).find((preset) => preset.name === 'Tandem');
  assert.deepEqual(tandem()?.members[1], {
    role: 'reviewer',
    selection: local,
    allowSubagents: false,
  });
  assert.equal(crewForProject('prj-1', store).id, 'preset:Tandem');
  assert.equal(readLegacyCrews(store).defaultCrew, 'preset:Tandem');
  assert.equal(choiceNamed(crewChoices(store), 'Pair')?.id, 'preset:Tandem');
  const openai = { family: 'openai', model: 'large-1', effort: 'high' } as const;
  values.set(
    'crewkite-crew-presets-v1',
    JSON.stringify({ Pair: { reviewer: local }, Tandem: { reviewer: openai } }),
  );
  assert.deepEqual(tandem()?.members[1].selection, openai);
});

// Claim: the crews this window kept before the controller held them read once, whole entries
// only, and move to the controller on the first launch. Their keys go after the controller holds
// them, and later launches send nothing. Each change takes the list the controller answers with.
test('crews kept in the window move to the controller once and every change goes through it', async (t) => {
  t.after(() => setSavedCrews(null));
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  values.set(
    'crewkite-saved-crews-v1',
    JSON.stringify([
      {
        id: 'crew-a',
        name: ' Review heavy ',
        // Saved out of order: the roles read back in crew order.
        members: [{ role: 'challenger' }, { role: 'builder', allowSubagents: false }],
        flightMode: 'glide',
      },
      { id: 'crew-b', name: 'No builder', members: [{ role: 'reviewer' }], flightMode: 'manual' },
      { id: 'Bad id!', name: 'X', members: [{ role: 'builder' }] },
    ]),
  );
  values.set('crewkite-default-crew-v1', JSON.stringify('saved:crew-a'));
  const kept = values.get('crewkite-saved-crews-v1') ?? '';
  assert.deepEqual(readLegacyCrews(store), {
    crews: [
      {
        id: 'crew-a',
        name: 'Review heavy',
        members: [
          { role: 'builder', selection: null, allowSubagents: false },
          { role: 'challenger', selection: null },
        ],
        flightMode: 'glide',
      },
    ],
    defaultCrew: 'saved:crew-a',
  });
  values.set('crewkite-saved-crews-v1', '{not json');
  assert.deepEqual(readLegacyCrews(store).crews, []);
  values.set('crewkite-saved-crews-v1', kept);

  // A controller that holds the list, as the real one does, and records each command.
  const sent: { command: string; payload: Record<string, unknown> }[] = [];
  let held: SavedCrewsRead = { crews: [], defaultCrew: 'preset:Solo', imported: false };
  const source = {
    command: async (input: unknown) => {
      const { command, payload } = input as (typeof sent)[number];
      sent.push({ command, payload });
      if (command === 'ImportSavedCrews' && !held.imported)
        held = {
          crews: payload.crews as SavedCrew[],
          defaultCrew: (payload.defaultCrew as string) ?? held.defaultCrew,
          imported: true,
        };
      if (command === 'SaveCrew')
        held = { ...held, crews: [...held.crews, payload.crew as SavedCrew] };
      if (command === 'SetDefaultCrew') held = { ...held, defaultCrew: payload.id as string };
      if (command === 'DeleteCrew')
        held = {
          ...held,
          crews: held.crews.filter((crew) => crew.id !== payload.id),
          defaultCrew:
            held.defaultCrew === `saved:${payload.id}` ? 'preset:Solo' : held.defaultCrew,
        };
      return { outcome: 'applied', data: { kind: 'saved-crews', ...structuredClone(held) } };
    },
  } as never;
  await loadCrews(source, store);
  assert.deepEqual(
    sent.map(({ command }) => command),
    ['ReadSavedCrews', 'ImportSavedCrews'],
  );
  assert.equal(values.has('crewkite-saved-crews-v1'), false);
  assert.equal(values.has('crewkite-default-crew-v1'), false);
  assert.equal(readDefaultCrew(store), 'saved:crew-a');
  assert.deepEqual(
    readSavedCrews().map(({ name }) => name),
    ['Review heavy'],
  );
  sent.length = 0;
  await loadCrews(source, store);
  assert.deepEqual(
    sent.map(({ command }) => command),
    ['ReadSavedCrews'],
  );

  await saveCrew({
    id: 'crew-c',
    name: 'Quick',
    members: [{ role: 'builder', selection: null }],
    flightMode: 'manual',
  });
  await setDefaultCrew('saved:crew-c');
  assert.equal(readDefaultCrew(store), 'saved:crew-c');
  await deleteCrew('crew-c');
  assert.equal(readDefaultCrew(store), 'preset:Solo');
  assert.deepEqual(
    readSavedCrews().map(({ id }) => id),
    ['crew-a'],
  );

  // A failed read is kept for Settings to show, and trying again reads from the same controller.
  let fail = true;
  const flaky = {
    command: async (input: unknown) => {
      if (fail) throw new Error('The controller did not answer.');
      return (source as { command: (input: unknown) => Promise<unknown> }).command(input);
    },
  } as never;
  await assert.rejects(loadCrews(flaky, store));
  assert.deepEqual(readCrewLoad(), { state: 'failed', message: 'The controller did not answer.' });
  fail = false;
  await reloadCrews();
  assert.deepEqual(readCrewLoad(), { state: 'loaded' });
  clearLegacyCrews(store);
});

test('every flight mode and permission policy has a title and a tooltip text', () => {
  const groups: {
    values: readonly string[];
    entries: { id: string; label: string; title: string }[];
    info: Record<string, { name: string; text: string }>;
  }[] = [
    { values: ChatFlightModeSchema.options, entries: flightModes, info: flightModeInfo },
    {
      values: ChatPermissionPolicySchema.options,
      entries: permissionPolicies,
      info: permissionInfo,
    },
  ];
  for (const { values, entries, info } of groups)
    for (const value of values) {
      const entry = entries.find(({ id }) => id === value);
      assert.ok(entry?.label.trim(), `${value} has a label`);
      assert.ok(entry?.title.trim(), `${value} has a title`);
      assert.ok(info[value]?.name.trim(), `${value} has a tooltip name`);
      assert.ok(info[value]?.text.trim(), `${value} has a tooltip text`);
    }
});

test("Settings opens on a link's section first, then the stored section, then Providers, on the kept project while it exists", () => {
  // A link names the section whose panel holds its card, or nothing when the card is not on the
  // page. A stored value from the build with five tabs opens the section that took its cards.
  const cases: { linked: string | null; stored: string | null; opens: string }[] = [
    { linked: 'context', stored: 'general', opens: 'project/context' },
    { linked: 'crews', stored: 'usage', opens: 'app/crews' },
    { linked: 'harness', stored: null, opens: 'project/harness' },
    { linked: 'gone', stored: 'rules', opens: 'app/rules' },
    { linked: null, stored: 'usage', opens: 'project/usage' },
    { linked: null, stored: 'project', opens: 'project/harness' },
    { linked: null, stored: 'design', opens: 'project/context' },
    { linked: null, stored: 'tools', opens: 'app/tools' },
    { linked: null, stored: 'app', opens: 'app/providers' },
    { linked: null, stored: null, opens: 'app/providers' },
  ];
  const opened = (linked: string | null, stored: string | null) => {
    const { scope, section } = settingsPlaceOnOpen(linked, stored);
    return `${scope}/${section}`;
  };
  for (const { linked, stored, opens } of cases)
    assert.equal(opened(linked, stored), opens, `${linked} over ${stored}`);
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  writeSettingsSection('rules', store);
  assert.equal(opened(null, readSettingsSection(store)), 'app/rules', 'a reload keeps the place');
  // The Project scope shows the project picked last, and the first one once that is gone.
  const projects = [{ id: 'prj_a' }, { id: 'prj_b' }];
  const picks: { list: { id: string }[]; stored: string | null; shows: string }[] = [
    { list: projects, stored: 'prj_b', shows: 'prj_b' },
    { list: projects, stored: 'prj_gone', shows: 'prj_a' },
    { list: projects, stored: null, shows: 'prj_a' },
    { list: [], stored: 'prj_b', shows: '' },
  ];
  for (const { list, stored, shows } of picks)
    assert.equal(settingsProject(list, stored), shows, `${stored} among ${list.length}`);
  writeSettingsProject('prj_b', store);
  assert.equal(settingsProject(projects, readSettingsProject(store)), 'prj_b', 'a visit keeps it');
});
