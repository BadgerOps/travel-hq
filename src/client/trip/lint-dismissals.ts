/**
 * Per-trip Trip Linter dismissals, kept in localStorage.
 *
 * Client-only by design: a dismissal is one person's "I know, stop telling
 * me" — not trip data another household member should inherit, and not worth
 * a migration. The key is versioned so a future change to finding ids can
 * start clean instead of misreading old entries.
 *
 * Every access is guarded. Storage can be absent (SSR, tests), throw (Safari
 * private mode, blocked site data, quota), or hold anything at all (a value
 * hand-edited in devtools); none of those may break the trip page. The worst
 * case is that a dismissed finding shows again.
 */

export type DismissalStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const PREFIX = "travel-hq:trip-linter:dismissed:v1:";

export function dismissalKey(tripId: string): string {
  return `${PREFIX}${tripId}`;
}

export function defaultDismissalStorage(): DismissalStorage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadDismissed(tripId: string, storage: DismissalStorage | null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(dismissalKey(tripId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((v): v is string => typeof v === "string"))].sort();
  } catch {
    return [];
  }
}

export function saveDismissed(
  tripId: string,
  ids: readonly string[],
  storage: DismissalStorage | null,
): void {
  if (!storage) return;
  try {
    const clean = [...new Set(ids)].sort();
    // An empty set removes the key rather than leaving `[]` behind forever.
    if (clean.length === 0) storage.removeItem(dismissalKey(tripId));
    else storage.setItem(dismissalKey(tripId), JSON.stringify(clean));
  } catch {
    // Quota or a revoked permission: the dismissal still holds in memory.
  }
}
