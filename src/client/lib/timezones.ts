/**
 * Shared IANA timezone catalog, formatting, pinning, and search helpers.
 *
 * Uses `Intl.supportedValuesOf("timeZone")` when available and falls back
 * cleanly to `COMMON_TIMEZONES` in older runtimes or restricted test envs.
 */

export const COMMON_TIMEZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Boise",
  "America/Chicago",
  "America/New_York",
  "Pacific/Honolulu",
  "Europe/London",
  "Europe/Paris",
  "Europe/Lisbon",
  "Asia/Tokyo",
  "Australia/Sydney",
  "UTC",
] as const;

/**
 * Bidirectional legacy CLDR <-> modern IANA timezone pairs so searching for
 * modern names like "Kyiv", "Kolkata", or "Ho Chi Minh" matches runtimes that
 * only enumerate legacy IDs (`Europe/Kiev`, `Asia/Calcutta`, `Asia/Saigon`),
 * and vice versa.
 */
const TIMEZONE_ALIAS_PAIRS: readonly (readonly [string, string])[] = [
  ["Europe/Kiev", "Europe/Kyiv"],
  ["Asia/Calcutta", "Asia/Kolkata"],
  ["Asia/Saigon", "Asia/Ho_Chi_Minh"],
  ["Asia/Katmandu", "Asia/Kathmandu"],
  ["Asia/Rangoon", "Asia/Yangon"],
  ["America/Godthab", "America/Nuuk"],
  ["Pacific/Ponape", "Pacific/Pohnpei"],
  ["Pacific/Truk", "Pacific/Chuuk"],
  ["Atlantic/Faeroe", "Atlantic/Faroe"],
  ["Africa/Asmera", "Africa/Asmara"],
  ["Asia/Macao", "Asia/Macau"],
  ["America/Scoresbysund", "America/Ittoqqortoormiit"],
  ["Asia/Ulan_Bator", "Asia/Ulaanbaatar"],
  ["Asia/Thimbu", "Asia/Thimphu"],
];

const TIMEZONE_ALIASES: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const existing = map.get(from);
    if (existing) existing.push(to);
    else map.set(from, [to]);
  };
  for (const [legacyId, modernId] of TIMEZONE_ALIAS_PAIRS) {
    link(legacyId, modernId);
    link(modernId, legacyId);
  }
  return map;
})();

export interface TimezoneOption {
  /** Canonical IANA timezone identifier (e.g. "Asia/Singapore", "UTC"). */
  id: string;
  /** Human-readable city / region text with underscores replaced by spaces. */
  city: string;
  /** Formatted UTC offset at the reference instant (e.g. "UTC+08:00"). */
  offset: string;
  /** True when this option matches the viewer's browser timezone. */
  isLocal: boolean;
  /** True when this option belongs to the pinned & common section. */
  pinned: boolean;
  /** Alternate IANA identifiers that refer to the same zone (legacy/modern pairs). */
  aliases: readonly string[];
  /** Precomputed lowercase search text across id, aliases, city, region, and offset. */
  searchText: string;
}

export interface BuildTimezoneOptionsParams {
  /** Additional zones to pin near the top (e.g. stored booking or trip zones). */
  pinned?: readonly (string | null | undefined)[];
  /** Override for the browser's local timezone (defaults to `getBrowserTimezone()`). */
  localTimezone?: string;
  /** Reference instant used to compute UTC offsets (defaults to current time). */
  date?: Date;
  /** Optional override for the full IANA list (primarily for tests). */
  supportedValues?: readonly string[];
}

/**
 * Safely returns the browser's local IANA timezone, falling back to `"UTC"`.
 */
export function getBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.trim() !== "") return tz;
  } catch {
    // Fall back to UTC if Intl cannot determine a local timezone.
  }
  return "UTC";
}

/**
 * Returns all IANA timezones supported by the runtime, falling back to
 * `COMMON_TIMEZONES` if `Intl.supportedValuesOf` is unavailable or throws.
 */
