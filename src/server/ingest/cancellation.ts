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
 * resolves to "no deadline" (fail closed), and where two readings are both
 * plausible, the EARLIER instant wins:
 *
 *  - Only an AFFIRMATIVE free-cancellation / full-refund clause can produce a
 *    deadline or `refundable`, and only if nothing else in that clause
 *    negates it ("cannot cancel without a fee", "may not cancel free"), makes
 *    it partial ("50% refund", "minus a fee"), or carves out an exception
 *    ("subject to a fee", "the deposit is non-refundable"). A policy that
 *    retains a deposit is not a full refund. Such policies keep their wording
 *    as the terms text, but advertise no free window.
 *  - "before <date>" is exclusive: with no time it means the START of that
 *    local day. "until/by/through <date>" with no time is ambiguous (start or
 *    end of day?) and is left unset rather than guessed as 23:59.
 *  - A time that is present but invalid ("25:00", "13 PM") voids the deadline.
 *  - A timezone stated after the time or date is parsed COMPLETELY: numeric
 *    offsets ("UTC+02:00", "+0200", "Z"), abbreviations in any case
 *    ("edt"), IANA names ("America/New_York"), and spelled-out regions
 *    ("Eastern Time"). Anything there that looks like a zone but cannot be
 *    read in full ("IST", "Paris time", "UTC+25") voids the deadline — it
 *    never falls back to the booking's own zone.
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
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const EMPTY: CancellationFacts = {
  cancelBy: null,
  cancelByTz: null,
  refundability: null,
  cancellationTerms: null,
};

/** A sentence that talks about cancelling or refunds at all. */
const POLICY =
  /\b(?:cancel(?:led|lation|lations|ling|s)?|refund(?:able|s|ed)?|non[-\s]?refundable)\b/i;

/** Affirmative evidence that cancelling costs nothing. */
const FREE_CUE =
  /\b(?:free(?:\s+of\s+charge)?\s+cancell?ation|cancell?ation\s+is\s+free(?:\s+of\s+charge)?|cancel(?:led|lation)?\s+(?:for\s+free|free(?:\s+of\s+charge)?|at\s+no\s+(?:cost|charge))|cancel\w*\s+without\s+(?:a\s+|any\s+)?(?:fee|penalty|charge)|fully\s+refundable|full\s+refund|100\s?%\s+refund)\b/i;

/**
 * Anything in a clause, OUTSIDE the free cue itself, that negates or hedges
 * it. Deliberately broad: a false "not free" costs a missing badge, a false
 * "free" costs someone their money.
 */
const NEGATOR =
  /\b(?:no|not|never|nor|neither|cannot|unable|without|except|unless|only\s+if)\b|n't\b|\bcan\s+not\b|\bmay\s+not\b|\bmust\s+not\b/i;

/** Exceptions that make a "free" cancellation cost something. */
const EXCEPTION =
  /\bnon[-\s]?refundable\b|\bdeposit\b|\bretain|\bwithh[oe]ld|\bforfeit|\bsubject\s+to\b|\b(?:fee|fees|penalty|penalties|charge|charges)\b|\bminus\b|\bless\b|\bdeduct/i;

/** A refund that is not the whole amount. */
const PARTIAL = /\b\d{1,2}(?:\.\d+)?\s?%|\bpartial(?:ly)?\s+refund|\bhalf\b/i;

/**
 * A deposit kept even inside the free window. A sentence clearly about what
 * happens AFTER the window ("after that the deposit is non-refundable") does
 * not count; anything else does.
 */
const DEPOSIT_RETAINED =
  /\bnon[-\s]?refundable\s+deposits?\b|\bdeposits?\s+(?:is|are|will\s+be|remains?|shall\s+be)\s+(?:non[-\s]?refundable|not\s+refundable|retained|kept|forfeit(?:ed)?|withheld)\b|\b(?:retain|retains|retained|keep|keeps|kept|withhold|withholds|forfeit|forfeits)\s+(?:the\s+|a\s+|any\s+|all\s+|your\s+)?deposits?\b/i;
