import type { WorkspaceState } from '@crewkite/contracts';
import { ArrowLeft } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CaptainCard } from '../captain/captain-card.tsx';
import { moveTabFocus } from '../components.tsx';
import { useDesignSystems } from '../design/context.ts';
import { DesignSystemCard } from '../design/system-card.tsx';
import { GraphsCard, useRecipeGraphs } from '../graphs/graphs-card.tsx';
import { LandingCard } from '../landing/landing-card.tsx';
import type { RecipesView } from '../recipes/recipes-page.tsx';
import { Select } from '../select.tsx';
import type { Workspace } from '../source.ts';
import { projectUsagePresentation, RAIL_LINES } from '../usage-presentation.ts';
import { CrewsCard } from './crews-card.tsx';
import { ExtensionsCard } from './extensions-card.tsx';
import { FeedbackCard } from './feedback-card.tsx';
import { GeneralCard } from './general-card.tsx';
import { McpCard } from './mcp-card.tsx';
import { NotesCard } from './notes-card.tsx';
import {
  readSettingsProject,
  readSettingsSection,
  writeSettingsProject,
  writeSettingsSection,
} from './preferences.ts';
import { ProjectUsageCard } from './project-usage-card.tsx';
import { PromptsCard } from './prompts-card.tsx';
import { ApiCapCard } from './provider-accounts.tsx';
import { useProviderActions } from './provider-actions.ts';
import { ProviderCardFor } from './provider-cards.tsx';
import {
  firstSection,
  onSettingsSection,
  SETTINGS_SCOPES,
  type SettingsScope,
  type SettingsSection,
  settingsPlace,
  settingsPlaceOnOpen,
  settingsProject,
  takeSettingsSection,
} from './settings-tabs.ts';
import { SetupCard } from './setup-card.tsx';
import { useCatalog, useClock } from './use-catalog.ts';
import { WebhookCard } from './webhook-card.tsx';
import { WritingRulesCard } from './writing-rules-card.tsx';
import './settings.css';

// The section whose panel holds the element with this id, read from the page.
const panelOf = (id: string) =>
  document.getElementById(id)?.closest('[data-section]')?.getAttribute('data-section') ?? null;

// Every panel stays drawn and only the open one shows, so a draft typed in a card survives a
// switch of section or scope, including one a link makes.
function Panel({
  id,
  open,
  children,
}: {
  id: SettingsSection;
  open: SettingsSection;
  children: ReactNode;
}) {
  return (
    <div
      className="st-panel"
      id={`settings-panel-${id}`}
      data-section={id}
      role="tabpanel"
      aria-labelledby={`settings-tab-${id}`}
      hidden={open !== id}
    >
      {children}
    </div>
  );
}

/**
 * Settings in two scopes: App for what every project shares, and Project for the one project
 * picked at the top. The cards read the same catalog the composer offers, so the models and the
 * connection state here match what a thread can use.
 */
