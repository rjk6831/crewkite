import { join } from 'node:path';
import { app, shell } from 'electron';

// Windows shows a notification only for an app whose Start menu entry carries the same two names.
// They stay fixed for good, so a signed build keeps the entry an unsigned one made.
const APP_ID = 'com.rootsnolimits.crewkite';
const NOTICE_ID = '{6B1C2C7E-6E0B-4B0E-9B36-5C1A7E3D2F48}';

/** Give an installed Windows app the names its notifications need. A missing entry stays missing. */
export function claimWindowsIdentity(): void {
  if (process.platform !== 'win32') return;
  app.setAppUserModelId(APP_ID);
  app.setToastActivatorCLSID(NOTICE_ID);
  const entry = join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/CrewKite.lnk');
  try {
    const found = shell.readShortcutLink(entry);
    if (found.target.toLowerCase() !== process.execPath.toLowerCase()) return;
    if (found.appUserModelId === APP_ID && found.toastActivatorClsid === NOTICE_ID) return;
    shell.writeShortcutLink(entry, 'update', {
      target: process.execPath,
      appUserModelId: APP_ID,
      toastActivatorClsid: NOTICE_ID,
    });
  } catch {
    // A source checkout has no entry, and one the person removed is theirs to remove.
  }
}
