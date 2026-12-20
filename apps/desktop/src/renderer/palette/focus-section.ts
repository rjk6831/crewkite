import { dropSettingsSection, requestSettingsSection } from '../settings/settings-tabs.ts';

let pendingFocus: AbortController | undefined;

/**
 * Moves the view and the focus to a heading or card on the settings page, in the scope and section
 * that hold it. The page may not be on screen yet, and the section may still be hidden, so this
 * looks again on each frame for a short while before it gives up.
 */
export function focusSection(id: string, frames = 60): void {
  if (typeof requestAnimationFrame !== 'function') return;
  pendingFocus?.abort();
  const navigation = new AbortController();
  pendingFocus = navigation;
  const { signal } = navigation;
  const cancel = () => navigation.abort();
  for (const event of ['wheel', 'pointerdown', 'keydown', 'touchstart'])
    window.addEventListener(event, cancel, { signal, capture: true, passive: true });
  signal.addEventListener('abort', () => dropSettingsSection(id));
  requestSettingsSection(id);
  const look = (left: number) => {
    if (signal.aborted) return;
    const target = document.getElementById(id);
    if (target && !target.closest('[hidden]')) {
      // A heading or card is not focusable until it is given a tab index that no key reaches.
      target.tabIndex = -1;
      target.scrollIntoView({ block: 'start' });
      target.focus({ preventScroll: true });
      // Earlier cards expand as their models and accounts arrive. Keep the destination
      // aligned until the person takes over or the first reads have had time to settle.
      const panel = target.closest('[data-section]');
      if (!panel || typeof ResizeObserver === 'undefined') return cancel();
      const observer = new ResizeObserver(() => {
        if (document.activeElement !== target || target.closest('[hidden]')) return cancel();
        target.scrollIntoView({ block: 'start' });
      });
      observer.observe(panel);
      const timeout = window.setTimeout(cancel, 3000);
      signal.addEventListener('abort', () => {
        observer.disconnect();
        window.clearTimeout(timeout);
      });
      return;
    }
    // A card that draws after Settings opened, such as one waiting on its first read, asks for
    // its section again once it is on the page.
    if (target) requestSettingsSection(id);
    if (left > 0) requestAnimationFrame(() => look(left - 1));
    else cancel();
  };
  requestAnimationFrame(() => look(frames));
}
