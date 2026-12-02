import { isValidTimezone, zonedTimestampToUtc } from "../time.js";
import type { Refundability } from "../schemas/cancellation.js";

/**
 * Conservative, deterministic reading of a confirmation's cancellation policy
 * (#87). The model is asked for the same facts (see EXTRACTED_JSON_SCHEMA),
 * and its answers always win; this only fills what it left blank.
 *
 * THE RULE THIS MODULE LIVES BY: a missing deadline is honest, a late one is
 * harmful. A deadline printed even an hour after the real one sends someone
 * into a stay they believe they can still cancel. So every uncertainty
 * resolves to "no deadline":
 *
 *  - Only an AFFIRMATIVE, UNNEGATED free-cancellation / full-refund clause can
 *    produce a deadline or `refundable`. "No free cancellation", "free
 *    cancellation is not available", and "cancel by … to receive a 50%
 *    refund" (a partial refund, or a fee) never advertise a free window; their
 *    wording is still kept as the policy text.
 *  - "before <date>" is exclusive: with no time it means the START of that
 *    local day. "until/by/through <date>" with no time is ambiguous (start or
 *    end of day?) and is left unset rather than guessed as 23:59.
 *  - A time that is present but invalid ("25:00", "13 PM") voids the deadline
 *    instead of falling back to a default.
 *  - An explicitly stated zone ("6 PM Eastern Time", "18:00 CEST") wins over
 *    the booking's own zone; a zone-looking token this module does not know
 *    ("6 PM IST" — India? Israel? Ireland?) voids the deadline.
 *  - "Oct." and "p.m." are not sentence ends.
 */
export type CancellationFacts = {
  cancelBy: string | null;
  cancelByTz: string | null;
  refundability: Refundability | null;
  cancellationTerms: string | null;
};

export type CancellationContext = { startsAt: string | null; zone: string | null };

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const EMPTY: CancellationFacts = {
  cancelBy: null,
  cancelByTz: null,
  refundability: null,
  cancellationTerms: null,
};

/** A sentence that talks about cancelling or refunds at all. */
const POLICY = /\b(?:cancel(?:led|lation|lations|ling|s)?|refund(?:able|s|ed)?|non[-\s]?refundable)\b/i;

/** Affirmative evidence that cancelling costs nothing. */
const FREE_CUE =
  /\b(?:free(?:\s+of\s+charge)?\s+cancell?ation|cancell?ation\s+is\s+free|cancel(?:led|lation)?\s+(?:for\s+free|free\s+of\s+charge|at\s+no\s+(?:cost|charge))|cancel\w*\s+without\s+(?:a\s+|any\s+)?(?:fee|penalty|charge)|fully\s+refundable|full\s+refund|100\s?%\s+refund)\b/i;

/** The same evidence, negated: "no free cancellation", "not fully refundable". */
const NEGATED_FREE = new RegExp(
  String.raw`\b(?:no|not|non|never|without|isn't|is\s+not|are\s+not|aren't|ineligible\s+for|not\s+eligible\s+for)\b(?:\s+\w+){0,3}?\s+(?:free(?:\s+of\s+charge)?\s+cancell?ation|fully\s+refundable|full\s+refund)|\bfree\s+cancell?ation\s+(?:is\s+|has\s+)?(?:not|no\s+longer|unavailable)\b`,
  "i",
);

/** A refund that is not the whole amount, or cancelling that costs something. */
const PARTIAL =
  /\b\d{1,2}(?:\.\d+)?\s?%|\bpartial(?:ly)?\s+refund|\bcancell?ation\s+(?:fee|charge|penalty)\b|\b(?:fee|penalty|charge)\s+(?:of|applies|will\s+apply)\b|\bforfeit|\bminus\s+(?:a|the)\b|\bless\s+(?:a|the)\s+\w*\s?(?:fee|charge)\b/i;

const NON_REFUNDABLE = /\bnon[-\s]?refundable\b|\bno\s+refunds?\b|\bnot\s+refundable\b/i;
const CREDIT = /\b(?:travel|future)\s+credit\b|\bvoucher\b/i;

