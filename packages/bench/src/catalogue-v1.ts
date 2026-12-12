import { WRITING_RULES as current } from '../../contracts/src/writing-rules.ts';

export * from '../../contracts/src/writing-rules.ts';

// Version 2 appended eight rules and revised the scope of one of the first twelve.
export const WRITING_RULES_CATALOGUE_VERSION = 1;
export const WRITING_RULES = Object.freeze(
  current.slice(0, 12).map((rule) =>
    rule.id === 'stop-at-scope'
      ? Object.freeze({
          ...rule,
          version: 1,
          text: 'Stop when the request and required validation are complete. Do not add unrequested refactors, files or tests. Disclose unresolved failures.',
        })
      : rule,
  ),
);
