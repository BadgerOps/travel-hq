import { isValidTimezone, zonedTimestampToUtc } from "../time.js";
import type { Refundability } from "../schemas/cancellation.js";

/**
 * Conservative, deterministic reading of a confirmation's cancellation policy
 * (#87). The model is asked for the same facts (see EXTRACTED_JSON_SCHEMA),
 * and its answers always win; this only fills what it left blank, for the
 * phrasings that are unambiguous enough to read with a pattern:
 *
 *   "Free cancellation until October 7, 2026 at 6:00 PM"
 *   "Cancel by 2026-10-07 18:00 for a full refund"
 *   "Free cancellation up to 48 hours before check-in"
 *   "This rate is non-refundable."
 *
 * Anything it cannot read with confidence becomes null — a missing deadline
 * is honest, a wrong one sends someone into a non-refundable stay believing
 * they could still cancel.
 */
export type CancellationFacts = {
  cancelBy: string | null;
  cancelByTz: string | null;
  refundability: Refundability | null;
  cancellationTerms: string | null;
};

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

/** A sentence that talks about cancelling or refunds at all. */
const POLICY_SENTENCE = /[^.\n]*\b(?:cancel(?:led|lation|lations|ling)?|refund(?:able|s)?|non[-\s]?refundable)\b[^.\n]*/gi;

/**
 * The deadline phrase: a cancel/refund cue, then "until/before/by/through",
 * then the rest of the sentence (which the date/time readers pick apart).
 */
const ABSOLUTE_DEADLINE =
  /\b(?:free(?:\s+of\s+charge)?\s+cancell?ation|cancell?ation\s+is\s+free|cancel(?:\s+(?:for\s+free|free\s+of\s+charge|without\s+(?:a\s+)?(?:fee|penalty|charge)))?|fully\s+refundable|refundable|full\s+refund)\b[^.\n]{0,40}?\b(?:until|before|by|through|no\s+later\s+than)\s+([^\n]{4,80})/i;

const RELATIVE_DEADLINE =
  /\b(?:cancel\w*|refund\w*)\b[^.\n]{0,60}?\b(\d{1,3})\s*(hours?|hrs?|days?)\s+(?:before|prior\s+to)\s+(?:the\s+)?(?:check[-\s]?in|arrival|departure|pick[-\s]?up|start|tour|activity|reservation|scheduled)/i;

export function readCancellationFacts(
  text: string | null | undefined,
  context: { startsAt: string | null; zone: string | null },
): CancellationFacts {
  const empty: CancellationFacts = {
    cancelBy: null,
    cancelByTz: null,
    refundability: null,
    cancellationTerms: null,
  };
  if (!text) return empty;
  const sentences = [...text.matchAll(POLICY_SENTENCE)].map((m) => m[0].replace(/\s+/g, " ").trim());
  if (sentences.length === 0) return empty;
  const policy = sentences.join(". ");

  const facts: CancellationFacts = { ...empty, refundability: refundabilityOf(policy) };
  facts.cancellationTerms = policy.length > 500 ? `${policy.slice(0, 499)}…` : policy;

  const zone = context.zone && isValidTimezone(context.zone) ? context.zone : null;
  if (!zone) return facts;

  const absolute = policy.match(ABSOLUTE_DEADLINE);
  if (absolute?.[1]) {
    const local = localDateTimeIn(absolute[1]);
    if (local) {
      try {
        facts.cancelBy = zonedTimestampToUtc(local, zone);
        facts.cancelByTz = zone;
      } catch {
        // An impossible wall time stays unrecorded rather than guessed.
      }
    }
  }
  if (!facts.cancelBy && context.startsAt) {
    const relative = policy.match(RELATIVE_DEADLINE);
    if (relative?.[1] && relative[2]) {
      const amount = Number(relative[1]);
      const hours = /^d/i.test(relative[2]) ? amount * 24 : amount;
      const start = Date.parse(context.startsAt);
      if (Number.isFinite(start) && hours > 0) {
        facts.cancelBy = new Date(start - hours * 3_600_000).toISOString();
        facts.cancelByTz = zone;
      }
    }
  }
  // "Free cancellation until…" is itself a statement of refundability.
  if (facts.cancelBy && facts.refundability === null && /free|full\s+refund|refundable/i.test(policy)) {
    facts.refundability = "refundable";
  }
  return facts;
}

function refundabilityOf(policy: string): Refundability | null {
  if (/\bnon[-\s]?refundable\b|\bno\s+refunds?\b|\bnot\s+refundable\b/i.test(policy)) {
    return "non_refundable";
  }
  if (/\b(?:travel|future)\s+credit\b|\bvoucher\b/i.test(policy)) return "credit_only";
  if (/\bfree\s+cancell?ation\b|\bfully\s+refundable\b|\bfull\s+refund\b/i.test(policy)) {
    return "refundable";
  }
  return null;
}

/**
 * The first calendar date (and, if present, time) in a phrase, as a local
 * `YYYY-MM-DDTHH:MM:00` wall time. No time means the end of that day: "free
 * cancellation until Oct 7" is still free at 9 PM on Oct 7.
 */
export function localDateTimeIn(phrase: string): string | null {
  const date = dateIn(phrase);
  if (!date) return null;
  const time = timeIn(phrase) ?? "23:59";
  return `${date}T${time}:00`;
}

function dateIn(phrase: string): string | null {
  const iso = phrase.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return checkedDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const monthFirst = phrase.match(
    /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/,
  );
  if (monthFirst) {
    const month = MONTHS[monthFirst[1]!.slice(0, 4).toLowerCase()] ?? MONTHS[monthFirst[1]!.slice(0, 3).toLowerCase()];
    if (month) return checkedDate(Number(monthFirst[3]), month, Number(monthFirst[2]));
  }
  const dayFirst = phrase.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})\b/);
  if (dayFirst) {
    const month = MONTHS[dayFirst[2]!.slice(0, 4).toLowerCase()] ?? MONTHS[dayFirst[2]!.slice(0, 3).toLowerCase()];
    if (month) return checkedDate(Number(dayFirst[3]), month, Number(dayFirst[1]));
  }
  return null;
}

function checkedDate(year: number, month: number, day: number): string | null {
  const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : null;
}

function timeIn(phrase: string): string | null {
  const twelve = phrase.match(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\b/i);
  if (twelve) {
    let hour = Number(twelve[1]);
    const minute = Number(twelve[2] ?? "0");
    if (hour < 1 || hour > 12 || minute > 59) return null;
    const pm = twelve[3]!.toLowerCase() === "p";
    if (pm && hour < 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  const twentyFour = phrase.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (twentyFour) return `${twentyFour[1]!.padStart(2, "0")}:${twentyFour[2]}`;
  if (/\bnoon\b/i.test(phrase)) return "12:00";
  if (/\bmidnight\b/i.test(phrase)) return "00:00";
  return null;
}
