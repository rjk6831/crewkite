import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { CREWKITE_VERSION } from '@crewkite/contracts/version';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeTheme,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  screen,
  session,
} from 'electron';
import { installThreadAttention } from './attention.ts';
import { installBridge } from './bridge.ts';
import { watchRendererCrashes } from './diagnostics.ts';
import { NightWatch } from './night.ts';
import { installOnboarding } from './onboarding-ipc.ts';
import { OnboardingStore } from './onboarding-store.ts';
import {
  ALREADY_OPEN,
  DesktopController,
  prepareStateDirectory,
  resolveRuntime,
  secondLaunchMessage,
} from './runtime.ts';
import { rendererURL, secureSession, secureWindow } from './security.ts';
import { installUpdateChecks } from './updates.ts';
import { BoundsStore, clampBounds, MINIMUM_SIZE } from './window-bounds.ts';
import { claimWindowsIdentity } from './windows-shell.ts';

// Node opens a debugger in a process that gets this signal, and any program of the person can send
// it. A debugger in here could press every button of the app. A listener keeps it closed.
if (process.platform !== 'win32') process.on('SIGUSR1', () => {});

let ownedController: DesktopController | null = null;
async function start() {
  app.setName('CrewKite');
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
  const paths = resolveRuntime(app.getAppPath());
  for (const directory of [
    join(paths.profile, 'session'),
    join(paths.profile, 'logs'),
    join(paths.profile, 'crashes'),
  ])
    prepareStateDirectory(paths.profile, directory);
  app.setPath('userData', paths.profile);
  app.setPath('sessionData', join(paths.profile, 'session'));
  app.setPath('crashDumps', join(paths.profile, 'crashes'));
  app.setAppLogsPath(join(paths.profile, 'logs'));
  if (!app.requestSingleInstanceLock()) {
    // Another CrewKite holds this profile. This launch starts no controller. The lock call has
    // already told the running app, which brings its window forward, and that window answers the
    // plain sentence. A dialog here would open behind it. An older or newer app holding the home
    // cannot say why it refuses, so those sentences get a dialog.
    const message = await secondLaunchMessage(paths);
    console.error(message);
    if (message === ALREADY_OPEN) app.exit(0);
    else {
      exitWithinAMinute();
      await leave('info', message, 0);
    }
  } else {
    const controller = new DesktopController(paths);
    ownedController = controller;
    let closing = false;
    let window: BrowserWindow | null = null;
    const bringBack = () => {
      if (window?.isMinimized()) window.restore();
      window?.show();
      window?.focus();
    };
    app.on('second-instance', bringBack);
    // The Dock icon brings back a window that was closed while the person is away.
    app.on('activate', bringBack);
    let night: NightWatch | null = null;
    let quits = false;
    let asking = false;
    // Quitting ends the work the person left running, so it asks first. A shutdown never waits.
    app.on('before-quit', (event) => {
      const watch = night;
      if (quits || !watch?.away()) {
        quits = true;
        return;
      }
      event.preventDefault();
      if (asking) return;
      asking = true;
      void (async () => {
        const running = await watch.runningNow();
        // A controller that does not answer may still have work, so the person decides.
        if (watch.away() && running !== 0) {
          bringBack();
          if (!(await askToQuit(running)) && !quits) return;
        }
        quits = true;
        app.quit();
      })().finally(() => {
        asking = false;
      });
    });
    // Let the renderer finish sending commands before closing its controller.
    app.on('will-quit', (event) => {
      if (closing) return;
      event.preventDefault();
      closing = true;
      // An attached controller closes immediately. Electron ignores a second quit while
      // the first will-quit event is still unwinding.
      void controller.close().finally(() => setImmediate(() => app.quit()));
    });
    app.on('window-all-closed', () => app.quit());
    claimWindowsIdentity();
    await app.whenReady();
    powerMonitor.on('shutdown', () => {
      quits = true;
    });
    app.setAboutPanelOptions({ applicationName: 'CrewKite', applicationVersion: CREWKITE_VERSION });
    // Check for Updates sits under About on macOS and in Help on Linux and Windows, where people look for it.
    let checkForUpdates = () => {};
    const updatesItem = { label: 'Check for Updates…', click: () => checkForUpdates() };
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        ...(process.platform === 'darwin'
          ? [
              {
                label: 'CrewKite',
                submenu: [
                  { role: 'about' as const },
                  updatesItem,
                  { type: 'separator' as const },
                  { role: 'services' as const },
                  { type: 'separator' as const },
                  { role: 'hide' as const },
                  { role: 'hideOthers' as const },
                  { role: 'unhide' as const },
                  { type: 'separator' as const },
                  { role: 'quit' as const },
                ],
              },
            ]
          : []),
        { role: 'fileMenu' },
        { role: 'editMenu' },
        { role: 'viewMenu' },
        { role: 'windowMenu' },
        ...(process.platform === 'darwin'
          ? []
          : [{ role: 'help' as const, submenu: [updatesItem, { role: 'about' as const }] }]),
      ]),
    );
    secureSession(session.defaultSession, join(app.getAppPath(), 'out/renderer'));
    const bounds = new BoundsStore(paths.profile);
    window = new BrowserWindow({
      ...clampBounds(
        bounds.load(),
        screen.getAllDisplays().map((display) => display.workArea),
      ),
      minWidth: MINIMUM_SIZE.width,
      minHeight: MINIMUM_SIZE.height,
      // The page paints its own theme after load. This color keeps the first frame from flashing.
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#151718' : '#f7f8f5',
      show: false,
      // Windows keeps the menu in sight, so Help and Check for Updates are found without Alt.
      autoHideMenuBar: process.platform !== 'win32',
      webPreferences: {
        preload: join(app.getAppPath(), 'out/preload/index.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        navigateOnDragDrop: false,
      },
    });
    secureWindow(window);
    watchRendererCrashes(window, paths.home);
    // Move and resize fire many times a second, so the file is written once the window settles.
    let settle: NodeJS.Timeout | undefined;
    const remember = (target: BrowserWindow) => {
      clearTimeout(settle);
      settle = setTimeout(() => {
        if (!target.isDestroyed()) bounds.save(target.getNormalBounds());
      }, 400);
    };
    window.on('move', () => window && remember(window));
    window.on('resize', () => window && remember(window));
    window.on('close', (event) => {
      clearTimeout(settle);
      if (window && !window.isDestroyed()) bounds.save(window.getNormalBounds());
      // The controller lives as long as the app, so while the person is away a closed window is
      // only out of sight.
      if (quits || !night?.away()) return;
      event.preventDefault();
      // macOS leaves a black screen behind when a full screen window hides.
      if (window?.isFullScreen()) {
        window.once('leave-full-screen', () => window?.hide());
        window.setFullScreen(false);
      } else window?.hide();
    });
    const bridge = installBridge(window, controller, undefined, () => void night?.refresh());
    let blocker: number | null = null;
    night = new NightWatch({
      read: () => bridge.readAway(),
      hold: (on) => {
        // The computer stays up and the screen may still go dark.
        if (on) blocker = powerSaveBlocker.start('prevent-app-suspension');
        else if (blocker !== null) powerSaveBlocker.stop(blocker);
      },
    });
    app.on('will-quit', () => night?.stop());
    installThreadAttention(window);
    installOnboarding(window, new OnboardingStore(paths.profile));
    checkForUpdates = installUpdateChecks(window, paths.profile).check;
    if (closing || window.isDestroyed()) return;
    await window.loadURL(rendererURL);
    window.show();
  }
}
/** Whether the person ends the work that runs while they are away. */
async function askToQuit(running: number | null): Promise<boolean> {
  const runs =
    running === null
      ? 'It could not read what runs now'
      : running === 1
        ? 'One thread runs'
        : `${running} threads run`;
  const { response } = await dialog.showMessageBox({
    type: 'question',
    message: running === null ? 'CrewKite may still be working.' : 'CrewKite is still working.',
    detail: `${runs}. Quit stops the work. Close the window to leave it running.`,
    buttons: ['Keep working', 'Quit'],
    defaultId: 0,
    cancelId: 0,
  });
  return response === 1;
}
/**
 * A dialog nobody answers would keep the process alive with a Dock icon and nothing to do. It can
 * sit behind the running app's window, or wait on a locked screen. A minute is enough to read it.
 * The macOS error box blocks the main thread, which also handles SIGTERM, so a worker ends the
 * process with SIGKILL. By then the process holds no state.
 */
