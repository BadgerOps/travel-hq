import { Check } from "@phosphor-icons/react";
import type { Person } from "../api/types.js";
import { PersonChip } from "../components/PersonChip.js";

/**
 * 1c's filter pills: an "Everyone" chip plus one avatar chip per traveller.
 * Selection state combines aria-pressed with a leading checkmark, bolder text,
 * and tinted fill (see .chip-toggle) so active filters never rely on color alone.
 * Clicking the selected person again returns to the whole-family view, so
 * "Everyone" is a convenience, not the only way back.
 */
export function PersonFilter({
  people,
  selected,
  onSelect,
}: {
  people: Pick<Person, "id" | "displayName">[];
  selected: string | null;
  onSelect: (personId: string | null) => void;
}) {
  const everyoneOn = selected === null;
  return (
    <div className="chip-row">
      <button
        type="button"
        className="chip-toggle"
        aria-pressed={everyoneOn}
        onClick={() => onSelect(null)}
      >
        {everyoneOn && <Check size={12} weight="bold" aria-hidden="true" />}
        Everyone
      </button>
      {people.map((p) => {
        const on = selected === p.id;
        return (
          <button
            key={p.id}
            type="button"
            className="chip-toggle"
            aria-pressed={on}
            onClick={() => onSelect(on ? null : p.id)}
          >
            {on && <Check size={12} weight="bold" aria-hidden="true" />}
            <PersonChip person={p} decorative />
            {p.displayName}
          </button>
        );
      })}
    </div>
  );
}