const CONNECTOR = /\b(until|before|by|through|thru|no\s+later\s+than|up\s+to|prior\s+to)\s+/gi;

const RELATIVE =
  /\b(\d{1,3})\s*(hours?|hrs?|days?)\s+(?:before|prior\s+to)\s+(?:the\s+)?(?:scheduled\s+)?(?:check[-\s]?in|arrival|departure|pick[-\s]?up|start|tour|activity|reservation)\b/i;

export function readCancellationFacts(
  text: string | null | undefined,
  context: CancellationContext,
): CancellationFacts {
  if (!text) return { ...EMPTY };
  const sentences = policySentences(text);
  if (sentences.length === 0) return { ...EMPTY };
  const policy = sentences.join(" ");

  const facts: CancellationFacts = {
    ...EMPTY,
    cancellationTerms: policy.length > 500 ? `${policy.slice(0, 499)}…` : policy,
  };

  const clauses = sentences.flatMap(splitClauses);
  const free = clauses.filter(isFreeClause);

  for (const clause of free) {
    const deadline = deadlineIn(clause, context);
    if (deadline) {
      facts.cancelBy = deadline.cancelBy;
      facts.cancelByTz = deadline.cancelByTz;
      break;
    }
  }

  if (facts.cancelBy) {
    facts.refundability = "refundable";
  } else if (clauses.some((c) => NON_REFUNDABLE.test(c))) {
    facts.refundability = "non_refundable";
  } else if (clauses.some((c) => CREDIT.test(c) && !PARTIAL.test(c))) {
    facts.refundability = "credit_only";
  } else if (free.length > 0) {
    facts.refundability = "refundable";
  }
  return facts;
}

/**
 * The sentences that mention cancelling or refunds, with the abbreviations
 * that would otherwise end a sentence early folded first: "Oct. 7" → "Oct 7",
 * "6:00 p.m." → "6:00 pm". Splitting happens only at a terminator followed by
 * whitespace (so "$50.00" stays whole) or at a line break.
 */
export function policySentences(text: string): string[] {
  const folded = text
    .replace(/\b([ap])\.\s?m\.(?=[\s,;:)]|$)/gi, "$1m")
    .replace(/\b([ap])\.\s?m\b/gi, "$1m")
    .replace(/\b(jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.(?=\s)/gi, "$1")
    .replace(/\bno\.(?=\s*\d)/gi, "no");
  return folded
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s !== "" && POLICY.test(s));
}

/** "Free until Oct 7; after that a fee applies" is two clauses with two meanings. */
function splitClauses(sentence: string): string[] {
  return sentence
    .split(/;|,\s*(?=(?:after|thereafter|afterwards|otherwise|but|however)\b)|\s+(?=(?:but|however|thereafter)\b)/i)
    .map((c) => c.trim())
    .filter(Boolean);
}

function isFreeClause(clause: string): boolean {
  return FREE_CUE.test(clause) && !NEGATED_FREE.test(clause) && !PARTIAL.test(clause);
}

function deadlineIn(
  clause: string,
  context: CancellationContext,
): { cancelBy: string; cancelByTz: string } | null {
  for (const match of clause.matchAll(CONNECTOR)) {
    const connector = match[1]!.toLowerCase().replace(/\s+/g, " ");
    const tail = clause.slice(match.index! + match[0].length);
    const date = dateIn(tail, context);
    if (date === "invalid") return null;
    if (!date) continue;
    const time = timeIn(tail);
    if (time === "invalid") return null;
    const exclusive = connector === "before" || connector === "prior to";
    let wall: string;
    if (time) {
      wall = time;
    } else if (exclusive) {
      // "before October 7" — the window closes as October 7 begins.
      wall = "00:00";
    } else {
      // "until October 7": start or end of the day? Unknown, so unset.
      return null;
    }
    const zone = zoneIn(tail, context.zone);
    if (!zone) return null;
    return instantIn(`${date}T${wall}:00`, zone);
  }
  if (context.startsAt && context.zone && isValidTimezone(context.zone)) {
    const relative = clause.match(RELATIVE);
    if (relative?.[1] && relative[2]) {
      const amount = Number(relative[1]);
      const hours = /^d/i.test(relative[2]) ? amount * 24 : amount;
      const start = Date.parse(context.startsAt);
      if (Number.isFinite(start) && hours > 0) {
        return {
          cancelBy: new Date(start - hours * 3_600_000).toISOString(),
          cancelByTz: context.zone,
        };
      }
    }
  }
  return null;
}

