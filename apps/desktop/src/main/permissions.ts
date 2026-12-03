/**
 * The one permission a CrewKite window holds. Copy buttons write text with the browser clipboard,
 * which asks for this permission first. Everything else, reading the clipboard included, is refused.
 */
export function windowMayUse(permission: string): boolean {
  return permission === 'clipboard-sanitized-write';
}
