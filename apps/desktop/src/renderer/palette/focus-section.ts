import { dropSettingsSection, requestSettingsSection } from '../settings/settings-tabs.ts';

/**
 * Moves the view and the focus to a heading or card on the settings page, in the scope and section
 * that hold it. The page may not be on screen yet, and the section may still be hidden, so this
 * looks again on each frame for a short while before it gives up.
 */
export function focusSection(id: string, frames = 60): void {
  if (typeof requestAnimationFrame !== 'function') return;
  requestSettingsSection(id);
  const look = (left: number) => {
    const target = document.getElementById(id);
    if (target && !target.closest('[hidden]')) {
      // A heading or card is not focusable until it is given a tab index that no key reaches.
      target.tabIndex = -1;
      target.scrollIntoView({ block: 'start' });
      target.focus({ preventScroll: true });
      dropSettingsSection(id);
      return;
    }
    // A card that draws after Settings opened, such as one waiting on its first read, asks for
    // its section again once it is on the page.
    if (target) requestSettingsSection(id);
    if (left > 0) requestAnimationFrame(() => look(left - 1));
    else dropSettingsSection(id);
  };
  requestAnimationFrame(() => look(frames));
}
