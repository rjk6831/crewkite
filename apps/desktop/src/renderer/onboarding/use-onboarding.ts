import { useCallback, useEffect, useMemo, useState } from 'react';
import { useCatalog } from '../settings/use-catalog.ts';
import type { Workspace } from '../source.ts';
import {
  type OnboardingFlag,
  type OnboardingStep,
  onboardingView,
  type SetupState,
  SUGGESTED_FIRST_MESSAGE,
  stepAfter,
  stepBefore,
} from './flow.ts';

/**
 * Where the first-run welcome stands. The flag that says it ended lives in the desktop main
 * process, so it survives a reload and a cleared page store. A view without that bridge, such as
 * the preview, keeps the flag in memory for the session.
 */
export function useOnboarding(workspace: Workspace) {
  const { source, header, projectPage, projects } = workspace;
  const store = source?.onboarding;
  const [flag, setFlag] = useState<OnboardingFlag>('unread');
  const [reached, setReached] = useState<OnboardingStep>('provider');
  const [engaged, setEngaged] = useState(false);
  // Settings unmounts the welcome. Its draft belongs to this visit, just like the step.
  const [chosen, setChosen] = useState<string | null>(null);
  const [message, setMessage] = useState(SUGGESTED_FIRST_MESSAGE);
  useEffect(() => {
    if (!source) return;
    if (!store) {
      setFlag('open');
      return;
    }
    let active = true;
    store.finished().then(
      (finished) => {
        if (active) setFlag(finished ? 'finished' : 'open');
      },
      () => {
        if (active) setFlag('open');
      },
    );
    return () => {
      active = false;
    };
  }, [source, store]);
  // The catalog is only read while the welcome can still show, so a person past it pays for no
  // extra reads.
  const { catalog, error, modelRead } = useCatalog(flag === 'open' ? source : undefined, header);
  const setup = useMemo<SetupState | null>(
    () =>
      header && catalog && projectPage
        ? {
            families: catalog.families.map(({ family, connected }) => ({ family, connected })),
            projectCount: projects.length,
          }
        : null,
    [header, catalog, projectPage, projects],
  );
  const project = projects.find(({ id }) => id === chosen) ?? projects[0];
  // Losing the project after Continue needs another choice before the draft can move.
  const view = onboardingView({
    flag,
    setup,
    engaged,
    reached: reached === 'message' && project?.id !== chosen ? 'project' : reached,
  });
  const persist = useCallback(
    (finished: boolean) => {
      setChosen(null);
      setMessage(SUGGESTED_FIRST_MESSAGE);
      setFlag(finished ? 'finished' : 'open');
      // A write that fails leaves the welcome ended for this session and asks again next launch.
      void store?.setFinished(finished).catch(() => {});
    },
    [store],
  );
  const shown = view.visible;
  const settled = !view.visible && view.reason === 'existing-user';
  useEffect(() => {
    if (shown) setEngaged(true);
  }, [shown]);
  // A person who already works here never meets it, including after a sign-in lapses.
  useEffect(() => {
    if (settled) persist(true);
  }, [settled, persist]);
  return {
    view,
    draft: {
      projectId: project?.id ?? null,
      choose: (id: string) => {
        setReached('project');
        setChosen(id);
      },
      message,
      setMessage,
    },
    catalog,
    catalogError: error,
    modelRead,
    next: () => {
      if (!view.visible) return;
      if (view.step === 'project' && project) setChosen(project.id);
      setReached(stepAfter(view.step));
    },
    back: () => setReached((step) => stepBefore(view.visible ? view.step : step)),
    /** Skip and finish both end it for good. */
    finish: () => persist(true),
    /** Settings > App > General, Show the welcome again. */
    restart: () => {
      setReached('provider');
      setEngaged(true);
      persist(false);
    },
  };
}
