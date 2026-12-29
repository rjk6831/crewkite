import type { NightPassChoice } from '@crewkite/contracts';
import { useId } from 'react';
import {
  BACK_LABEL,
  backLine,
  choiceLine,
  loopLine,
  type Picks,
  pickProject,
} from './night-pass.ts';

/** The projects and loops a night pass can name. Nothing is picked until the person does it. */
export function PassPicker({
  choices,
  picks,
  onPick,
}: {
  choices: NightPassChoice[];
  picks: Picks;
  onPick: (picks: Picks) => void;
}) {
  const ids = useId();
  const toggle = (choice: NightPassChoice, on: boolean) => {
    const { [choice.projectId]: _gone, ...rest } = picks;
    onPick(on ? { ...rest, [choice.projectId]: pickProject(choice) } : rest);
  };
  const change = (projectId: string, patch: Partial<Pick<Picks[string], 'loops' | 'takeBack'>>) =>
    onPick({ ...picks, [projectId]: { ...picks[projectId], ...patch } });
  return (
    <fieldset className="aw-pass">
      <legend>Night pass</legend>
      <p>
        One approval covers every merge and deploy your rules allow in the projects you pick.
        Changes can land without another click. A spot check or a hold waits for you. The pass ends
        when you come back or quit CrewKite.
      </p>
      {choices.map((choice) => {
        const { projectId, name, held, loops } = choice;
        const named = held ? undefined : picks[projectId];
        return (
          <div key={projectId} className="aw-choice">
            <label>
              <input
                type="checkbox"
                checked={!!named}
                disabled={!!held}
                aria-describedby={`${ids}-${projectId}`}
                onChange={(event) => toggle(choice, event.target.checked)}
              />
              {name}
            </label>
            <span id={`${ids}-${projectId}`}>{choiceLine(choice)}</span>
            {named && (
              <>
                <label className="aw-loop">
                  <input
                    type="checkbox"
                    checked={named.takeBack}
                    aria-describedby={`${ids}-${projectId}-back`}
                    onChange={(event) => change(projectId, { takeBack: event.target.checked })}
                  />
                  {BACK_LABEL}
                </label>
                <span id={`${ids}-${projectId}-back`} className="aw-back">
                  {backLine(choice)}
                </span>
              </>
            )}
            {named &&
              loops.map((loop) => (
                <label key={loop.recipeId} className="aw-loop">
                  <input
                    type="checkbox"
                    checked={named.loops.some(({ recipeId }) => recipeId === loop.recipeId)}
                    onChange={(event) =>
                      change(projectId, {
                        loops: [
                          ...named.loops.filter(({ recipeId }) => recipeId !== loop.recipeId),
                          ...(event.target.checked
                            ? [{ recipeId: loop.recipeId, versionHash: loop.versionHash }]
                            : []),
                        ],
                      })
                    }
                  />
                  {loopLine(loop)}
                </label>
              ))}
          </div>
        );
      })}
    </fieldset>
  );
}
