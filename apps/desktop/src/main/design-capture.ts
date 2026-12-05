import {
  DESIGN_SCREENSHOT_BYTES,
  type DesignPreview,
  DesignPreviewSchema,
  type DesignScreenshots,
} from '@crewkite/contracts';
import { BrowserWindow, type Session, session } from 'electron';
import { previewRequestAllowed, previewResponse } from './design-capture-policy.ts';

const WIDTH = 1280;
const HEIGHT = 800;
const CAPTURE_MS = 5000;
const REQUESTS_PER_VIEW = 200;
const NETWORK_BYTES_PER_VIEW = 32 * 1024 * 1024;
const PARTITION = 'design-screenshot';

export function designCapture() {
  let active: AbortController | null = null;
  let reusable = true;
  return {
    close: () => active?.abort(),
    async run(declaration: DesignPreview): Promise<DesignScreenshots> {
      if (active) throw Error('A preview capture is already running.');
      if (!reusable) throw Error('Restart CrewKite to open a clean preview session.');
      const { url, views } = DesignPreviewSchema.parse(declaration);
      // Chromium 152 introduced Connection-Allowlist, including the WebRTC and preconnect fence.
      if (!(Number(process.versions.chrome?.split('.')[0]) >= 152))
        throw Error('This desktop build cannot isolate a project preview.');
      const origin = new URL(url).origin;
      const operation = new AbortController();
      active = operation;
      let isolated: Session | undefined;
      let contentsId: number | null = null;
      let destination = '';
      let requests = 0;
      let requestBudget: AbortController | null = null;
      const denyDownload = (event: Electron.Event) => event.preventDefault();
      const loaded: DesignScreenshots['views'] = [];
      try {
        isolated = session.fromPartition(PARTITION, { cache: false });
        const { webRequest } = isolated;
        await isolated.setProxy({ mode: 'direct' });
        isolated.setPermissionCheckHandler(() => false);
        isolated.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
        isolated.on('will-download', denyDownload);
        webRequest.onBeforeRequest((request, answer) => {
          const sameView =
            request.webContentsId === contentsId &&
            previewRequestAllowed(request, origin, destination);
          const tooMany = sameView && ++requests > REQUESTS_PER_VIEW;
          answer({ cancel: !sameView || tooMany });
          if (tooMany) requestBudget?.abort('The view requested more than 200 resources.');
        });
        webRequest.onBeforeSendHeaders(({ requestHeaders }, answer) =>
          answer({
            requestHeaders: Object.fromEntries(
              Object.entries(requestHeaders).filter(
                ([key]) => !/^(?:cookie|authorization|proxy-authorization)$/i.test(key),
              ),
            ),
          }),
        );
        webRequest.onHeadersReceived((response, answer) => answer(previewResponse(response)));
        for (const view of views) {
          operation.signal.throwIfAborted();
          const address = new URL(view.path, origin);
          destination = address.href.split('#')[0] ?? '';
          requests = 0;
          requestBudget = new AbortController();
          const outcome = await shot(
            isolated,
            address.href,
            operation.signal,
            requestBudget,
            (id) => {
              contentsId = id;
            },
          );
          requestBudget = null;
          loaded.push({ name: view.name, ...outcome });
        }
      } finally {
        contentsId = null;
        // The window is gone and the filter rejects every request in this partition. Reusing a
        // partition after a failed clear could let the next view read the previous session.
        try {
          isolated?.removeListener('will-download', denyDownload);
          await isolated?.closeAllConnections();
          await isolated?.clearStorageData();
          await isolated?.clearAuthCache();
        } catch {
          reusable = false;
        } finally {
          active = null;
        }
      }
      if (!reusable)
        throw Error('CrewKite could not clear the preview session. Restart to capture again.');
      return { at: new Date().toISOString(), views: loaded };
    },
  };
}

type Shot = { status: 'captured'; png: string } | { status: 'failed'; reason: string };

async function shot(
  isolated: Electron.Session,
  address: string,
  stop: AbortSignal,
  budget: AbortController,
  onOpen: (id: number) => void,
): Promise<Shot> {
  const window = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    useContentSize: true,
    show: false,
    focusable: false,
    webPreferences: {
      session: isolated,
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
      disableDialogs: true,
    },
  });
  const { webContents: page } = window;
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-attach-webview', (event) => event.preventDefault());
  page.on('will-frame-navigate', (event) => event.preventDefault());
  page.on('will-redirect', (event) => event.preventDefault());
  page.on('login', (event, _details, _auth, reply) => {
    event.preventDefault();
    reply();
  });
  onOpen(page.id);

  const deadline = AbortSignal.timeout(CAPTURE_MS);
  const bounded = AbortSignal.any([stop, deadline, budget.signal]);
  const destroy = () => {
    if (!window.isDestroyed()) window.destroy();
  };
  let cancel = () => {};
  const expired = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(bounded.reason);
    bounded.addEventListener('abort', cancel, { once: true });
  });
  try {
    bounded.throwIfAborted();
    const load = async (): Promise<Shot> => {
      // Headers may omit the body length. Count the actual decoded chunks as Chromium reads them.
      let received = 0;
      // The monitor must answer before the first project request leaves the window.
      await page.loadURL('about:blank');
      page.debugger.attach();
      page.debugger.on('detach', () => budget.abort('The preview resource monitor stopped.'));
      page.debugger.on('message', (_event, method, data: { dataLength?: number }) => {
        if (method !== 'Network.dataReceived') return;
        received += data.dataLength ?? 0;
        if (received > NETWORK_BYTES_PER_VIEW)
          budget.abort('The view downloaded more than 32 MiB.');
      });
      await page.debugger.sendCommand('Network.enable', {
        maxTotalBufferSize: 1024 * 1024,
        maxResourceBufferSize: 256 * 1024,
      });
      bounded.throwIfAborted();
      await page.loadURL(address);
      if (page.getURL() !== address)
        return { status: 'failed', reason: 'The view moved to another address.' };
      const image = await page.capturePage(
        { x: 0, y: 0, width: WIDTH, height: HEIGHT },
        { stayHidden: true },
      );
      if (image.isEmpty()) return { status: 'failed', reason: 'The view produced no image.' };
      const png = image.toPNG({ scaleFactor: 1 });
      if (png.length > DESIGN_SCREENSHOT_BYTES)
        return { status: 'failed', reason: 'The screenshot is larger than 2 MiB.' };
      bounded.throwIfAborted();
      return { status: 'captured', png: png.toString('base64') };
    };
    return await Promise.race([expired, load()]);
  } catch {
    stop.throwIfAborted();
    if (budget.signal.aborted) return { status: 'failed', reason: String(budget.signal.reason) };
    return {
      status: 'failed',
      reason: deadline.aborted
        ? 'The view did not finish in 5 seconds.'
        : 'The view could not load. Check that the preview server is running at the declared address.',
    };
  } finally {
    bounded.removeEventListener('abort', cancel);
    destroy();
  }
}
