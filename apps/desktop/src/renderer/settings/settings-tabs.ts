export const SETTINGS_TABS = [
  { id: 'providers', label: 'Providers' },
  { id: 'project', label: 'Project' },
  { id: 'design', label: 'Design system' },
  { id: 'tools', label: 'Tools' },
  { id: 'general', label: 'General' },
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number]['id'];

export const isSettingsTab = (id: string | null | undefined): id is SettingsTab =>
  SETTINGS_TABS.some((tab) => tab.id === id);

/**
 * The tab Settings opens on. A link names the card it wants, and the tab holding that card wins.
 * Otherwise the tab open last time, unless a release since removed it, and then Providers.
 */
export function settingsTabOnOpen(linked: string | null, stored: string | null): SettingsTab {
  if (isSettingsTab(linked)) return linked;
  return isSettingsTab(stored) ? stored : SETTINGS_TABS[0].id;
}

// A link names its card, by element id, before Settings may be on screen. An open page listens
// and opens the card's tab at once. Otherwise the id waits for the page to mount, and the link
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