function exitWithinAMinute() {
  new Worker("setTimeout(() => process.kill(process.pid, 'SIGKILL'), 60_000)", { eval: true });
}
/**
 * Says why a launch ends before its window opens, then exits. After a refused single-instance
 * lock, macOS never reaches ready, and the error box is the one dialog Electron shows before
 * ready. On Linux a dialog shown before ready only prints, so it waits a few seconds for ready
 * and exits without one if ready does not come. Stderr already has the sentence.
 */
async function leave(type: 'info' | 'error', message: string, code: number) {
  if (process.platform === 'darwin') dialog.showErrorBox(message, '');
  else {
    const ready = await Promise.race([
      app.whenReady().then(() => true),
      new Promise<false>((settle) => setTimeout(() => settle(false), 3000)),
    ]);
    if (ready) {
      app.focus({ steal: true });
      await dialog.showMessageBox({ type, message, buttons: ['OK'] });
    }
  }
  app.exit(code);
}

void start().catch(async (error: unknown) => {
  // A failed check in a child process carries its own sentence on the last line of the message,
  // such as a home a newer CrewKite already moved to its schema.
  const reason =
    error instanceof Error
      ? (error.message.trim().split('\n').at(-1) ?? '').slice(0, 512)
      : 'unknown error';
  console.error(`Desktop startup failed: ${reason}`);
  exitWithinAMinute();
  await ownedController?.close();
  await leave('error', `CrewKite could not start. ${reason}`, 1).catch(() => app.exit(1));
});
