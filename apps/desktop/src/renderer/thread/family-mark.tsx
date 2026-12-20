import type { ChatFamily } from '@crewkite/contracts';
import { familyTile } from './family-tile.ts';

export const familyMark = (family: ChatFamily) => familyTile(family).letter;

/**
 * The letter mark. Google and Grok name the tile, and Grok spells Gx. A second subscription
 * account carries the numeral 2 the same way. A family that still needs Connect draws the quieter
 * outline tile.
 */
export function FamilyMark({
  family,
  connect = false,
  numeral = null,
}: {
  family: ChatFamily;
  connect?: boolean;
  numeral?: 2 | null;
}) {
  const tile = familyTile(family);
  const small = connect ? null : (tile.superscript ?? (numeral === null ? null : String(numeral)));
  return (
    <span
      className={`family-mark family-${family}${connect ? ' is-connect' : ''}${numeral === null ? '' : ' has-numeral'}`}
      {...(tile.name
        ? { role: 'img' as const, 'aria-label': tile.name }
        : { 'aria-hidden': true as const })}
    >
      {small ? (
        <span className="family-mark-letter">
          {tile.letter}
          <span className="family-mark-x">{small}</span>
        </span>
      ) : (
        tile.letter
      )}
    </span>
  );
}
