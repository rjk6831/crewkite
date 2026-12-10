import type { ChatFamily } from '@crewkite/contracts';
import { familyTile } from './family-tile.ts';

export const familyMark = (family: ChatFamily) => familyTile(family).letter;

/**
 * The letter mark. Google and Grok name the tile, and Grok spells Gx. A family that still needs
 * Connect draws the quieter outline tile.
 */
export function FamilyMark({ family, connect = false }: { family: ChatFamily; connect?: boolean }) {
  const tile = familyTile(family);
  return (
    <span
      className={`family-mark family-${family}${connect ? ' is-connect' : ''}`}
      {...(tile.name
        ? { role: 'img' as const, 'aria-label': tile.name }
        : { 'aria-hidden': true as const })}
    >
      {tile.superscript ? (
        <span className="family-mark-letter">
          {tile.letter}
          <span className="family-mark-x">{tile.superscript}</span>
        </span>
      ) : (
        tile.letter
      )}
    </span>
  );
}