/**
 * Only a clear reference to the WINDOW ending counts, checked per CLAUSE (so
 * an unrelated "after …" elsewhere in the sentence cannot exempt a retention
 * clause): "thereafter", "afterwards", "after that/then", or "after / past /
 * beyond / later than" a noun that unambiguously names the cutoff —
 * deadline, cutoff, window, or a cancellation date/period/time. Generic
 * nouns ("after booking", "beyond the date of booking", "after your stay")
 * and bare "past that" do not count: ambiguity defaults to NOT exempting, so
 * the retention still withholds `refundable`.
 */
const AFTER_WINDOW =
  /\b(?:thereafter|afterwards?|after\s+(?:that|then)\b(?!\s+(?:booking|payment|paying|purchase|reservation))|(?:after|past|beyond|later\s+than)\s+(?:the\s+|this\s+|that\s+)?(?:(?:free[-\s])?cancell?ation\s+)?(?:deadline|cut-?off|window)|(?:after|past|beyond|later\s+than)\s+(?:the\s+|this\s+|that\s+)?(?:free[-\s])?cancell?ation\s+(?:date|period|time))\b/i;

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
  const depositRetained = clauses.some((c) => DEPOSIT_RETAINED.test(c) && !AFTER_WINDOW.test(c));
  const free = depositRetained ? [] : clauses.filter(isFreeClause);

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
  } else if (depositRetained) {
    facts.refundability = null;
  } else if (clauses.some((c) => NON_REFUNDABLE.test(c))) {
    facts.refundability = "non_refundable";
  } else if (clauses.some((c) => CREDIT.test(c) && !PARTIAL.test(c) && !EXCEPTION.test(c))) {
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
  return (
    folded
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.replace(/\s+/g, " ").trim())
      // A deposit-retention sentence is policy even with no cancel/refund word
      // in it ("We retain your deposit."): it must reach both the terms text a
      // human reads and the retention check that withholds `refundable`.
      .filter((s) => s !== "" && (POLICY.test(s) || DEPOSIT_RETAINED.test(s)))
  );
}

/** "Free until Oct 7; after that a fee applies" is two clauses with two meanings. */
function splitClauses(sentence: string): string[] {
  return sentence
    .split(
      /;|,\s*(?=(?:after|thereafter|afterwards|otherwise|but|however)\b)|\s+(?=(?:but|however|thereafter)\b)/i,
    )
    .map((c) => c.trim())
    .filter(Boolean);
}

/**
 * Free only if the cue is there and NOTHING else in the clause — the cue's
 * own words aside, so "cancel without a fee" is not its own negation —
 * negates, hedges, makes partial, or excepts it.
 */
export function isFreeClause(clause: string): boolean {
  const cue = clause.match(FREE_CUE);
  if (!cue) return false;
  const rest = `${clause.slice(0, cue.index!)} | ${clause.slice(cue.index! + cue[0].length)}`
    // "no later than" is a deadline connector, not a negation.
    .replace(/\b(?:no|not)\s+later\s+than\b/gi, "by");
  return !NEGATOR.test(rest) && !EXCEPTION.test(rest) && !PARTIAL.test(rest);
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
      wall = time.value;
    } else if (exclusive) {
      // "before October 7" — the window closes as October 7 begins.
      wall = "00:00";
    } else {
      // "until October 7": start or end of the day? Unknown, so unset.
      return null;
    }
    // A zone can follow the time ("6 PM EDT on October 7") or the date
    // ("6 PM on October 7, 2026 EDT"), whichever comes first in the text — so
    // both positions are read. Either one stating something unreadable voids
    // the deadline; if both state a zone, every reading is a candidate and
    // the earliest instant wins.
    const positions = [...new Set([date.end, ...(time ? [time.end] : [])])];
    const stated: Zone[] = [];
    for (const at of positions) {
      const zone = statedZone(tail.slice(at));
      if (zone === "invalid") return null;
      if (zone) stated.push(...zone);
    }
    const local = `${date.value}T${wall}:00`;
    if (stated.length > 0) return earliest(local, stated);
    if (!context.zone || !isValidTimezone(context.zone)) return null;
    return earliest(local, [{ iana: context.zone }]);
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

