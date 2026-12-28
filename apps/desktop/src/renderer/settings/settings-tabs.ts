// Settings has two scopes. App holds what every project shares, and Project holds what belongs to
// the one project picked at the top of that scope.
export const SETTINGS_SCOPES = [
  {
    id: 'app',
    label: 'App',
    sections: [
      { id: 'providers', label: 'Providers' },
      { id: 'crews', label: 'Crews' },
      { id: 'captain', label: 'Captain' },
      { id: 'rules', label: 'Rules' },
      { id: 'tools', label: 'Tools' },
      { id: 'general', label: 'General' },
    ],
  },
  {
    id: 'project',
    label: 'Project',
    sections: [
      { id: 'harness', label: 'Harness' },
      { id: 'landing', label: 'Landing' },
      { id: 'context', label: 'Context' },
      { id: 'usage', label: 'Usage' },
    ],
  },
] as const;

export type SettingsScope = (typeof SETTINGS_SCOPES)[number]['id'];
export type SettingsSection = (typeof SETTINGS_SCOPES)[number]['sections'][number]['id'];
export type SettingsPlace = { scope: SettingsScope; section: SettingsSection };

/** The scope and section a section id names, or null for any other value. */
export function settingsPlace(id: string | null | undefined): SettingsPlace | null {
  for (const scope of SETTINGS_SCOPES)
    for (const section of scope.sections)
      if (section.id === id) return { scope: scope.id, section: section.id };
  return null;
}

export const firstSection = (scope: SettingsScope): SettingsSection =>
  SETTINGS_SCOPES.find(({ id }) => id === scope)?.sections[0].id ?? 'providers';

// The build with five tabs stored its tab under the same key. Its Providers, Tools and General
// keep their names. Its Project tab led with the card that is now Harness, and its Design system
// card now sits in Context.
const FIVE_TABS = new Map<string, SettingsSection>([
  ['project', 'harness'],
  ['design', 'context'],
]);

/**
 * The place Settings opens on. A link names the card it wants, and the section holding that card
 * wins. Otherwise the section open last time, then Providers.
 */
export function settingsPlaceOnOpen(linked: string | null, stored: string | null): SettingsPlace {
  return (
    settingsPlace(linked) ??
    settingsPlace(stored) ??
    settingsPlace(FIVE_TABS.get(stored ?? '')) ?? { scope: 'app', section: 'providers' }
  );
}

/**
 * The project the Project scope shows: the one picked last while it is still registered, and
 * otherwise the first project, or none.
 */
export function settingsProject(
  projects: readonly { id: string }[],
  stored: string | null,
): string {
  const kept = projects.find(({ id }) => id === stored);
  return kept?.id ?? projects[0]?.id ?? '';
}

// A link names its card, by element id, before Settings may be on screen. An open page listens
// and opens the card's section at once. Otherwise the id waits for the page to mount, and the link
// drops it if Settings never opens, so a later open does not jump to an old card.
let pending: string | null = null;
const listeners = new Set<(id: string) => void>();

export function requestSettingsSection(id: string) {
  if (listeners.size === 0) pending = id;
  for (const listener of listeners) listener(id);
}

/** The card a link asked for before Settings mounted. Reading it clears it. */
export function takeSettingsSection(): string | null {
  const id = pending;
  pending = null;
  return id;
}

/** Forgets a link that never led to Settings. */
export function dropSettingsSection(id: string) {
  if (pending === id) pending = null;
}

export function onSettingsSection(listener: (id: string) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
