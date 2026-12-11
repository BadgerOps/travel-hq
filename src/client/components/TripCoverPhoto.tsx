import { useState } from "react";

export type BuiltinCover = {
  id: string;
  src: string;
  keywords: RegExp;
};

export const BUILTIN_COVERS: readonly BuiltinCover[] = [
  {
    id: "tropical-coast",
    src: "/covers/tropical-coast.webp",
    keywords:
      /\b(maui|wailea|hawaii|oahu|kauai|kona|honolulu|beach|island|coast|coastal|ocean|sea|resort|cancun|cabo|caribbean|bahamas|bali|maldives|fiji|tahiti|florida|miami|key west|san diego|malibu|amalfi|santorini|ibiza|mallorca|puerto rico|costa rica|tulum)\b/i,
  },
  {
    id: "alpine-mountains",
    src: "/covers/alpine-mountains.webp",
    keywords:
      /\b(mountain|mountains|alps|alpine|ski|skiing|snow|aspen|vail|whistler|banff|jasper|rockies|colorado|denver|tahoe|jackson hole|teton|swiss|switzerland|zermatt|chamonix|dolomites|park city|telluride|breckenridge|patagonia|alaska|glacier)\b/i,
  },
  {
    id: "city-skyline",
    src: "/covers/city-skyline.webp",
    keywords:
      /\b(lisbon|porto|paris|london|tokyo|kyoto|rome|florence|venice|barcelona|madrid|amsterdam|prague|vienna|berlin|dublin|edinburgh|athens|istanbul|nyc|new york|manhattan|chicago|boston|san francisco|seattle|toronto|montreal|vancouver|sydney|melbourne|singapore|seoul|city|downtown)\b/i,
  },
  {
    id: "desert-canyon",
    src: "/covers/desert-canyon.webp",
    keywords:
      /\b(desert|canyon|mesa|utah|moab|zion|bryce|sedona|arizona|phoenix|scottsdale|tucson|grand canyon|santa fe|albuquerque|new mexico|vegas|las vegas|joshua tree|palm springs|death valley|monument valley|arches|southwest)\b/i,
  },
  {
    id: "countryside-vineyard",
    src: "/covers/countryside-vineyard.webp",
    keywords:
      /\b(wine|vineyard|napa|sonoma|healdsburg|guerneville|tuscany|chianti|provence|bordeaux|willamette|paso robles|santa barbara|wedding|anniversary|countryside|valley|farm|ranch|cotswolds)\b/i,
  },
  {
    id: "forest-lake",
    src: "/covers/forest-lake.webp",
    keywords:
      /\b(lake|forest|woods|cabin|camp|camping|redwood|redwoods|oregon|portland|bend|washington|olympic|rainier|montana|idaho|boise|mccall|maine|acadia|vermont|adirondacks|yosemite|sequoia|yellowstone|michigan|minnesota|pnw)\b/i,
  },
];

/* Same shape as PersonChip's palette hash: stable variation without a column. */
function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/**
 * Picks a built-in scenic cover photograph for a trip with no uploaded photo:
 * matches destination/title keywords first (e.g. Maui -> tropical coast),
 * then falls back deterministically by trip id so every trip looks distinct.
 */
export function defaultCoverForTrip(
  tripId: string,
  destination?: string | null,
  title?: string | null,
): BuiltinCover {
  const haystack = `${destination ?? ""} ${title ?? ""}`.trim();
  if (haystack) {
    for (const cover of BUILTIN_COVERS) {
      if (cover.keywords.test(haystack)) return cover;
    }
  }
  return BUILTIN_COVERS[hashId(tripId) % BUILTIN_COVERS.length]!;
}

/**
 * Trip cover header: renders the trip's uploaded photo when present and
 * reachable, otherwise a curated built-in scenic cover matched to the
 * destination (or deterministic per trip id). If even the preset asset cannot
 * load, degrades to a calm atmospheric gradient SVG rather than a broken glyph.
 */
export function TripCoverPhoto({
  photoUrl,
  tripId,
  destination,
  title,
}: {
  photoUrl: string | null;
  tripId: string;
  destination?: string | null;
  title?: string | null;
}) {
  // Keyed by URL rather than a bare boolean, so a re-upload (which changes the
  // `?v=` cache-buster) gets a fresh attempt instead of inheriting the old
  // URL's failure — no effect needed to reset it.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [presetFailedSrc, setPresetFailedSrc] = useState<string | null>(null);

  if (photoUrl && failedUrl !== photoUrl) {
    // Decorative: the card/banner text carries the trip's name.
    return (
      <img
        className="cover-img"
        src={photoUrl}
        alt=""
        loading="lazy"
        onError={() => setFailedUrl(photoUrl)}
      />
    );
  }

  const preset = defaultCoverForTrip(tripId, destination, title);
  if (presetFailedSrc !== preset.src) {
    return (
      <img
        className="cover-img cover-preset"
        src={preset.src}
        data-cover-preset={preset.id}
        alt=""
        loading="lazy"
        onError={() => setPresetFailedSrc(preset.src)}
      />
    );
  }

  return <FallbackArt tripId={tripId} />;
}

function FallbackArt({ tripId }: { tripId: string }) {
  const h = hashId(tripId);
  return (
    <svg
      className="cover-fallback"
      viewBox="0 0 400 150"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={`cg-${h % 97}`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="var(--color-accent-2)" stopOpacity="0.38" />
          <stop offset="55%" stopColor="var(--color-accent)" stopOpacity="0.28" />
          <stop offset="100%" stopColor="var(--color-bg)" stopOpacity="0.95" />
        </linearGradient>
      </defs>
      <rect width="400" height="150" fill={`url(#cg-${h % 97})`} />
    </svg>
  );
}
