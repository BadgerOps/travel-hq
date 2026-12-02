import type { Refundability } from "../api/types.js";
import { REFUNDABILITY_LABELS } from "../lib/cancellation.js";

const TONES: Record<Refundability, string> = {
  refundable: "tag tag-outline",
  credit_only: "tag tag-accent-2",
  non_refundable: "tag tag-neutral",
};

/**
 * The refundability badge (#87), shared by Overview rows, the booking detail
 * dialog and the travel packet so the three cannot word it differently.
 * Renders nothing for "not recorded": no badge is the honest answer to a
 * question nobody has answered, where a grey "Unknown" on every imported
 * booking would just be noise.
 */
export function RefundabilityBadge({ value }: { value: Refundability | null | undefined }) {
  if (!value) return null;
  return (
    <span className={TONES[value]} data-refundability={value}>
      {REFUNDABILITY_LABELS[value]}
    </span>
  );
}