/** A way to turn a local wall time into an instant: a region, or a fixed offset. */
type Zone = { iana: string } | { offsetMinutes: number; iana: string };

/**
 * Abbreviations, matched case-insensitively. Each is a fixed OFFSET (MST is
 * UTC-7 even in July — Arizona), and where it names a region that observes
 * daylight saving, that region is a second candidate: a Denver property that
 * writes "MST" in July probably means MDT. Both are computed and the EARLIER
 * instant is kept, so a mislabelled zone can only make the deadline early.
 */
const ABBREVIATIONS: Record<string, { offset: number; region?: string }> = {
  est: { offset: -300, region: "America/New_York" },
  edt: { offset: -240, region: "America/New_York" },
  cst: { offset: -360, region: "America/Chicago" },
  cdt: { offset: -300, region: "America/Chicago" },
  mst: { offset: -420, region: "America/Denver" },
  mdt: { offset: -360, region: "America/Denver" },
  pst: { offset: -480, region: "America/Los_Angeles" },
  pdt: { offset: -420, region: "America/Los_Angeles" },
  akst: { offset: -540, region: "America/Anchorage" },
  akdt: { offset: -480, region: "America/Anchorage" },
  hst: { offset: -600 },
  utc: { offset: 0 },
  gmt: { offset: 0 },
  z: { offset: 0 },
  bst: { offset: 60, region: "Europe/London" },
  cet: { offset: 60, region: "Europe/Paris" },
  cest: { offset: 120, region: "Europe/Paris" },
  jst: { offset: 540 },
  aest: { offset: 600, region: "Australia/Sydney" },
  aedt: { offset: 660, region: "Australia/Sydney" },
};

/** "6 PM ET" — the region itself, which follows its own daylight saving. */
const REGIONAL: Record<string, string> = {
  et: "America/New_York",
  ct: "America/Chicago",
  mt: "America/Denver",
  pt: "America/Los_Angeles",
};

/** Spelled-out regions, and the abbreviation prefix of their S/D variants. */
const SPELLED: Record<string, { region: string; prefix: string }> = {
  eastern: { region: "America/New_York", prefix: "e" },
  central: { region: "America/Chicago", prefix: "c" },
  mountain: { region: "America/Denver", prefix: "m" },
  pacific: { region: "America/Los_Angeles", prefix: "p" },
  alaska: { region: "America/Anchorage", prefix: "ak" },
  alaskan: { region: "America/Anchorage", prefix: "ak" },
  hawaii: { region: "Pacific/Honolulu", prefix: "h" },
  hawaiian: { region: "Pacific/Honolulu", prefix: "h" },
};

/** Words that may follow a date or time without being a timezone attempt. */
const NOT_A_ZONE = new Set([
  "on",
  "at",
  "the",
  "of",
  "to",
  "for",
  "and",
  "or",
  "in",
  "a",
  "an",
  "is",
  "will",
  "after",
  "before",
  "prior",
  "you",
  "your",
  "we",
  "our",
  "if",
  "with",
  "from",
  "receive",
  "get",
  "cancel",
  "free",
  "full",
  "refund",
  "be",
  "it",
  "this",
  "that",
]);

/**
 * Reads a timezone expression at the start of `after` — the text right after
 * the deadline's date or time. Returns the candidate zones, null when no zone
 * is stated there, or "invalid" when something zone-shaped is stated but
 * cannot be read completely (which must void the deadline, never fall back).
 */
