import { useSyncExternalStore } from "react";

export type ConnectivityState = {
  online: boolean;
  lastSyncedAt: number | null;
};

type Listener = () => void;

const listeners = new Set<Listener>();
let initialized = false;

function readNavigatorOnline(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.onLine !== "boolean") {
    return true;
  }
  return navigator.onLine;
}

let state: ConnectivityState = {
  online: readNavigatorOnline(),
  lastSyncedAt: null,
};

function emit(): void {
  for (const listener of listeners) listener();
}

function setState(next: ConnectivityState): void {
  if (next.online === state.online && next.lastSyncedAt === state.lastSyncedAt) return;
  state = next;
  emit();
}

function ensureWindowListeners(): void {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  window.addEventListener("online", () => {
    setState({ ...state, online: true });
  });
  window.addEventListener("offline", () => {
    setState({ ...state, online: false });
  });
}

export function markOffline(): void {
  ensureWindowListeners();
  setState({ ...state, online: false });
}

export function markOnline(): void {
  ensureWindowListeners();
  setState({ ...state, online: true });
}

export function recordSyncedAt(timestamp: number): void {
  if (state.lastSyncedAt !== null && timestamp <= state.lastSyncedAt) return;
  setState({ ...state, lastSyncedAt: timestamp });
}

export function setLastSyncedAt(timestamp: number | null): void {
  setState({ ...state, lastSyncedAt: timestamp });
}

export function getConnectivitySnapshot(): ConnectivityState {
  ensureWindowListeners();
  return state;
}

export function isOfflineNow(): boolean {
  ensureWindowListeners();
  return !state.online || !readNavigatorOnline();
}

export function subscribeConnectivity(listener: Listener): () => void {
  ensureWindowListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useConnectivity(): ConnectivityState {
  return useSyncExternalStore(
    subscribeConnectivity,
    getConnectivitySnapshot,
    getConnectivitySnapshot,
  );
}

export function useIsOffline(): boolean {
  return !useConnectivity().online;
}

/**
 * Formats a `syncedAt` epoch ms timestamp as a compact relative phrase
 * ("just now", "12m ago", "3h ago", "2d ago") for the offline banner.
 */
export function formatSyncedAgo(syncedAt: number | null, now = Date.now()): string | null {
  if (syncedAt === null || !Number.isFinite(syncedAt)) return null;
  const diffMs = Math.max(0, now - syncedAt);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

/** Resets module-level connectivity state between unit tests. */
export function resetConnectivityForTests(online = true, lastSyncedAt: number | null = null): void {
  state = { online, lastSyncedAt };
  emit();
}
