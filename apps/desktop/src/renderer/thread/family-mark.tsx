import type { ChatFamily } from '@crewkite/contracts';
import { familyTile } from './family-tile.ts';

export const familyMark = (family: ChatFamily) => familyTile(family).letter;

/** The letter mark in the family colour. Google and Grok name the tile. Grok adds a superscript. */
export function FamilyMark({ family }: { family: ChatFamily }) {
  const tile = familyTile(family);
  return (
    <span
      className={`family-mark family-${family}`}
      {...(tile.name
        ? { role: 'img' as const, 'aria-label': tile.name }
        : { 'aria-hidden': true as const })}
    >
      {tile.letter}
      {tile.superscript ? <span className="family-mark-x">{tile.superscript}</span> : null}
    </span>
  );
}