export function getAllTimezones(): string[] {
  try {
    const intl = Intl as typeof Intl & {
      supportedValuesOf?: (key: string) => string[];
    };
    if (typeof intl.supportedValuesOf === "function") {
      const values = intl.supportedValuesOf("timeZone");
      if (Array.isArray(values) && values.length > 0) {
        return values.includes("UTC") ? [...values] : [...values, "UTC"];
      }
    }
  } catch {
    // Fall back to the curated list when supportedValuesOf throws.
  }
  return [...COMMON_TIMEZONES];
}

/**
 * Normalizes `Intl` offset strings like `"GMT"`, `"GMT+08:00"`, `"GMT−06:00"`,
 * or `"GMT-5"` into canonical `"UTC+00:00"`, `"UTC+08:00"`, `"UTC-06:00"`.
 */
function normalizeOffsetPart(raw: string): string {
  const cleaned = raw.trim().replace(/\u2212/g, "-");
  if (cleaned === "GMT" || cleaned === "UTC") return "UTC+00:00";
  const match = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(cleaned);
  if (!match?.[1] || !match[2]) return "";
  const sign = match[1];
  const hours = match[2].padStart(2, "0");
  const minutes = (match[3] ?? "00").padStart(2, "0");
  return `UTC${sign}${hours}:${minutes}`;
}

/**
 * Formats the current UTC offset of an IANA timezone as `"UTC+08:00"` or
 * `"UTC-06:00"`. Returns `""` if the runtime cannot format the zone.
 */
export function formatUtcOffset(timeZone: string, date: Date = new Date()): string {
  if (!timeZone) return "";
  if (timeZone === "UTC" || timeZone === "Etc/UTC" || timeZone === "GMT") {
    return "UTC+00:00";
  }
  for (const style of ["longOffset", "shortOffset"] as const) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: style,
      }).formatToParts(date);
      const tzPart = parts.find((p) => p.type === "timeZoneName")?.value;
      if (tzPart) {
        const normalized = normalizeOffsetPart(tzPart);
        if (normalized) return normalized;
      }
    } catch {
      // Try next style or return empty string below.
    }
  }
  return "";
}

/**
 * Extracts readable city text from an IANA identifier with underscores
 * replaced by spaces (e.g. `"America/Los_Angeles"` -> `"Los Angeles"`,
 * `"America/Argentina/Buenos_Aires"` -> `"Buenos Aires, Argentina"`).
 */
export function formatTimezoneCity(id: string): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed === "UTC" || trimmed === "GMT") return "";
  const segments = trimmed.split("/").map((part) => part.replace(/_/g, " "));
  if (segments.length <= 1) return segments[0] ?? "";
  if (segments.length === 2) return segments[1] ?? "";
  const city = segments[segments.length - 1] ?? "";
  const subregion = segments.slice(1, -1).join(", ");
  return subregion ? `${city}, ${subregion}` : city;
}

const defaultOffsetCache = new Map<string, string>();
let defaultOffsetCacheBucket = -1;

function getCachedDefaultOffset(timeZone: string, now: Date): string {
  // Refresh the cache once per 15-minute window so DST transitions stay current
  // without recomputing ~600 Intl.DateTimeFormat calls on every render.
  const bucket = Math.floor(now.getTime() / (15 * 60 * 1000));
  if (bucket !== defaultOffsetCacheBucket) {
    defaultOffsetCache.clear();
    defaultOffsetCacheBucket = bucket;
  }
  const cached = defaultOffsetCache.get(timeZone);
  if (cached !== undefined) return cached;
  const formatted = formatUtcOffset(timeZone, now);
  defaultOffsetCache.set(timeZone, formatted);
  return formatted;
}