type Zone = { iana: string } | { offsetMinutes: number; iana: string };

/**
 * Fixed abbreviations are OFFSETS, not zones: "MST" is UTC-7 even in July
 * (Arizona), so it must not be read as America/Denver's summer MDT. They are
 * stored as the equivalent Etc/GMT zone (whose sign is inverted by POSIX
 * convention). Generic names ("Eastern Time", "PT") follow the region's DST.
 */
const FIXED_ABBREVIATIONS: Record<string, number> = {
  EST: -300, EDT: -240, CST: -360, CDT: -300, MST: -420, MDT: -360,
  PST: -480, PDT: -420, AKST: -540, AKDT: -480, HST: -600,
  UTC: 0, GMT: 0, BST: 60, CET: 60, CEST: 120, JST: 540, AEST: 600, AEDT: 660,
};

/** "6 PM ET" — the region, which follows its own daylight saving. */
const REGIONAL_ABBREVIATIONS: Record<string, string> = {
  ET: "America/New_York",
  CT: "America/Chicago",
  MT: "America/Denver",
  PT: "America/Los_Angeles",
};

const GENERIC_ZONES: Array<[RegExp, string]> = [
  [/\beastern(?:\s+(?:standard|daylight))?\s+time\b/i, "America/New_York"],
  [/\bcentral(?:\s+(?:standard|daylight))?\s+time\b/i, "America/Chicago"],
  [/\bmountain(?:\s+(?:standard|daylight))?\s+time\b/i, "America/Denver"],
  [/\bpacific(?:\s+(?:standard|daylight))?\s+time\b/i, "America/Los_Angeles"],
  [/\balaska(?:n)?\s+time\b/i, "America/Anchorage"],
  [/\bhawaii(?:an)?\s+time\b/i, "Pacific/Honolulu"],
  [/\bcentral\s+european\s+time\b/i, "Europe/Paris"],
  [/\buk\s+time\b/i, "Europe/London"],
];

