import type { DesktopSource, LocalTokenStatus } from '@crewkite/client';
import type { LocalSetup, McpBridge, McpState } from '@crewkite/contracts';

// The card and launch reconnect need the same answer for the saved endpoint.
export function watchLocalToken(
  source: Pick<DesktopSource, 'localTokenStatus'> | undefined,
  endpoint: string | null | undefined,
  mode: LocalSetup['authMode'],
  show: (status: LocalTokenStatus | null) => void,
) {
  if (!source?.localTokenStatus || !endpoint) {
    show(null);
    return;
  }
  let active = true;
  // A mode change from the CLI still needs main to discard the old token.
  void source.localTokenStatus().then(
    (status) => active && show(mode === 'none' ? null : status),
    () => active && show(null),
  );
  return () => {
    active = false;
  };
}

export function watchMcp(
  bridge: Pick<McpBridge, 'state'> | undefined,
  show: (state: McpState) => void,
) {
  let active = true;
  void bridge?.state().then(
    (state) => active && show(state),
    () => {},
  );
  return () => {
    active = false;
  };
}