function createTimezoneOption(
  id: string,
  localTimezone: string,
  pinned: boolean,
  offset: string,
): TimezoneOption {
  const city = formatTimezoneCity(id);
  const isLocal = id === localTimezone;
  const spacedId = id.replace(/_/g, " ");
  const aliases = TIMEZONE_ALIASES.get(id) ?? [];
  const aliasTerms = aliases.flatMap((alias) => [
    alias,
    alias.replace(/_/g, " "),
    formatTimezoneCity(alias),
  ]);
  const gmtOffset = offset ? offset.replace(/^UTC/, "GMT") : "";
  const shortOffset = offset ? offset.replace(/^UTC/, "") : "";
  const searchText = [
    id,
    spacedId,
    city,
    ...aliasTerms,
    offset,
    gmtOffset,
    shortOffset,
    isLocal ? "local" : "",
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  return {
    id,
    city,
    offset,
    isLocal,
    pinned,
    aliases,
    searchText,
  };
}

/**
 * Builds the ordered, deduplicated list of timezone options with the browser
 * timezone, caller-pinned zones (including legacy aliases like `Asia/Calcutta`),
 * and `COMMON_TIMEZONES` pinned at the top.
 */
export function buildTimezoneOptions(params: BuildTimezoneOptionsParams = {}): TimezoneOption[] {
  const localTimezone = params.localTimezone ?? getBrowserTimezone();
  const explicitDate = params.date;
  const referenceDate = explicitDate ?? new Date();
  const resolveOffset = (tz: string) =>
    explicitDate ? formatUtcOffset(tz, explicitDate) : getCachedDefaultOffset(tz, referenceDate);

  const seen = new Set<string>();
  const options: TimezoneOption[] = [];

  const add = (raw: string | null | undefined, pinned: boolean) => {
    if (typeof raw !== "string") return;
    const id = raw.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    options.push(createTimezoneOption(id, localTimezone, pinned, resolveOffset(id)));
  };

  // 1. Browser local timezone first.
  add(localTimezone, true);

  // 2. Stored / trip-scoped / currently selected zones (keeps legacy aliases).
  if (params.pinned) {
    for (const tz of params.pinned) {
      add(tz, true);
    }
  }

  // 3. Curated common zones.
  for (const tz of COMMON_TIMEZONES) {
    add(tz, true);
  }

  // 4. All remaining runtime-supported IANA zones.
  const allZones = params.supportedValues ?? getAllTimezones();
  for (const tz of allZones) {
    add(tz, false);
  }

  return options;
}

/**
 * Case-insensitive search across region, city (underscores replaced by spaces),
 * IANA identifier, and UTC offset. Multi-word queries require all tokens to match.
 */
export function filterTimezoneOptions(
  options: readonly TimezoneOption[],
  query: string,
): TimezoneOption[] {
  const normalized = query.trim().toLowerCase().replace(/_/g, " ");
  if (!normalized) return [...options];

  const tokens = normalized.split(/\s+/).filter(Boolean);
  const matches = options.filter((opt) => tokens.every((token) => opt.searchText.includes(token)));

  // Rank exact/prefix city, id, and alias matches ahead of substring matches while
  // preserving pinned priority among ties.
  const score = (opt: TimezoneOption): number => {
    const idLower = opt.id.toLowerCase();
    const cityLower = opt.city.toLowerCase();
    if (idLower === normalized || cityLower === normalized) return 0;
    for (const alias of opt.aliases) {
      const aliasLower = alias.toLowerCase();
      const aliasSpaced = aliasLower.replace(/_/g, " ");
      const aliasCity = formatTimezoneCity(alias).toLowerCase();
      if (aliasLower === normalized || aliasSpaced === normalized || aliasCity === normalized) {
        return 0;
      }
    }
    if (cityLower.startsWith(normalized)) return 1;
    if (
      opt.aliases.some((alias) => formatTimezoneCity(alias).toLowerCase().startsWith(normalized))
    ) {
      return 1;
    }
    if (idLower.startsWith(normalized)) return 2;
    if (
      opt.aliases.some((alias) => {
        const aliasLower = alias.toLowerCase();
        return (
          aliasLower.startsWith(normalized) || aliasLower.replace(/_/g, " ").startsWith(normalized)
        );
      })
    ) {
      return 2;
    }
    if (opt.offset.toLowerCase().startsWith(normalized)) return 3;
    return opt.pinned ? 4 : 5;
  };

  return matches.sort((a, b) => score(a) - score(b));
}