export function SettingsPage({
  workspace,
  projectChoices,
  header,
  theme,
  onTheme,
  onShowWelcome,
  threadId,
  openPlanOf,
  onOpenedPlan,
  onClose,
  onOpenThread,
  onOpenRecipes,
}: {
  workspace: Workspace;
  projectChoices: Workspace['projects'];
  header: WorkspaceState;
  theme: string;
  onTheme: (theme: 'system' | 'dark' | 'light') => void;
  onShowWelcome?: () => void;
  /** The open thread, whose last events the diagnostics export carries. */
  threadId?: string;
  /** A thread whose plan graph the Graphs card opens full size once. */
  openPlanOf?: string | null;
  onOpenedPlan?: () => void;
  /** Leaves Settings for the thread that was open. */
  onClose?: () => void;
  onOpenThread?: (taskId: string) => void;
  /** Opens the Recipes page on a project and one of its views. */
  onOpenRecipes?: (projectId: string, view: RecipesView) => void;
}) {
  const { catalog, error, modelRead } = useCatalog(workspace.source, header);
  const actions = useProviderActions(workspace);
  // A preview shows its fixtures at the time they were observed. A live page ticks each second so
  // the quota cooldown counts down.
  const fixtureTime = workspace.preview
    ? Math.max(0, ...header.usage.map(({ observation }) => Date.parse(observation.observedAt)))
    : null;
  const now = useClock(fixtureTime, 1000);
  const scopes = projectUsagePresentation(header, null, now);
  const refresh = workspace.refresh;
  // Hardware and setup facts are sampled by the controller, so read them when the page opens.
  useEffect(() => {
    void refresh().catch(() => {});
  }, [refresh]);
  const card = {
    header,
    workspace,
    now,
    actions,
    scopes,
  };
  // Escape leaves Settings too, unless a field or an open dialog takes it.
  useEffect(() => {
    if (!onClose) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"], dialog')) return;
      if (document.querySelector('dialog[open]')) return;
      onClose();
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [onClose]);
  // A rule or a note saved on this page reads the Harness card's Context row again, and so does a
  // version saved or a switch made on the Design page.
  const [contextSaves, setContextSaves] = useState(0);
  const contextSaved = () => setContextSaves((count) => count + 1);
  const { saved: designSaves } = useDesignSystems();
  // The section survives a reload, and its scope comes with it. A link from elsewhere names its
  // card, and the section holding that card wins. Every panel stays drawn, so the card is found on
  // the page before its section shows, and the link is read before the first paint.
  const [section, setSection] = useState<SettingsSection>(
    () => settingsPlaceOnOpen(null, readSettingsSection()).section,
  );
  const scope = settingsPlace(section)?.scope ?? 'app';
  useLayoutEffect(() => {
    const linked = takeSettingsSection();
    if (linked) setSection(settingsPlaceOnOpen(panelOf(linked), readSettingsSection()).section);
  }, []);
  // A switch of scope comes back to the section that scope showed last.
  const lastIn = useRef<Partial<Record<SettingsScope, SettingsSection>>>({});
  useEffect(() => {
    lastIn.current[scope] = section;
    writeSettingsSection(section);
  }, [scope, section]);
  const openScope = (next: SettingsScope) => setSection(lastIn.current[next] ?? firstSection(next));
  // Every section shares the page's scroll, so a new section starts at its top. A link scrolls to
  // its card on a later frame.
  const page = useRef<HTMLElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a change of section is what scrolls
  useLayoutEffect(() => {
    page.current?.scrollTo?.(0, 0);
  }, [section]);
  useEffect(
    () =>
      onSettingsSection((id) => {
        const linked = settingsPlace(panelOf(id));
        if (linked) setSection(linked.section);
      }),
    [],
  );
  // Every per-project card in the Project scope shows the project picked once at its top. The pick
  // is kept, so leaving Settings and coming back shows the same project.
  const { projects } = workspace;
  const [chosen, setChosen] = useState(() => readSettingsProject());
  const projectId = settingsProject(projects, chosen);
  // The Harness row and the Graphs card count and draw the same recipe graphs from one read.
  const recipeGraphs = useRecipeGraphs(workspace.source ?? null, projectId, catalog ?? undefined);
  return (
    <main ref={page} className="settings-page" aria-labelledby="settings-title">
      <div className="st-column">
        <div className="st-title">
          <h1 id="settings-title">Settings</h1>
          {onClose && (
            <button type="button" className="button secondary" onClick={onClose}>
              <ArrowLeft size={14} aria-hidden="true" />
              Back to threads
            </button>
          )}
        </div>
        {error && (
          <p className="st-error" role="status">
            {error} Model lists and connection state are unavailable until it reads again.
          </p>
        )}
        <div className="st-nav">
          <div className="st-nav-row">
            <div
              className="st-scopes"
              role="tablist"
              aria-label="Settings scope"
              onKeyDown={moveTabFocus}
            >
              {SETTINGS_SCOPES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  id={`settings-scope-${item.id}`}
                  aria-selected={scope === item.id}
                  aria-controls={`settings-scope-panel-${item.id}`}
                  tabIndex={scope === item.id ? 0 : -1}
                  onClick={() => openScope(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            {scope === 'project' && projects.length > 0 && (
              <div className="st-nav-project">
                <label htmlFor="settings-project-pick">Project</label>
                <Select
                  id="settings-project-pick"
                  value={projectId}
                  title={projectChoices.find(({ id }) => id === projectId)?.name}
                  onChange={(event) => {
                    setChosen(event.target.value);
                    writeSettingsProject(event.target.value);
                  }}
                >
                  {projectChoices.map((project) => (
                    <option key={project.id} value={project.id} title={project.name}>
                      {project.name}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
          {SETTINGS_SCOPES.map((item) => (
            <div
              key={item.id}
              className="tab-strip st-tabs"
              role="tablist"
              aria-label={`${item.label} settings`}
              hidden={scope !== item.id}
              onKeyDown={moveTabFocus}
            >
              {item.sections.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  id={`settings-tab-${tab.id}`}
                  aria-selected={section === tab.id}
                  aria-controls={`settings-panel-${tab.id}`}
                  tabIndex={section === tab.id ? 0 : -1}
                  className={section === tab.id ? 'active' : ''}
                  onClick={() => setSection(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          ))}
        </div>
        <div
          id="settings-scope-panel-app"
          role="tabpanel"
          aria-labelledby="settings-scope-app"
          hidden={scope !== 'app'}
        >
          <Panel id="providers" open={section}>
            {RAIL_LINES.map((line) => {
              const cards = line.map((family) => (
                <ProviderCardFor
                  key={family}
                  family={family}
                  catalog={catalog}
                  modelRead={modelRead}
                  {...card}
                />
              ));
              return line.length > 1 ? (
                <div key={line[0]} className="st-card-pair">
                  {cards}
                </div>
              ) : (
                cards
              );
            })}
            <ApiCapCard source={workspace.source} changed={header} />
          </Panel>
          <Panel id="crews" open={section}>
            <CrewsCard catalog={catalog} projects={projectChoices} source={workspace.source} />
          </Panel>
          <Panel id="captain" open={section}>
            {workspace.source && (
              <CaptainCard
                source={workspace.source}
                catalog={catalog}
                projects={projectChoices}
                onMoreProjects={
                  workspace.projectPage?.next ? () => void workspace.loadProjects() : null
                }
              />
            )}
          </Panel>
          <Panel id="rules" open={section}>
            {workspace.source && (
              <WritingRulesCard
                source={workspace.source}
                projects={projectChoices}
                onChanged={contextSaved}
              />
            )}
          </Panel>
          <Panel id="tools" open={section}>
            <McpCard />
            <ExtensionsCard source={workspace.source} />
          </Panel>
          <Panel id="general" open={section}>
            <GeneralCard
              catalog={catalog}
              theme={theme}
              onTheme={onTheme}
              onShowWelcome={onShowWelcome}
              source={workspace.source}
              threadId={threadId}
              changed={header}
            />
            <FeedbackCard source={workspace.source} catalog={catalog} />
            <WebhookCard source={workspace.source} />
          </Panel>
        </div>
        <div
          id="settings-scope-panel-project"
          role="tabpanel"
          aria-labelledby="settings-scope-project"
          hidden={scope !== 'project'}
        >
          <Panel id="harness" open={section}>
            {workspace.source && (
              <SetupCard
                source={workspace.source}
                workspace={workspace}
                projectId={projectId}
                contextChanged={contextSaves + designSaves}
                recipeGraphs={recipeGraphs}
                onOpenThread={onOpenThread}
                onOpenRecipes={onOpenRecipes}
              />
            )}
            {workspace.source && projects.length > 0 && (
              <GraphsCard
                key={projectId}
                source={workspace.source}
                workspace={workspace}
                projectId={projectId}
                threadId={threadId}
                recipes={recipeGraphs}
                openPlanOf={openPlanOf}
                onOpenedPlan={onOpenedPlan}
                onOpenThread={onOpenThread}
              />
            )}
          </Panel>
          <Panel id="landing" open={section}>
            {workspace.source && (
              <LandingCard
                key={projectId}
                source={workspace.source}
                projectId={projectId}
                startedElsewhere={workspace.startedElsewhere}
                onOpenThread={onOpenThread}
              />
            )}
          </Panel>
          <Panel id="context" open={section}>
            {workspace.source && (
              <>
                <NotesCard
                  source={workspace.source}
                  projectId={projectId}
                  onChanged={contextSaved}
                />
                <DesignSystemCard source={workspace.source} projectId={projectId} />
                <PromptsCard source={workspace.source} />
              </>
            )}
          </Panel>
          <Panel id="usage" open={section}>
            {workspace.source && (
              <ProjectUsageCard
                source={workspace.source}
                projectId={projectId}
                open={section === 'usage'}
              />
            )}
          </Panel>
        </div>
      </div>
    </main>
  );
}
