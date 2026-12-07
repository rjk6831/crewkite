import type { ChatFamily } from '@crewkite/contracts';
import { familyName } from '../family-name.ts';

const letters: Record<ChatFamily, string> = {
  openai: 'O',
  anthropic: 'A',
  google: 'G',
  local: 'L',
  xai: 'G',
};

/** The letter, the Grok superscript, and the accessible name of a family tile. */
export function familyTile(family: ChatFamily): {
  letter: string;
  superscript: string | null;
  name: string | null;
} {
  return {
    letter: letters[family],
    superscript: family === 'xai' ? 'x' : null,
    name: family === 'google' || family === 'xai' ? familyName(family) : null,
  };
}