export function statedZone(after: string): Zone[] | null | "invalid" {
  const s = after.replace(/^[\s,]*\(?\s*/, "").replace(/[−–]/g, "-");
  if (s === "") return null;

  // UTC+02:00, GMT-5, UTC +0530 — a base with an offset must parse in full.
  if (/^(?:utc|gmt)\s*[+-]/i.test(s)) {
    const based = s.match(/^(?:utc|gmt)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?(?![\d:])/i);
    return based ? offsetZone(based[1]!, based[2]!, based[3]) : "invalid";
  }
  // +02:00, -0500, +2
  if (/^[+-]\s*\d/.test(s)) {
    const four = s.match(/^([+-])(\d{2}):?(\d{2})(?![\d:])/);
    if (four) return offsetZone(four[1]!, four[2]!, four[3]);
    const hoursOnly = s.match(/^([+-])(\d{1,2})(?![\d:])/);
    return hoursOnly ? offsetZone(hoursOnly[1]!, hoursOnly[2]!, undefined) : "invalid";
  }
  // America/New_York, Europe/Paris — valid IANA or nothing.
  const iana = s.match(/^([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)/);
  if (iana) return isValidTimezone(iana[1]!) ? [{ iana: iana[1]! }] : "invalid";

  // Eastern Time, Mountain Standard Time, Pacific Daylight Time, local time
  const spelled = s.match(/^([A-Za-z]+)(?:\s+(standard|daylight))?\s+time\b/i);
  if (spelled) {
    const word = spelled[1]!.toLowerCase();
    if (word === "local") return null; // the booking's own zone
    const named = SPELLED[word];
    if (!named) return "invalid"; // "Paris time" — a zone we cannot place
    const variant = spelled[2]?.toLowerCase();
    if (!variant) return [{ iana: named.region }];
    const abbr = ABBREVIATIONS[`${named.prefix}${variant[0]}t`];
    return abbr ? candidates(abbr) : [{ iana: named.region }];
  }

  // A single word: an abbreviation (any case), a known non-zone, or a fail.
  const word = s.match(/^([A-Za-z]{1,5})\b(?!\/)/);
  if (word) {
    const text = word[1]!;
    const lower = text.toLowerCase();
    if (REGIONAL[lower]) return [{ iana: REGIONAL[lower]! }];
    const abbr = ABBREVIATIONS[lower];
    if (abbr && (lower !== "z" || text === "Z")) return candidates(abbr);
    if (NOT_A_ZONE.has(lower)) return null;
    // Uppercase 2–5 letters, or a word shaped like a zone abbreviation that we
    // do not know (ist, sgt, nzst): an explicit zone we cannot place.
    if (/^[A-Z]{2,5}$/.test(text) || /^[a-z]{1,3}[sd]?t$/i.test(lower)) return "invalid";
  }
  return null;
}

function candidates(abbr: { offset: number; region?: string }): Zone[] {
  const fixed: Zone = { offsetMinutes: abbr.offset, iana: etcZone(abbr.offset) };
  return abbr.region ? [fixed, { iana: abbr.region }] : [fixed];
}

function offsetZone(
  sign: string,
  hoursText: string,
  minutesText: string | undefined,
): Zone[] | "invalid" {
  const hours = Number(hoursText);
  const minutes = Number(minutesText ?? "0");
  if (hours > 14 || minutes > 59) return "invalid";
  const offset = (sign === "-" ? -1 : 1) * (hours * 60 + minutes);
  return [{ offsetMinutes: offset, iana: etcZone(offset) }];
}

/**
 * The IANA zone to display a fixed-offset deadline in. Etc/GMT zones exist
 * only for whole hours and invert the sign by POSIX convention; a half-hour
 * offset is displayed in UTC (the instant itself is still exact).
 */
function etcZone(offsetMinutes: number): string {
  if (offsetMinutes === 0 || offsetMinutes % 60 !== 0) return "UTC";
  const hours = -offsetMinutes / 60;
  return `Etc/GMT${hours > 0 ? "+" : ""}${hours}`;
}

/** Every candidate's instant; the earliest one wins, so a mislabel errs early. */
function earliest(local: string, zones: Zone[]): { cancelBy: string; cancelByTz: string } | null {
  let best: { cancelBy: string; cancelByTz: string } | null = null;
  for (const zone of zones) {
    const at = instantIn(local, zone);
    if (!at) return null; // one unreadable candidate makes the whole reading uncertain
    if (!best || Date.parse(at.cancelBy) < Date.parse(best.cancelBy)) best = at;
  }
  return best;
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

type Found = { value: string; end: number };

/**
 * The first calendar date in a phrase as YYYY-MM-DD with the index just past
 * it, "invalid" for one that is written as a date but does not exist
 * (February 30), or null for none.
 *
 * A date without a year takes the booking's year — the deadline precedes the
 * stay — stepping back a year if that would put it after the stay starts.
 * Without a booking start there is no year to borrow, and it stays unset.
 */
function dateIn(phrase: string, context: CancellationContext): Found | "invalid" | null {
  const iso = phrase.match(/^[^\n]{0,30}?\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    return found(checkedDate(Number(iso[1]), Number(iso[2]), Number(iso[3])), iso[0].length);
  }
  const monthFirst = phrase.match(
    /^[^\n]{0,30}?\b([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4})\b)?/,
  );
  const monthFirstNumber = monthFirst ? monthNumber(monthFirst[1]!) : undefined;
  if (monthFirst && monthFirstNumber) {
    return found(
      withYear(monthFirst[3], monthFirstNumber, Number(monthFirst[2]), context),
      monthFirst[0].length,
    );
  }
  const dayFirst = phrase.match(
    /^[^\n]{0,30}?\b(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\b(?:,?\s+(\d{4})\b)?/,
  );
  const dayFirstNumber = dayFirst ? monthNumber(dayFirst[2]!) : undefined;
  if (dayFirst && dayFirstNumber) {
    return found(
      withYear(dayFirst[3], dayFirstNumber, Number(dayFirst[1]), context),
      dayFirst[0].length,
    );
  }
  return null;
}

function found(value: string | "invalid" | null, end: number): Found | "invalid" | null {
  if (value === null || value === "invalid") return value;
  return { value, end };
}

function monthNumber(word: string): number | undefined {
  const lower = word.toLowerCase();
  const key = lower.startsWith("sept") ? "sept" : lower.slice(0, 3);
  const month = MONTHS[key];
  // "Mayday" is not May; require the word to be a month name or abbreviation.
  if (!month) return undefined;
  const names = [
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
  ];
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
 * The time in a deadline phrase as HH:MM with the index just past it; null
 * when none is stated; "invalid" when something time-shaped is there but is
 * not a time ("25:00", "13 PM") — which must void the deadline, never fall
 * back to a default. "Midnight" is ambiguous (which side of the date?) and
 * counts as invalid too.
 */
function timeIn(phrase: string): Found | "invalid" | null {
  const span = phrase.slice(0, 60);
  const twelve = span.match(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])m\b/i);
  if (twelve) {
    let hour = Number(twelve[1]);
    const minute = Number(twelve[2] ?? "0");
    if (hour < 1 || hour > 12 || minute > 59) return "invalid";
    const pm = twelve[3]!.toLowerCase() === "p";
    if (pm && hour < 12) hour += 12;
    if (!pm && hour === 12) hour = 0;
    return {
      value: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
      end: twelve.index! + twelve[0].length,
    };
  }
  // A clock time, not an offset: the "+02:00" in "18:00 +02:00" is the zone.
  const clock = span.match(/(?<![+\-−\d:])\b(\d{1,2}):(\d{2})\b(?!:)/);
  if (clock) {
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour > 23 || minute > 59) return "invalid";
    return {
      value: `${String(hour).padStart(2, "0")}:${clock[2]}`,
      end: clock.index! + clock[0].length,
    };
  }
  const noon = span.match(/\bnoon\b/i);
  if (noon) return { value: "12:00", end: noon.index! + noon[0].length };
  if (/\bmidnight\b/i.test(span)) return "invalid";
  return null;
}

/** Exposed for tests: the local wall time a phrase states, as the parser reads it. */
export function localDateTimeIn(phrase: string): string | null {
  const date = dateIn(phrase, { startsAt: null, zone: null });
  const time = timeIn(phrase);
  if (!date || date === "invalid" || time === "invalid") return null;
  return `${date.value}T${time?.value ?? "00:00"}:00`;
}