function zoneIn(tail: string, bookingZone: string | null): Zone | null {
  // Spelled-out names are unambiguous wherever they sit near the deadline.
  const span = tail.slice(0, 80);
  for (const [pattern, iana] of GENERIC_ZONES) {
    if (pattern.test(span)) return { iana };
  }
  // An abbreviation counts only directly after the time ("6 PM EDT",
  // "18:00 (CEST)") — an uppercase word elsewhere ("at the KOA office") is
  // not a timezone. A token there that is not one we can place voids the
  // deadline rather than silently using the booking's zone.
  const stated = span.match(/(?:\d(?::\d{2})?\s*[ap]m\b|\d:\d{2})\s*\(?([A-Z]{2,5})\b/i);
  const token = stated?.[1];
  if (token && token === token.toUpperCase() && !/^[AP]M$/.test(token)) {
    const regional = REGIONAL_ABBREVIATIONS[token];
    if (regional) return { iana: regional };
    const offset = FIXED_ABBREVIATIONS[token];
    if (offset === undefined) return null;
    if (offset === 0) return { offsetMinutes: 0, iana: "UTC" };
    const hours = -offset / 60;
    return { offsetMinutes: offset, iana: `Etc/GMT${hours > 0 ? "+" : ""}${hours}` };
  }
  if (bookingZone && isValidTimezone(bookingZone)) return { iana: bookingZone };
  return null;
}

function instantIn(local: string, zone: Zone): { cancelBy: string; cancelByTz: string } | null {
  try {
    if ("offsetMinutes" in zone) {
      const naive = Date.parse(`${local}.000Z`);
      if (!Number.isFinite(naive)) return null;
      return {
        cancelBy: new Date(naive - zone.offsetMinutes * 60_000).toISOString(),
        cancelByTz: zone.iana,
      };
    }
    return { cancelBy: zonedTimestampToUtc(local, zone.iana), cancelByTz: zone.iana };
  } catch {
    return null;
  }
}

/**
 * The first calendar date in a phrase as YYYY-MM-DD, "invalid" for one that
 * is written as a date but does not exist (February 30), or null for none.
 *
 * A date without a year takes the booking's year — the deadline precedes the
 * stay — stepping back a year if that would put it after the stay starts.
 * Without a booking start there is no year to borrow, and it stays unset.
 */
function dateIn(phrase: string, context: CancellationContext): string | "invalid" | null {
  const iso = phrase.match(/^[^\n]{0,30}?\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return checkedDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const monthFirst = phrase.match(
    /^[^\n]{0,30}?\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/,
  );
  const monthFirstNumber = monthFirst ? monthNumber(monthFirst[1]!) : undefined;
  if (monthFirst && monthFirstNumber) {
    return withYear(monthFirst[3], monthFirstNumber, Number(monthFirst[2]), context);
  }
  const dayFirst = phrase.match(
    /^[^\n]{0,30}?\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\b(?:,?\s+(\d{4})\b)?/,
  );
  const dayFirstNumber = dayFirst ? monthNumber(dayFirst[2]!) : undefined;
  if (dayFirst && dayFirstNumber) {
    return withYear(dayFirst[3], dayFirstNumber, Number(dayFirst[1]), context);
  }
  return null;
}

function monthNumber(word: string): number | undefined {
  const lower = word.toLowerCase();
  const key = lower.startsWith("sept") ? "sept" : lower.slice(0, 3);
  const month = MONTHS[key];
  // "Mayday" is not May; require the word to be a month name or abbreviation.
  if (!month) return undefined;
  const names = ["january", "february", "march", "april", "may", "june", "july", "august",
    "september", "october", "november", "december"];
  const full = names[month - 1]!;
  return full.startsWith(lower) || lower === "sept" ? month : undefined;
}

function withYear(
  yearText: string | undefined,
  month: number,
  day: number,
  context: CancellationContext,
): string | "invalid" | null {
  if (yearText) return checkedDate(Number(yearText), month, day);
  if (!context.startsAt) return null;
  const start = context.startsAt.slice(0, 10);
  const year = Number(start.slice(0, 4));
  const candidate = checkedDate(year, month, day);
  if (candidate === "invalid") return candidate;
  return candidate <= start ? candidate : checkedDate(year - 1, month, day);
}

function checkedDate(year: number, month: number, day: number): string | "invalid" {
  const value = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : "invalid";
}

/**
 * The time in a deadline phrase as HH:MM; null when none is stated; "invalid"
 * when something time-shaped is there but is not a time ("25:00", "13 PM") —
 * which must void the deadline, never fall back to a default. "Midnight" is
 * ambiguous (which side of the date?) and counts as invalid too.
 */
function timeIn(phrase: string): string | "invalid" | null {
  const span = phrase.slice(0, 60);
  const twelve = span.match(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])m\b/i);
  if (twelve) {
    let hour = Number(twelve[1]);
    const minute = Number(twelve[2] ?? "0");
    if (hour < 1 || hour > 12 || minute > 59) return "invalid";
    const pm = twelve[3]!.toLowerCase() === "p";
    if (pm && hour < 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
    return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  const clock = span.match(/\b(\d{1,2}):(\d{2})\b/);
  if (clock) {
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour > 23 || minute > 59) return "invalid";
    return `${String(hour).padStart(2, "0")}:${clock[2]}`;
  }
  if (/\bnoon\b/i.test(span)) return "12:00";
  if (/\bmidnight\b/i.test(span)) return "invalid";
  return null;
}

/** Exposed for tests: the local wall time a phrase states, as the parser reads it. */
export function localDateTimeIn(phrase: string): string | null {
  const date = dateIn(phrase, { startsAt: null, zone: null });
  const time = timeIn(phrase);
  if (!date || date === "invalid" || time === "invalid") return null;
  return `${date}T${time ?? "00:00"}:00`;
}
